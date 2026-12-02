// 0.5.0 R2 / D4：气泡列的键盘路径（Tab 进去、看得到正文、Enter/Space 钉住、按钮可 Tab 到）。
//
// 为什么要这一组（缺陷 D4 的原始证据 probe-v09h-keyboard.json）：
//   收起态里 `.bubble-body` / `.bubble-actions` 都是 display:none，列内唯一可聚焦的是
//   `.bubble-btn` —— 它们自己在被藏起来的容器里，所以 `:focus-within` 永远不成立
//   （死锁）。实测 Tab 24 次全被 xterm-helper-textarea 抢走，焦点进不了气泡列。
//
// 修法（本组逐条钉住）：
//   * 每条 `.agent-bubble` 都有 tabindex="0"；
//   * 获得焦点时 `.agent-bubbles:focus-within` 成立 → 正文 display:block；
//   * Enter / Space 切 `data-pinned`（Space 要 preventDefault，否则会把列滚一屏）；
//   * `aria-expanded` 与 `data-pinned` 同步；
//   * CSS 里 `[data-pinned="true"]` 的两条展开规则必须在、且特异性压过收起态那两条；
//   * `.agent-bubble:focus-visible` 有焦点环（只走令牌，不许颜色字面量）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");

const read = async (rel) => (await readFile(path.join(REPO, rel), "utf8")).replace(/\r\n/g, "\n");
const BUBBLES_JS = await read("app/ui/agent-bubbles.js");
const COMPONENTS_CSS = await read("app/styles/components.css");

const code = (source) =>
  source
    .split(/\r?\n/)
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");
const BUBBLES_CODE = code(BUBBLES_JS);
const CSS_STRIPPED = COMPONENTS_CSS.replace(/\/\*[\s\S]*?\*\//g, "");

/** 取 `.selector { … }` 的声明块（同一选择器可能有多条规则，拼起来）。 */
function blockOf(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...css.matchAll(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\}`, "g"))].map((m) => m[1]).join("\n");
}

/**
 * 0.5.0-X6：从 `from`（一个 `{`）开始按大括号配平，返回配对的 `}` 下标（找不到就 -1）。
 *
 * 为什么需要：`@media (hover: none)` 里现在嵌了三条规则，原来「找第一个 \n}」
 * 的切法会在第一条内层规则处提前截断，后面的断言就看不到真代码了。
 */
function matchingBrace(text, from) {
  let depth = 0;
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 气泡段正文（段头逐字，与 agent-bubbles.test.mjs 的 bubbleSection() 同一算法）。 */
const SECTION_MARKER =
  "/* =====================================================================\n * 气泡列（0.4.0 需求 4/5：抽屉收起时 AI 过程贴终端右侧显示）";
function bubbleSection() {
  const start = COMPONENTS_CSS.indexOf(SECTION_MARKER);
  assert.ok(start >= 0, "「气泡列」段头必须逐字存在");
  const headEnd = COMPONENTS_CSS.indexOf("*/", start + SECTION_MARKER.length);
  assert.ok(headEnd > start);
  const after = headEnd + 2;
  const next = COMPONENTS_CSS.indexOf("/* =====================================================================", after);
  return COMPONENTS_CSS.slice(after, next > after ? next : COMPONENTS_CSS.length);
}
const SECTION_CODE = bubbleSection().replace(/\/\*[\s\S]*?\*\//g, "");

/* ---------------------------------------------------------------- fake DOM */

function fakeElement(tag) {
  const attributes = {};
  const attrName = (prop) => `data-${String(prop).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
  const node = {
    tagName: String(tag || "").toUpperCase(),
    nodeType: 1,
    children: [],
    attributes,
    dataset: new Proxy(
      {},
      {
        get: (_, prop) => attributes[attrName(prop)],
        set: (_, prop, value) => {
          attributes[attrName(prop)] = String(value);
          return true;
        },
        deleteProperty: (_, prop) => {
          delete attributes[attrName(prop)];
          return true;
        },
        has: (_, prop) => attrName(prop) in attributes,
      },
    ),
    className: "",
    style: {},
    hidden: false,
    open: false,
    _text: "",
    _html: "",
    parentNode: null,
    get firstChild() {
      return this.children[0] || null;
    },
    get nextSibling() {
      const parent = this.parentNode;
      if (!parent) return null;
      const index = parent.children.indexOf(this);
      return index >= 0 ? parent.children[index + 1] || null : null;
    },
    set textContent(value) {
      this._text = value === undefined || value === null ? "" : String(value);
      this._html = "";
      for (const child of this.children) child.parentNode = null;
      this.children = [];
    },
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this.children.map((child) => child.textContent).join("");
    },
    set innerHTML(value) {
      this._html = value === undefined || value === null ? "" : String(value);
    },
    get innerHTML() {
      return this._html;
    },
    setAttribute(name, value) {
      attributes[name] = String(value);
      if (name === "class") this.className = String(value);
    },
    getAttribute(name) {
      return name in attributes ? attributes[name] : null;
    },
    removeAttribute(name) {
      delete attributes[name];
    },
    appendChild(child) {
      detach(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    append(...items) {
      for (const item of items) this.appendChild(item);
    },
    insertBefore(child, ref) {
      detach(child);
      child.parentNode = this;
      if (!ref) {
        this.children.push(child);
        return child;
      }
      const index = this.children.indexOf(ref);
      if (index < 0) this.children.push(child);
      else this.children.splice(index, 0, child);
      return child;
    },
    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) this.children.splice(index, 1);
      child.parentNode = null;
      return child;
    },
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    },
    addEventListener(type, fn) {
      this._listeners = this._listeners || {};
      (this._listeners[type] = this._listeners[type] || []).push(fn);
    },
    removeEventListener(type, fn) {
      const list = (this._listeners && this._listeners[type]) || [];
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    },
    /** 派发一个事件；返回「preventDefault 有没有被调用」（Space 那条断言要用）。 */
    dispatch(type, event = {}) {
      let prevented = false;
      let stopped = false;
      const payload = {
        type,
        target: this,
        currentTarget: this,
        key: event.key,
        preventDefault: () => {
          prevented = true;
        },
        stopPropagation: () => {
          stopped = true;
        },
        ...event,
      };
      // event 里显式给的 preventDefault 会覆盖上面那个计数器（测试可以自己包）。
      if (event.preventDefault) payload.preventDefault = event.preventDefault;
      if (event.stopPropagation) payload.stopPropagation = event.stopPropagation;
      for (const fn of ((this._listeners && this._listeners[type]) || []).slice()) fn(payload);
      return { prevented, stopped };
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      const cls = String(selector).replace(/^\./, "");
      const out = [];
      const walk = (n) => {
        for (const child of n.children) {
          if (child.nodeType !== 1) continue;
          if (String(child.className || "").split(/\s+/).includes(cls)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    },
  };
  return node;

  function detach(child) {
    if (child && child.parentNode) child.parentNode.removeChild(child);
  }
}

function installFakeDocument() {
  const original = globalThis.document;
  globalThis.document = {
    createElement: (tag) => fakeElement(tag),
    createTextNode: (text) => ({ nodeType: 3, parentNode: null, textContent: String(text) }),
    addEventListener: () => {},
    removeEventListener: () => {},
    activeElement: null,
  };
  return {
    restore() {
      if (original === undefined) delete globalThis.document;
      else globalThis.document = original;
    },
  };
}

function snapshot(overrides = {}) {
  return {
    currentSessionId: "s-kbd",
    status: "running",
    error: null,
    turns: [
      {
        round: 1,
        question: "键盘能不能用",
        summary: "结论",
        streamText: "",
        steps: [
          { stepId: "st-1", index: 0, kind: "command", status: "done", command: "ls", output: "a" },
        ],
      },
    ],
    sessionPending: [{ approvalId: "ap-kbd", round: 1, command: "rm -rf tmp", why: "要清理" }],
    ...overrides,
  };
}

let counter = 0;
async function mountBubbles() {
  counter += 1;
  const url = pathToFileURL(path.join(REPO, "app", "ui", "agent-bubbles.js")).href;
  const mod = await import(`${url}?kbd=${counter}`);
  const mount = fakeElement("div");
  const bubble = mod.default({ mount });
  return { bubble, root: bubble.element };
}

/* ============================================================ 1. tabindex */

test("D4-1：每条气泡都有 tabindex=0（全部加，不只可交互的）", async () => {
  assert.match(BUBBLES_CODE, /tabindex: "0"/, "构建气泡时必须写 tabindex");
  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    bubble.render(snapshot());
    assert.ok(root.children.length >= 4, "human / step / summary / approval");
    for (const node of root.children) {
      assert.equal(node.getAttribute("tabindex"), "0", "每条气泡都要进 Tab 序列");
    }
  } finally {
    fake.restore();
  }
});

test("D4-1b：初始 aria-expanded=false（收起态），且写在构建气泡的那一支", async () => {
  assert.match(BUBBLES_CODE, /"aria-expanded": "false"/, "气泡初始必须是「收起」给读屏");
  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    bubble.render(snapshot());
    for (const node of root.children) {
      assert.equal(node.getAttribute("aria-expanded"), "false");
      assert.equal(node.getAttribute("data-pinned"), null, "初始不是钉住的");
    }
  } finally {
    fake.restore();
  }
});

/* ================================================== 2. Enter / Space 钉住 */

test("D4-2：Enter 切 data-pinned=true + aria-expanded=true；再按一次收回", async () => {
  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    bubble.render(snapshot());
    const node = root.children[0];

    node.dispatch("keydown", { key: "Enter" });
    assert.equal(node.getAttribute("data-pinned"), "true");
    assert.equal(node.getAttribute("aria-expanded"), "true");
    assert.equal(node.dataset.pinned, "true", "dataset 与属性必须是同一份数据");

    node.dispatch("keydown", { key: "Enter" });
    assert.equal(node.getAttribute("data-pinned"), null, "再按一次必须收回");
    assert.equal(node.dataset.pinned, undefined);
    assert.equal(node.getAttribute("aria-expanded"), "false");
  } finally {
    fake.restore();
  }
});

test("D4-3：Space 也切 data-pinned，并且 **preventDefault**（否则会把列滚一屏）", async () => {
  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    bubble.render(snapshot());
    const node = root.children[1];

    const first = node.dispatch("keydown", { key: " " });
    assert.equal(first.prevented, true, "Space 必须 preventDefault");
    assert.equal(node.getAttribute("data-pinned"), "true");

    const second = node.dispatch("keydown", { key: " " });
    assert.equal(second.prevented, true);
    assert.equal(node.getAttribute("data-pinned"), null);

    // Enter 也 preventDefault（气泡不是一个「默认动作」控件，但一律拦住更安全）。
    const enter = node.dispatch("keydown", { key: "Enter" });
    assert.equal(enter.prevented, true);
    // 浏览器老内核报 "Spacebar" 也要认。
    node.dispatch("keydown", { key: "Enter" }); // 收回
    const legacy = node.dispatch("keydown", { key: "Spacebar" });
    assert.equal(legacy.prevented, true);
    assert.equal(node.getAttribute("data-pinned"), "true");
  } finally {
    fake.restore();
  }
});

test("D4-4：焦点在里面的按钮上时，Enter / Space 不许被气泡抢走", async () => {
  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    bubble.render(snapshot());
    const approval = root.children.find((node) => node.dataset.kind === "approval");
    // fake DOM 的 querySelector 只认单类选择器；这里直接看 .bubble-actions 的子节点。
    const actions = approval.querySelector(".bubble-actions");
    assert.ok(actions, "确认卡里必须有 .bubble-actions");
    const button = actions.children.find((n) => n.getAttribute("data-role") === "bubble-approve");
    assert.ok(button, "确认卡里必须有执行按钮");

    // 事件从按钮冒上来：target !== currentTarget → 气泡不处理。
    const result = approval.dispatch("keydown", { key: " ", target: button, currentTarget: approval });
    assert.equal(result.prevented, false, "按钮自己的 Space 语义必须保留");
    assert.equal(approval.getAttribute("data-pinned"), null, "按钮上的键不许把气泡钉住");
  } finally {
    fake.restore();
  }
});

test("D4-5：其它键（Tab / 字母 / 方向键）不触发钉住", async () => {
  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    bubble.render(snapshot());
    const node = root.children[0];
    for (const key of ["Tab", "a", "ArrowDown", "Escape", "Shift", "F1"]) {
      const r = node.dispatch("keydown", { key });
      assert.equal(r.prevented, false, `${key} 不该被 preventDefault`);
      assert.equal(node.getAttribute("data-pinned"), null, `${key} 不该钉住气泡`);
    }
  } finally {
    fake.restore();
  }
});

/* ============================================================ 3. 测试钩子 */

test("D4-6：setPinned 钩子与真实 keydown 走同一个函数（幂等、可显式给值）", async () => {
  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    bubble.render(snapshot());
    const node = root.children[0];
    assert.equal(typeof bubble.setPinned, "function");

    bubble.setPinned(node, true);
    assert.equal(node.getAttribute("data-pinned"), "true");
    assert.equal(node.getAttribute("aria-expanded"), "true");
    // 再设一次 true 不许翻回 false（幂等）。
    bubble.setPinned(node, true);
    assert.equal(node.getAttribute("data-pinned"), "true");
    bubble.setPinned(node, false);
    assert.equal(node.getAttribute("data-pinned"), null);
    assert.equal(node.getAttribute("aria-expanded"), "false");
    // 传 null 不许抛。
    bubble.setPinned(null, true);
  } finally {
    fake.restore();
  }
});

/* ============================================================== 4. CSS */

test("D4-7：CSS 有 [data-pinned=\"true\"] 的两条展开规则，且特异性压过收起态", () => {
  assert.match(
    blockOf(CSS_STRIPPED, '.agent-bubbles .agent-bubble[data-pinned="true"] .bubble-body'),
    /display:\s*block/,
    "钉住的气泡必须显式打开正文",
  );
  assert.match(
    blockOf(CSS_STRIPPED, '.agent-bubbles .agent-bubble[data-pinned="true"] .bubble-actions'),
    /display:\s*flex/,
    "钉住的气泡必须显式打开按钮",
  );
  // 0.5.0-X6：收起态从「列级 hover」下放到「单条级」—— 原断言取的是
  // `.agent-bubbles:not(:hover):not(:focus-within) .bubble-body`（0,4,0），
  // 那套选择器已按设计删除，改成单条收起态 `.agent-bubble .bubble-body`（0,2,0）。
  const hiddenBody = blockOf(CSS_STRIPPED, ".agent-bubble .bubble-body");
  assert.match(hiddenBody, /display:\s*none/, "收起态仍然要藏正文");
  const pinnedSelector = '.agent-bubbles .agent-bubble[data-pinned="true"] .bubble-body';
  const specificity = (selector) => {
    const classes = (selector.match(/\.[a-zA-Z-]+/g) || []).length;
    const attrs = (selector.match(/\[[^\]]+\]/g) || []).length;
    return classes + attrs;
  };
  assert.ok(
    specificity(pinnedSelector) > specificity(".agent-bubble .bubble-body"),
    "钉住必须压过单条收起态（否则一失焦就缩回）",
  );
});

test("D4-8：.agent-bubble:focus-visible 有焦点环（只用令牌，不许颜色字面量）", () => {
  const block = blockOf(CSS_STRIPPED, ".agent-bubble:focus-visible");
  assert.ok(block.length > 0, "缺少 .agent-bubble:focus-visible 规则");
  assert.match(block, /outline:\s*2px solid var\(--term-focus\)/, "焦点环必须走 --term-focus");
  assert.match(block, /outline-offset:/, "要留 offset，环才不会贴在边框上");
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(block), false, "焦点环不许写 hex 颜色");
});

test("D4-9（0.5.0-X6 重写切割）：触屏（hover: none）默认展开正文与按钮（没有 hover 可用）", () => {
  const at = SECTION_CODE.indexOf("@media (hover: none)");
  assert.ok(at >= 0, "气泡段里必须有 @media (hover: none)");
  // X6：媒体块里多了 `.agent-bubble { padding: 6px 8px; }` 这条嵌套规则，
  // 原来「找第一个 \n} 」的切法会在内层规则处提前截断 —— 改成按大括号配平。
  const open = SECTION_CODE.indexOf("{", at);
  const close = matchingBrace(SECTION_CODE, open);
  const body = SECTION_CODE.slice(open + 1, close > open ? close : open + 400);
  assert.match(body, /\.bubble-body\s*\{\s*display:\s*block/, "触屏默认展开正文");
  assert.match(body, /\.bubble-actions\s*\{\s*display:\s*flex/, "触屏默认显示按钮");
  assert.match(body, /\.agent-bubble\s*\{\s*padding:\s*6px 8px/, "触屏不许停在收起态的 3px 内边距");
});

test("D4-10：键盘相关的两条规则都在气泡段里（不是散落在别处）", () => {
  assert.ok(SECTION_CODE.includes('[data-pinned="true"]'), "钉住规则必须在气泡段");
  assert.ok(SECTION_CODE.includes(":focus-visible"), "焦点环必须在气泡段");
  // 段内仍然不许有 transition / animation（D4 只加 display 切换，不加动效）。
  assert.equal(/\btransition\s*:/.test(SECTION_CODE), false);
  assert.equal(/\banimation\s*:/.test(SECTION_CODE), false);
  assert.equal(/@keyframes/.test(SECTION_CODE), false);
});

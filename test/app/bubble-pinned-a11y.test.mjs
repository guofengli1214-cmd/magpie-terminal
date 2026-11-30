// 0.5.0 F5 / N4 + N6：钉住态列宽跟随 + 键盘进气泡列（Alt+B / Escape）。
//
// 两条真浏览器缺陷（原始证据在 .dispatch/0.5.0/verify2/artifacts/）：
//   N4（probe-d5-pinned-keyboard.json）：Enter 钉住后焦点一移开，列宽从 45% 缩回 25%
//      （380px 视口实测 83px），三个按钮被压到 31×33，「剩下的都自动执行」被裁；
//      640px 下 .bubble-actions 也溢出（scrollWidth 126 > clientWidth 96）。
//      语义很直白：钉住 = 「这条我要一直看着」，列宽必须和悬停态一样。
//   N6（probe-d4-taborder.json）：xterm 自己吃掉 Tab（终端的正确行为，不能改），
//      连按 12 次都留在 xterm 里，要 Shift+Tab 倒着绕 12 步才摸到气泡列。
//      所以给一条**明确**的键盘入口：Alt+B 进列、Escape 回终端，绝不抢 Tab。
//
// 本组钉住的实现细节（改回去就会重新踩坑）：
//   * `syncPinnedState()` 在 setPinned / render / destroy 三处同步，不用 `:has()`
//     （本仓已有三处 `:has()` 无 @supports 兜底，D8 已记为已知限制，不许再加）；
//   * CSS 只用根节点上的 `[data-pinned="true"]`，声明块里就是 `width: 45%`；
//   * 气泡段仍然 0 处 transition / animation / @keyframes（宽度必须瞬切）；
//   * 列容器 `tabindex="-1"`（脚本可聚焦，但不进 Tab 序列）；
//   * 代码里不出现任何对 `Tab` 键的拦截。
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

/** 去掉注释行，只在真代码里断言（不匹配说明文字）。 */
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

/** 气泡段正文（段头逐字，与 agent-bubbles.test.mjs / bubble-keyboard.test.mjs 同一算法）。 */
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

/** 取一个具名函数的源码（到下一个两空格缩进的 `}` 为止 —— 函数体内部都更深）。 */
function functionSource(name) {
  const at = BUBBLES_CODE.indexOf(`function ${name}(`);
  assert.ok(at >= 0, `源码里缺少 function ${name}(`);
  const end = BUBBLES_CODE.indexOf("\n  }", at);
  assert.ok(end > at, `function ${name} 的收尾缩进异常`);
  return BUBBLES_CODE.slice(at, end + 4);
}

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
    contains(other) {
      let cursor = other;
      while (cursor) {
        if (cursor === this) return true;
        cursor = cursor.parentNode || null;
      }
      return false;
    },
    /** 0.5.0 N6 断言要用：聚焦在真实 DOM 里会改 document.activeElement。 */
    focus() {
      if (globalThis.document) globalThis.document.activeElement = this;
    },
    blur() {
      if (globalThis.document && globalThis.document.activeElement === this) {
        globalThis.document.activeElement = null;
      }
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
    listenerCount(type) {
      return ((this._listeners && this._listeners[type]) || []).length;
    },
    /** 派发一个事件；返回「preventDefault / stopPropagation 有没有被调用」。 */
    dispatch(type, event = {}) {
      let prevented = false;
      let stopped = false;
      const payload = {
        type,
        target: this,
        currentTarget: this,
        key: event.key,
        altKey: false,
        preventDefault: () => {
          prevented = true;
        },
        stopPropagation: () => {
          stopped = true;
        },
        ...event,
      };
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
    getBoundingClientRect() {
      return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
    },
  };
  return node;

  function detach(child) {
    if (child && child.parentNode) child.parentNode.removeChild(child);
  }
}

/**
 * 装一个假 document + 假 window。
 *
 * window 必须存在：Alt+B 的监听挂在 `window` 的 keydown（capture）上，
 * 模块创建时按 `typeof window !== "undefined"` 判断 —— 没有 window 就装不上，
 * 这条路径在单测里就永远是死的。所以这里给出最小可用的 window，
 * 只做「收监听 + 能被 dispatch」这一件事。
 */
function installFakeGlobals() {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const selectors = new Map();
  const documentStub = {
    createElement: (tag) => fakeElement(tag),
    createTextNode: (text) => ({ nodeType: 3, parentNode: null, textContent: String(text) }),
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: (selector) => selectors.get(selector) || null,
    activeElement: null,
  };
  const windowStub = {
    innerHeight: 900,
    _listeners: {},
    addEventListener(type, fn) {
      (this._listeners[type] = this._listeners[type] || []).push(fn);
    },
    removeEventListener(type, fn) {
      const list = this._listeners[type] || [];
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    },
    listenerCount(type) {
      return (this._listeners[type] || []).length;
    },
    dispatch(type, event = {}) {
      let prevented = false;
      let stopped = false;
      const payload = {
        type,
        key: event.key,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        preventDefault: () => {
          prevented = true;
        },
        stopPropagation: () => {
          stopped = true;
        },
        ...event,
      };
      if (event.preventDefault) payload.preventDefault = event.preventDefault;
      if (event.stopPropagation) payload.stopPropagation = event.stopPropagation;
      for (const fn of (this._listeners[type] || []).slice()) fn(payload);
      return { prevented, stopped };
    },
  };
  globalThis.document = documentStub;
  globalThis.window = windowStub;
  return {
    document: documentStub,
    window: windowStub,
    selectors,
    restore() {
      if (originalDocument === undefined) delete globalThis.document;
      else globalThis.document = originalDocument;
      if (originalWindow === undefined) delete globalThis.window;
      else globalThis.window = originalWindow;
    },
  };
}

function snapshot(overrides = {}) {
  return {
    currentSessionId: "s-a11y",
    status: "running",
    error: null,
    turns: [
      {
        round: 1,
        question: "钉住之后列宽还够吗",
        summary: "结论",
        streamText: "",
        steps: [
          { stepId: "st-1", index: 0, kind: "command", status: "done", command: "ls", output: "a" },
        ],
      },
    ],
    sessionPending: [{ approvalId: "ap-a11y", round: 1, command: "rm -rf tmp", why: "要清理" }],
    ...overrides,
  };
}

let counter = 0;
async function mountBubbles(options = {}) {
  counter += 1;
  const url = pathToFileURL(path.join(REPO, "app", "ui", "agent-bubbles.js")).href;
  const mod = await import(`${url}?a11y=${counter}`);
  const mount = fakeElement("div");
  const bubble = mod.default({ mount, ...options });
  return { bubble, root: bubble.element };
}

/* ============================================================ 1. 状态同步 */

test("N4-1：syncPinnedState 存在，且 setPinned 与 render 都调用它", () => {
  assert.match(BUBBLES_CODE, /function syncPinnedState\(\)\s*\{/, "必须有 syncPinnedState()");
  const setPinnedSrc = functionSource("setPinned");
  assert.ok(setPinnedSrc.includes("syncPinnedState()"), "setPinned 末尾必须同步根节点状态");
  const renderSrc = functionSource("render");
  assert.ok(renderSrc.includes("syncPinnedState()"), "render 末尾必须同步根节点状态（行增删之后）");
  // AC4 的 grep 口径：调用点 ≥ 2（定义那一行不算调用）。
  const calls = (BUBBLES_CODE.match(/syncPinnedState\(\)/g) || []).length;
  assert.ok(calls >= 3, `syncPinnedState() 的调用点应 ≥2（加定义共 ≥3），实测 ${calls}`);
  // destroy 里也要清（节点马上被移除，但状态不许留在闭包外）。
  assert.match(BUBBLES_CODE, /delete root\.dataset\.pinned;/, "destroy 必须清掉 data-pinned");
});

test("N4-1b：不用 :has() —— 宽度开关走根节点数据属性，不新增一处无兜底的 :has()", () => {
  assert.equal(
    /:has\(\s*\.agent-bubble\[data-pinned/.test(BUBBLES_CODE),
    false,
    "不许在 JS/CSS 里用 :has() 实现钉住态列宽（D8 已知限制，别再增加）",
  );
  assert.equal(
    SECTION_CODE.includes(':has(.agent-bubble[data-pinned'),
    false,
    "气泡段里不许新增这种 :has()",
  );
});

/* ================================================================== 2. CSS */

test("N4-2：.agent-bubbles[data-pinned=\"true\"] 的声明块含 width: 45%", () => {
  const block = blockOf(CSS_STRIPPED, '.agent-bubbles[data-pinned="true"]');
  assert.ok(block.length > 0, "缺少 .agent-bubbles[data-pinned=\"true\"] 规则");
  assert.match(block, /width:\s*45%/, "钉住态列宽必须与悬停态一致（45%）");
  // 静止态仍然是 25%（R7 锁死，这里只做回归确认）。
  assert.match(blockOf(CSS_STRIPPED, ".agent-bubbles"), /width:\s*25%/);
  // 规则必须落在气泡段里（不许散到别处）。
  assert.ok(SECTION_CODE.includes('[data-pinned="true"]'), "钉住态列宽规则必须在气泡段");
});

test("N4-3：气泡段仍然 0 处 transition / animation / @keyframes（宽度必须瞬切）", () => {
  assert.equal(/\btransition\s*:/.test(SECTION_CODE), false, "气泡段不许有 transition");
  assert.equal(/\banimation\s*:/.test(SECTION_CODE), false, "气泡段不许有 animation");
  assert.equal(/@keyframes/.test(SECTION_CODE), false, "气泡段不许有 @keyframes");
});

/* ============================================================ 3. 假 DOM 行为 */

test("N4-4：setPinned(true) 让根节点带 data-pinned，setPinned(false) 删掉它", async () => {
  const fake = installFakeGlobals();
  try {
    const { bubble, root } = await mountBubbles();
    bubble.render(snapshot());
    assert.ok(root.children.length >= 2, "至少两条气泡");
    assert.equal(root.getAttribute("data-pinned"), null, "初始没有钉住的气泡");

    const first = root.children[0];
    bubble.setPinned(first, true);
    assert.equal(root.dataset.pinned, "true", "钉住一条 → 整列带 data-pinned");
    assert.equal(root.getAttribute("data-pinned"), "true");

    // 第二条也钉住、再松开一条：只要还有一条钉着，列宽就不许缩回去。
    const second = root.children[1];
    bubble.setPinned(second, true);
    bubble.setPinned(first, false);
    assert.equal(root.dataset.pinned, "true", "还剩一条钉住 → 仍然展开");

    bubble.setPinned(second, false);
    assert.equal(root.dataset.pinned, undefined, "一条都不钉 → 属性被删");
    assert.equal(root.getAttribute("data-pinned"), null);
  } finally {
    fake.restore();
  }
});

test("N4-5：render() 之后若没有任何气泡被钉住，root.dataset.pinned 不存在", async () => {
  const fake = installFakeGlobals();
  try {
    const { bubble, root } = await mountBubbles();
    bubble.render(snapshot());
    assert.equal(root.getAttribute("data-pinned"), null, "纯渲染不产生钉住态");

    // 钉住 → 下一次 render 把这条气泡丢掉（待确认被点掉）→ 状态必须跟着清。
    const approval = root.children.find((node) => node.dataset.kind === "approval");
    assert.ok(approval, "快照里有一条待确认");
    bubble.setPinned(approval, true);
    assert.equal(root.getAttribute("data-pinned"), "true");

    bubble.render(snapshot({ sessionPending: [] }));
    assert.equal(
      root.getAttribute("data-pinned"),
      null,
      "被丢弃的钉住气泡不许把「整列 45%」留脏",
    );
    assert.equal(root.dataset.pinned, undefined);
  } finally {
    fake.restore();
  }
});

/* ============================================================ 4. 键盘入口 */

test("N6-6：Alt+B 把焦点送到最新一条气泡，且只有列可见时才 preventDefault", async () => {
  // 源码口径：Alt + key 小写比较（event.code 兜底），preventDefault 在可见性判断之后。
  assert.match(BUBBLES_CODE, /event\.altKey/, "必须判断 event.altKey");
  assert.match(BUBBLES_CODE, /\.toLowerCase\(\)/, "key 必须小写比较（大小写锁定 / Shift 都要认）");
  assert.match(BUBBLES_CODE, /event\.code !== "KeyB"/, "必须有 event.code === \"KeyB\" 的兜底");
  assert.match(BUBBLES_CODE, /window\.addEventListener\("keydown", onWindowKeyDown, true\)/, "Alt+B 必须挂在 window 的 capture 阶段");
  const altB = BUBBLES_CODE.slice(BUBBLES_CODE.indexOf("function onWindowKeyDown("));
  const visibleAt = altB.indexOf('root.dataset.visible === "false"');
  const preventAt = altB.indexOf("event.preventDefault()");
  assert.ok(visibleAt >= 0 && preventAt > visibleAt, "preventDefault 必须只在列可见时才调用");

  const fake = installFakeGlobals();
  try {
    let drawerOpen = false;
    const { bubble, root } = await mountBubbles({ isDrawerOpen: () => drawerOpen });
    bubble.render(snapshot());
    // 监听确实装上了（没有 window 的话这条路径在单测里是死的）。
    assert.ok(fake.window.listenerCount("keydown") >= 1, "window 上必须有 keydown 监听");

    const hit = fake.window.dispatch("keydown", { key: "B", altKey: true });
    assert.equal(hit.prevented, true, "可见时命中要 preventDefault（别让浏览器抢）");
    assert.equal(
      fake.document.activeElement,
      root.children[root.children.length - 1],
      "焦点必须落到**最后一条**气泡上",
    );

    // 大小写：小写 b 也认（CapsLock 关掉的常规形态）。
    fake.window.dispatch("keydown", { key: "b", altKey: true });
    assert.equal(
      fake.document.activeElement,
      root.children[root.children.length - 1],
      "小写 b 同样生效",
    );

    // 不带 Alt：不许动（B 就是打字母）。
    fake.document.activeElement = null;
    const plain = fake.window.dispatch("keydown", { key: "b", altKey: false });
    assert.equal(plain.prevented, false, "没有 Alt 不许拦截");
    assert.equal(fake.document.activeElement, null, "没有 Alt 不许跳焦点");

    // 列不可见（抽屉开着）：不拦截、不跳焦点。
    drawerOpen = true;
    bubble.render(snapshot());
    assert.equal(root.dataset.visible, "false");
    fake.document.activeElement = null;
    const hidden = fake.window.dispatch("keydown", { key: "b", altKey: true });
    assert.equal(hidden.prevented, false, "列不可见时必须放行（不抢浏览器 / 其它处理）");
    assert.equal(fake.document.activeElement, null, "列不可见时不许跳焦点");
  } finally {
    fake.restore();
  }
});

test("N6-6b：Escape 从气泡列回终端（优先 xterm-helper-textarea），并 stopPropagation", async () => {
  assert.match(BUBBLES_CODE, /event\.key !== "Escape"/, "必须有 Escape 处理");
  assert.match(BUBBLES_CODE, /\.xterm-helper-textarea/, "必须优先把焦点还给 xterm 的输入框");
  assert.match(BUBBLES_CODE, /\[data-role="terminal-host"\]/, "取不到 xterm 时回落到终端容器");
  assert.match(BUBBLES_CODE, /root\.addEventListener\("keydown", onColumnKeyDown\)/, "Escape 必须挂在列容器上");

  const fake = installFakeGlobals();
  try {
    const { bubble, root } = await mountBubbles();
    bubble.render(snapshot());
    const terminal = fakeElement("textarea");
    terminal.className = "xterm-helper-textarea";
    fake.selectors.set(".xterm-helper-textarea", terminal);

    const node = root.children[0];
    fake.document.activeElement = node;
    // 假 DOM 不做冒泡：真浏览器里气泡上的 keydown 会冒到列容器，这里直接在列容器上派发。
    const result = root.dispatch("keydown", { key: "Escape" });
    assert.equal(result.stopped, true, "必须 stopPropagation（别顺手关掉抽屉 / 放大层）");
    assert.equal(fake.document.activeElement, terminal, "焦点必须回到终端");

    // 焦点不在列里：什么都不做（别抢别处的 Escape 语义）。
    const elsewhere = fakeElement("input");
    fake.document.activeElement = elsewhere;
    const outside = root.dispatch("keydown", { key: "Escape" });
    assert.equal(outside.stopped, false, "焦点不在列内时不许 stopPropagation");
    assert.equal(fake.document.activeElement, elsewhere, "焦点不在列内时不许搬走焦点");
  } finally {
    fake.restore();
  }
});

test("N6-7：列容器有 tabindex=\"-1\"（脚本可聚焦，但不进 Tab 序列）", async () => {
  assert.match(BUBBLES_CODE, /tabindex: "-1"/, "构建列容器时必须写 tabindex=\"-1\"");
  const fake = installFakeGlobals();
  try {
    const { root } = await mountBubbles();
    assert.equal(root.getAttribute("tabindex"), "-1", "列容器不进 Tab 序列");
    // 气泡自己仍然是 tabindex="0"（D4 的既有契约不许被这次改动顺手改掉）。
    assert.match(BUBBLES_CODE, /tabindex: "0"/);
  } finally {
    fake.restore();
  }
});

test("N6-8：没有新增对 Tab 的拦截（终端里的 Tab 是 shell 补全）", () => {
  assert.equal(/["']Tab["']/.test(BUBBLES_CODE), false, "源码里不许出现 Tab 键判定");
  assert.equal(/keyCode\s*===?\s*9/.test(BUBBLES_CODE), false, "也不许用 keyCode 9 拦 Tab");
  // 键位处理只认这五个：Enter / Space / Spacebar / Escape / b（Alt+B）。
  // "className" 是 el() 的属性分派分支（不是键盘判定），`typeof … === "string"`
  // 是类型检查，两类都单独排除。
  const keyLines = BUBBLES_CODE.split("\n").filter((line) => !line.includes("typeof"));
  const keyChecks = [...keyLines.join("\n").matchAll(/\bkey\s*[!=]==?\s*"([^"]*)"/g)]
    .map((m) => m[1])
    .filter((value) => value !== "className");
  const allowed = new Set(["Enter", " ", "Spacebar", "Escape", "b"]);
  for (const key of keyChecks) {
    assert.ok(allowed.has(key), `出现了预期外的键位判定：${key}`);
  }
});

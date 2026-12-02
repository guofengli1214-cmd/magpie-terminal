// 0.5.0 前端·气泡重写：终端右侧 AI 气泡列的契约 + **真跑**的行为断言。
//
// 0.4.0 那一版测试几乎全是源码字符串断言（`root.textContent = ""`、
// `const turn = turns[turns.length - 1]`、`-webkit-line-clamp`、
// `body: summary.slice(0, SUMMARY_TEXT_LIMIT)` …），而这几条正是 0.5.0 要改掉的行为，
// 所以它们被换成了「等价意图」的新断言（R1–R7 一一对应，见每组的注释）：
//
//   R1 模块契约 / 无 mount 降级 / 无 window.prompt·confirm·alert / 无 emoji
//   R2 DOM 结构与 class 链、五 kind、七项 STATUS_GLYPH、审批按钮 data-role 与文案
//   R3 可见性、只读 snapshot、审批点数与 dataset.approvalId、MAX_BUBBLES 从最早丢
//   R4 执行 / 跳过两条 safeApprove 逐字、失败提示逐字、不自己发 ws 帧
//   R5 index.html 挂载点位置、app.js 接线（mount / onApprove→approveAgent）、刷新点
//   R6 旧 approval-popover 彻底不存在、__termDebugBubbles 存在且探针字段齐
//   R7 CSS 气泡段：段头逐字、选择器与关键声明在位、段内无颜色字面量
//
// 行为部分**真跑模块**（不是猜源码）：仓里没有 jsdom（见 download-dir-ui.test.mjs
// 的说明），但气泡列只用到 createElement / createTextNode / append / insertBefore /
// remove / querySelector 这几个 API，下面这份 DOM 桩就足够把真实的 createAgentBubbles
// 跑起来 —— 增量渲染、滚动保持、markdown 降级、diff 卡这些只能这么证。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");

async function read(rel) {
  // Windows 上 core.autocrlf=true 的检出会把源文件写成 CRLF，而本文件的段头 marker
  // 是按 `\n` 做精确 indexOf 的 → CRLF 下恒为 -1。
  const text = await readFile(path.join(REPO, rel), "utf8");
  return text.replace(/\r\n/g, "\n");
}

const BUBBLES_JS = await read("app/ui/agent-bubbles.js");
const APP_JS = await read("app/app.js");
const INDEX_HTML = await read("app/index.html");
const COMPONENTS_CSS = await read("app/styles/components.css");

/** 去掉注释与空行，只在真代码里断言（不匹配说明文字）。 */
const code = (source) =>
  source
    .split(/\r?\n/)
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");

const BUBBLES_CODE = code(BUBBLES_JS);
const APP_CODE = code(APP_JS);

/** CSS 去注释（只看真声明）。 */
const CSS_STRIPPED = COMPONENTS_CSS.replace(/\/\*[\s\S]*?\*\//g, "");

/** 取 `.selector { ... }` 的声明块（同一选择器可能有多条规则，拼起来）。 */
function blockOf(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matches = [...css.matchAll(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\}`, "g"))].map((m) => m[1]);
  return matches.join("\n");
}

/** 气泡列段的起点（段头逐字，测试用它当边界）。 */
const SECTION_MARKER =
  "/* =====================================================================\n * 气泡列（0.4.0 需求 4/5：抽屉收起时 AI 过程贴终端右侧显示）";

/** 气泡段的**正文**（段头注释结束后到文件末尾 / 下一个段头为止）。 */
function bubbleSection() {
  const start = COMPONENTS_CSS.indexOf(SECTION_MARKER);
  assert.ok(start >= 0, "「气泡列」段头必须逐字存在");
  // 段头注释的结尾 */ 之后才是真声明；从 */ 后面切，注释里的词就不会被 grep 到。
  const headEnd = COMPONENTS_CSS.indexOf("*/", start + SECTION_MARKER.length);
  assert.ok(headEnd > start, "段头注释必须闭合");
  const after = headEnd + 2;
  const next = COMPONENTS_CSS.indexOf("/* =====================================================================", after);
  return COMPONENTS_CSS.slice(after, next > after ? next : COMPONENTS_CSS.length);
}

/** 段内去注释的声明（AC3/AC4/AC5 的 grep 都用它，免得把说明文字算进去）。 */
const SECTION_CODE = bubbleSection().replace(/\/\*[\s\S]*?\*\//g, "");

/**
 * 从 `from` 开始按大括号配平，返回与之配对的 `}` 下标（找不到就 -1）。
 *
 * 0.5.0-X4（N2）：只数真大括号。CSS 段里已经去过注释，所以不会有注释里的括号干扰。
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

/**
 * 扫描 `text`，找出所有 `header`（如 `@media (max-width: 480px)`）开头的块。
 *
 * @returns {{open: number, close: number}[]} `open` = 该块 `{` 的下标，`close` = 配对的 `}` 下标
 */
function mediaBlockRanges(text, header) {
  const out = [];
  let at = text.indexOf(header);
  while (at >= 0) {
    const open = text.indexOf("{", at + header.length);
    if (open < 0) break;
    const close = matchingBrace(text, open);
    if (close < 0) break;
    out.push({ open, close });
    at = text.indexOf(header, close + 1);
  }
  return out;
}

/**
 * 按正则找到一条规则的选择器头，再配平出它自己的 `{}` 区间。
 *
 * @returns {{open: number, close: number}|null} `open` = 规则 `{` 的下标，`close` = 配对的 `}` 下标
 */
function ruleBlockRange(text, headerPattern) {
  const match = headerPattern.exec(text);
  if (!match) return null;
  const open = match.index + match[0].length - 1;
  if (text[open] !== "{") return null;
  const close = matchingBrace(text, open);
  return close < 0 ? null : { open, close };
}

/* ================================================================ DOM 桩 */

/**
 * 「够用」的 fake DOM。
 *
 * 刻意只实现气泡列真正用到的 API：createElement / createTextNode、append / appendChild /
 * insertBefore / remove / removeChild、querySelector(All) / getElementsByClassName，以及
 * textContent / innerHTML / dataset / className / open 这几个字段。
 *
 * class 选择器靠 `className` 字段匹配（气泡列只用 `.bubble-head` / `.bubble-body`
 * 这类单类选择器，不需要真选择器引擎）。
 */
function fakeElement(tag) {
  const attributes = {};
  /** camelCase dataset 字段 → data-* 属性名（真实 DOM 里两者是同一份数据）。 */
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
    open: false,
    hidden: false,
    scrollTop: 0,
    clientHeight: 0,
    scrollHeight: 0,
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
    dispatch(type, event = {}) {
      // 0.5.0-X4：容额外字段（focusin 要带 target，pointerdown 要带被按下的节点）。
      const list = (this._listeners && this._listeners[type]) || [];
      for (const fn of list.slice()) fn({ type, target: this, currentTarget: this, ...event });
    },
    /** 自己的祖先链里有没有 `node`（focusin 的「必须在列里」判定要用）。 */
    contains(node) {
      let walk = node;
      while (walk) {
        if (walk === this) return true;
        walk = walk.parentNode;
      }
      return false;
    },
    /** 单类选择器版本的 closest（气泡列只用 `.agent-bubble` 这种）。 */
    closest(selector) {
      const cls = String(selector).replace(/^\./, "");
      let walk = this;
      while (walk) {
        if (String(walk.className || "").split(/\s+/).includes(cls)) return walk;
        walk = walk.parentNode;
      }
      return null;
    },
    /** 几何：默认全 0（「没有布局」），需要时由测试往 `_rect` 里摆一份。 */
    getBoundingClientRect() {
      return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, ...(this._rect || {}) };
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
          if (child.className.split(/\s+/).includes(cls)) out.push(child);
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
  };
  return {
    restore() {
      if (original === undefined) delete globalThis.document;
      else globalThis.document = original;
    },
  };
}

let moduleCounter = 0;

/**
 * 每次都要一份**新的**模块实例：气泡列在模块级持有 `rows` / `markdownCache` 的引用？
 * 不，rows 是闭包里的 —— 但真实原因是不同 test 里要用不同的 mount / options，
 * 各自一个 createAgentBubbles 实例最干净（用 query 参数绕开 ESM 缓存）。
 */
async function loadFactory() {
  moduleCounter += 1;
  const url = pathToFileURL(path.join(REPO, "app", "ui", "agent-bubbles.js")).href;
  const mod = await import(`${url}?case=${moduleCounter}`);
  return mod.default;
}

/** 建一个挂好的实例（fake DOM 必须已经装好）。 */
async function mountBubbles(options = {}) {
  const factory = await loadFactory();
  const mount = fakeElement("div");
  const bubble = factory({ mount, ...options });
  return { mount, bubble, root: bubble.element };
}

/** 快速造一份 agentStore.getSnapshot() 形状的快照。 */
function snapshot(overrides = {}) {
  return {
    currentSessionId: "s-1",
    status: "running",
    error: null,
    turns: [{ round: 1, question: "看看仓库状态", summary: "", streamText: "", steps: [] }],
    sessionPending: [],
    ...overrides,
  };
}

/** 按 class 取某条气泡里的节点。 */
function inBubble(node, selector) {
  return node.querySelector(selector);
}

/* ============================================================ R1 模块契约 */

test("R1：默认导出 createAgentBubbles(options = {}) → { render, destroy, element }", async () => {
  assert.match(BUBBLES_CODE, /export default function createAgentBubbles\(options = \{\}\)/);
  assert.match(BUBBLES_CODE, /^\s*render,\s*$/m);
  assert.match(BUBBLES_CODE, /destroy\(\)\s*\{/);
  assert.match(BUBBLES_CODE, /get element\(\)\s*\{/);
  assert.match(BUBBLES_CODE, /document\.createElement\(tag\)/, "自建 DOM（同 command-orb 的 el 工厂）");

  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    assert.equal(typeof bubble.render, "function");
    assert.equal(typeof bubble.destroy, "function");
    assert.equal(root, bubble.element);
    assert.equal(root.getAttribute("data-role"), "agent-bubbles");
    assert.equal(root.getAttribute("data-visible"), "false", "初始必须是不可见");
  } finally {
    fake.restore();
  }
});

test("R1：没有 mount → 空壳（render 返回 null），绝不回落 document.body", async () => {
  assert.equal(/document\.body/.test(BUBBLES_JS), false, "没有 mount 时返回空壳，绝不挂到 body");
  assert.match(BUBBLES_CODE, /if \(!mount\)\s*\{/);
  assert.match(BUBBLES_CODE, /render: \(\) => null/);

  const fake = installFakeDocument();
  try {
    const factory = await loadFactory();
    const shell = factory({});
    assert.equal(shell.render(snapshot()), null);
    assert.equal(shell.element, null);
    shell.destroy();
  } finally {
    fake.restore();
  }
});

test("R1：不许 window.prompt / confirm / alert（也不许 emoji）", () => {
  assert.equal(/window\.prompt/.test(BUBBLES_JS), false);
  assert.equal(/window\.confirm/.test(BUBBLES_JS), false);
  assert.equal(/\balert\(/.test(BUBBLES_JS), false);
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(BUBBLES_JS), false, "不许用 emoji");
});

/* ============================================================== R2 DOM 契约 */

test("R2：DOM 契约逐字（agent-bubbles / agent-bubble / bubble-*）", () => {
  for (const cls of [
    "agent-bubbles",
    "agent-bubble",
    "bubble-head",
    "bubble-who",
    "bubble-glyph",
    "bubble-tag",
    "bubble-body",
    "bubble-actions",
    "bubble-btn",
  ]) {
    assert.ok(BUBBLES_JS.includes(`"${cls}"`), `缺少 class ${cls}`);
  }
  assert.match(BUBBLES_CODE, /"data-role": "agent-bubbles"/);
  assert.match(BUBBLES_CODE, /"data-visible": "false"/);
  // 三段结构固定：head → body（→ actions 仅 approval），顺序不许调。
  assert.match(BUBBLES_CODE, /node\.append\(head, body\)/);
  assert.match(BUBBLES_CODE, /node\.append\(actions\)/);
});

test("R2：五类 kind 齐全，data-status 只给带状态的种类", async () => {
  for (const kind of ["human", "step", "summary", "error", "approval"]) {
    assert.ok(BUBBLES_JS.includes(`kind: "${kind}"`), `缺少 kind=${kind}`);
  }
  assert.match(BUBBLES_CODE, /\.\.\.\(spec\.status \? \{ "data-status": spec\.status \} : \{\}\)/);
  assert.match(BUBBLES_CODE, /"data-kind": spec\.kind/);

  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    bubble.render(
      snapshot({
        turns: [
          {
            round: 1,
            question: "问题",
            summary: "结论",
            streamText: "",
            steps: [
              { stepId: "st-1", index: 0, kind: "command", status: "done", command: "ls", output: "a" },
            ],
          },
        ],
        sessionPending: [
          { approvalId: "ap-1", round: 1, command: "rm -rf tmp", why: "要清理" },
        ],
      }),
    );
    const kinds = [...root.children].map((node) => node.dataset.kind);
    assert.deepEqual(kinds, ["human", "step", "summary", "approval"]);
    // step / summary 有状态；human / approval 不写 data-status。
    assert.equal(root.children[0].getAttribute("data-status"), null, "human 不写 data-status");
    assert.equal(root.children[1].getAttribute("data-status"), "done");
    assert.equal(root.children[2].getAttribute("data-status"), "done");
    assert.equal(root.children[3].getAttribute("data-status"), null, "approval 无状态");
  } finally {
    fake.restore();
  }
});

test("R2：状态符号表逐字（pending · / running ◐ / awaiting ! / done ✓ / failed ✗ / denied ✗ / skipped –）", () => {
  const table = BUBBLES_JS.slice(
    BUBBLES_JS.indexOf("const STATUS_GLYPH"),
    BUBBLES_JS.indexOf("};", BUBBLES_JS.indexOf("const STATUS_GLYPH")),
  );
  assert.ok(table.length > 0, "缺少状态符号表");
  for (const line of [
    'pending: "·"',
    'running: "◐"',
    'awaiting: "!"',
    'done: "✓"',
    'failed: "✗"',
    'denied: "✗"',
    'skipped: "–"',
  ]) {
    assert.ok(table.includes(line), `状态符号表缺少 ${line}`);
  }
  assert.match(BUBBLES_CODE, /const MAX_BUBBLES = 40;/);
});

test("R2：只有 approval 气泡带按钮（执行 / 剩下的都自动执行 / 跳过 + data-role 逐字）", async () => {
  assert.match(BUBBLES_CODE, /if \(spec\.kind === "approval"\)\s*\{/);
  assert.ok(BUBBLES_JS.includes('"data-role": "bubble-approve"'));
  assert.ok(BUBBLES_JS.includes('"data-role": "bubble-rest"'));
  assert.ok(BUBBLES_JS.includes('"data-role": "bubble-skip"'));
  assert.ok(BUBBLES_JS.includes('"执行"'));
  assert.ok(BUBBLES_JS.includes('"剩下的都自动执行"'));
  assert.ok(BUBBLES_JS.includes('"跳过"'));

  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    bubble.render(
      snapshot({
        sessionPending: [{ approvalId: "ap-9", round: 1, command: "npm i", why: "装依赖" }],
      }),
    );
    const approval = root.children.find((node) => node.dataset.kind === "approval");
    assert.ok(approval, "应当有审批气泡");
    const actions = inBubble(approval, ".bubble-actions");
    assert.ok(actions, "审批气泡必须有 .bubble-actions");
    const buttons = actions.querySelectorAll?.(".bubble-btn") || [];
    assert.equal(buttons.length, 3, "执行 / 剩下的都自动执行 / 跳过");
    assert.equal(actions.children[0].getAttribute("data-role"), "bubble-approve");
    assert.equal(actions.children[0].textContent, "执行");
    assert.equal(actions.children[1].getAttribute("data-role"), "bubble-rest");
    assert.equal(actions.children[1].textContent, "剩下的都自动执行");
    assert.equal(actions.children[2].getAttribute("data-role"), "bubble-skip");
    assert.equal(actions.children[2].textContent, "跳过");
    // 其它 kind 一条都不许带按钮。
    const others = root.children.filter((node) => node.dataset.kind !== "approval");
    for (const node of others) assert.equal(inBubble(node, ".bubble-actions"), null);
  } finally {
    fake.restore();
  }
});

/* ================================================================ R3 渲染 */

test("R3：可见性 = 抽屉关着 + 有当前会话 + 至少一轮（写 dataset.visible，不可见不清 DOM）", async () => {
  assert.match(
    BUBBLES_CODE,
    /const visible =\s*\n?\s*!isDrawerOpen\(\) && data\.currentSessionId && Array\.isArray\(data\.turns\) && data\.turns\.length > 0;/,
    "可见性必须同时看 isDrawerOpen() / currentSessionId / turns.length",
  );
  assert.match(BUBBLES_CODE, /root\.dataset\.visible = visible \? "true" : "false";/);

  const fake = installFakeDocument();
  try {
    let drawerOpen = false;
    const { bubble, root } = await mountBubbles({ isDrawerOpen: () => drawerOpen });
    assert.equal(bubble.render(snapshot()).visible, true);
    assert.equal(root.getAttribute("data-visible"), "true");

    const before = root.children.length;
    drawerOpen = true;
    assert.equal(bubble.render(snapshot()).visible, false);
    assert.equal(root.getAttribute("data-visible"), "false");
    assert.equal(root.children.length, before, "不可见不许清空 DOM（下次打开直接恢复）");

    // 没有会话 / 没有轮次也是不可见。
    assert.equal(bubble.render(snapshot({ currentSessionId: null })).visible, false);
    assert.equal(bubble.render(snapshot({ turns: [] })).visible, false);
  } finally {
    fake.restore();
  }
});

test("R3：只读快照（不改传入对象）+ 返回 { visible, count } + dataset.count 同步", async () => {
  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    const input = snapshot({
      turns: [
        {
          round: 1,
          question: "q",
          summary: "s",
          streamText: "",
          steps: [
            { stepId: "st-1", index: 0, kind: "command", status: "done", command: "ls", output: "x" },
          ],
        },
      ],
    });
    const frozen = JSON.stringify(input);
    const result = bubble.render(input);
    assert.equal(JSON.stringify(input), frozen, "render 不许改 snapshot（连字段顺序都不许动）");
    assert.deepEqual(result, { visible: true, count: 3 });
    assert.equal(root.dataset.count, "3", "dataset.count 必须与 count 一致");

    bubble.render(snapshot());
    assert.equal(root.dataset.count, "1");
  } finally {
    fake.restore();
  }
});

test("R3：待确认来自 sessionPending，dataset.approvalId 记在审批气泡上", async () => {
  assert.match(BUBBLES_CODE, /const pending = Array\.isArray\(data\.sessionPending\) \? data\.sessionPending : \[\];/);
  assert.match(BUBBLES_CODE, /node\.dataset\.approvalId = String\(approvalId\);/);

  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    bubble.render(
      snapshot({
        sessionPending: [
          { approvalId: "ap-1", round: 1, command: "ls" },
          { approvalId: "ap-2", round: 1, path: "a.txt", kind: "edit" },
        ],
      }),
    );
    const approvals = root.children.filter((node) => node.dataset.kind === "approval");
    assert.equal(approvals.length, 2, "两条待确认就要两条气泡");
    assert.equal(approvals[0].dataset.approvalId, "ap-1");
    assert.equal(approvals[1].dataset.approvalId, "ap-2");
  } finally {
    fake.restore();
  }
});

test("R3：出错气泡显示 error.userText，没有才回落 error.code", async () => {
  assert.match(BUBBLES_CODE, /pickText\(data\.error\.userText\) \|\| pickText\(data\.error\.code\)/);
  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    bubble.render(snapshot({ error: { userText: "内核崩了", code: "INTERNAL" } }));
    const error = root.children.find((node) => node.dataset.kind === "error");
    assert.ok(error, "有 error 就要有出错气泡");
    assert.match(error.textContent, /内核崩了/);
    bubble.render(snapshot({ error: { code: "INTERNAL" } }));
    const again = root.children.find((node) => node.dataset.kind === "error");
    assert.match(again.textContent, /INTERNAL/);
  } finally {
    fake.restore();
  }
});

test("R3：最多 40 条（超了从最早的丢，最后一条永远留下）", async () => {
  assert.match(BUBBLES_CODE, /const MAX_BUBBLES = 40;/);
  assert.match(BUBBLES_CODE, /specs\.slice\(specs\.length - MAX_BUBBLES\)/);

  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    const steps = [];
    for (let i = 0; i < 50; i += 1) {
      steps.push({ stepId: `st-${i}`, index: i, kind: "command", status: "done", command: `c${i}`, output: "" });
    }
    bubble.render(snapshot({ turns: [{ round: 1, question: "", summary: "", streamText: "", steps }] }));
    assert.equal(root.children.length, 40);
    // 最早的丢了、最后一条还在（stepId 顺序 + 内容）。
    assert.match(root.children[0].textContent, /c10/);
    assert.match(root.children[39].textContent, /c49/);
  } finally {
    fake.restore();
  }
});

test("缺陷X：改文件确认卡显示「要你确认改文件」+ 路径 + diff 块（真跑）", async () => {
  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    const diff = {
      hunks: [
        { op: "ctx", text: "第一行" },
        { op: "del", text: "旧" },
        { op: "add", text: "新" },
      ],
      added: 1,
      removed: 1,
      truncated: false,
    };
    bubble.render(
      snapshot({
        sessionPending: [
          { approvalId: "ae1", stepId: "st1", round: 1, kind: "edit", path: "/tmp/a.txt", diff, command: "", why: "改一行" },
        ],
      }),
    );
    const approval = root.children.find((node) => node.dataset.kind === "approval");
    assert.ok(approval, "应当有审批气泡");
    const tag = inBubble(approval, ".bubble-tag");
    assert.equal(tag.textContent, "要你确认改文件");
    const cmd = inBubble(approval, ".bubble-command");
    assert.equal(cmd.textContent, "/tmp/a.txt", "没有命令时头行用文件路径");
    const box = inBubble(approval, ".bubble-diff");
    assert.ok(box, "改文件确认卡必须带 diff 块");
    // fake DOM 的 querySelector 只认 class：diff 行是 span.diff-line.diff-add / .diff-del。
    assert.ok(inBubble(box, ".diff-add"), "要有增行");
    assert.ok(inBubble(box, ".diff-del"), "要有删行");
  } finally {
    fake.restore();
  }
});

/* ================================================================ R4 审批 */

test("R4：执行 / 剩下的都自动执行 / 跳过 三个按钮的 payload 逐字", () => {
  assert.match(
    BUBBLES_CODE,
    /safeApprove\(\{ approvalId, approved: true, scope: "once" \}\)/,
    "执行必须 approved:true + scope:once",
  );
  assert.match(
    BUBBLES_CODE,
    /safeApprove\(\{ approvalId, approved: true, scope: "rest" \}\)/,
    "剩下的都自动执行必须 approved:true + scope:rest",
  );
  assert.match(
    BUBBLES_CODE,
    /safeApprove\(\{ approvalId, approved: false, scope: "once" \}\)/,
    "跳过必须 approved:false + scope:once",
  );
});

test("R4：safeApprove 调注入的 onApprove；返回 false 时明确提示（不许假装成功）", async () => {
  assert.match(BUBBLES_CODE, /function safeApprove\(payload\)\s*\{/);
  assert.match(BUBBLES_CODE, /ok = onApprove\(payload\) === true;/);
  assert.match(BUBBLES_CODE, /if \(!ok\) notice\(APPROVE_FAILED_TEXT, "error"\);/);
  assert.ok(
    BUBBLES_JS.includes("审批没发出去：连接断了。点状态栏「重连」后重试。"),
    "提示文案必须与 app.js 的 approveAgent 同一句",
  );
  assert.equal(/type: "agent\.approve"/.test(BUBBLES_CODE), false, "气泡列不许自己拼 agent.approve 帧");
  assert.equal(/\bwsClient\b/.test(BUBBLES_CODE), false, "气泡列不认识 ws");

  const fake = installFakeDocument();
  try {
    const calls = [];
    let ok = true;
    const notices = [];
    const { bubble, root } = await mountBubbles({
      onApprove: (payload) => {
        calls.push(payload);
        return ok;
      },
      onNotice: (text, tone) => notices.push([text, tone]),
    });
    bubble.render(snapshot({ sessionPending: [{ approvalId: "ap-7", round: 1, command: "ls" }] }));
    const approval = root.children.find((node) => node.dataset.kind === "approval");
    const actions = inBubble(approval, ".bubble-actions");
    actions.children[0].dispatch("click");
    actions.children[1].dispatch("click");
    actions.children[2].dispatch("click");
    assert.deepEqual(calls, [
      { approvalId: "ap-7", approved: true, scope: "once" },
      { approvalId: "ap-7", approved: true, scope: "rest" },
      { approvalId: "ap-7", approved: false, scope: "once" },
    ]);
    assert.deepEqual(notices, [], "成功时不许提示失败");

    ok = false;
    actions.children[0].dispatch("click");
    assert.deepEqual(notices, [["审批没发出去：连接断了。点状态栏「重连」后重试。", "error"]]);
  } finally {
    fake.restore();
  }
});

/* ========================================================= R5 接线与挂载 */

test("R5：index.html 有气泡列挂载点，且位于文件面板之后、ai-handle 之前", () => {
  const host = INDEX_HTML.indexOf('data-role="agent-bubbles-host"');
  assert.ok(host > 0, "缺少 data-role=agent-bubbles-host 挂载点");
  assert.ok(host > INDEX_HTML.indexOf('data-role="file-panel-host"'));
  assert.ok(host < INDEX_HTML.indexOf('data-role="ai-handle"'));
});

test("R5：app.js 用 createAgentBubbles 接线（mount 指向挂载点、onApprove 走 approveAgent）", () => {
  const at = APP_JS.indexOf("createAgentBubbles({");
  assert.ok(at > 0, "app.js 没有构造气泡列");
  const window600 = APP_JS.slice(at, at + 600);
  assert.match(window600, /mount:/, "必须显式传 mount");
  assert.match(window600, /agent-bubbles-host/, "mount 必须指向 index.html 的挂载点");
  assert.match(APP_CODE, /onApprove: \(payload\) => \{[\s\S]{0,120}?approveAgent\(payload\)/);
  assert.equal((APP_JS.match(/type: "agent\.approve"/g) || []).length, 1, "审批帧只许有一处");
});

test("R5：app.js 的刷新点已改名（refreshAgentBubbles），旧名字清零", () => {
  assert.match(APP_CODE, /function refreshAgentBubbles\(\)\s*\{\s*\n\s*if \(!agentBubbles\) return null;/);
  assert.equal(/refreshApprovalPopover/.test(APP_JS), false);
  assert.equal(/approvalPopover/.test(APP_JS), false);
  const calls = (APP_CODE.match(/refreshAgentBubbles\(\);/g) || []).length;
  assert.ok(calls >= 8, `刷新点太少（${calls}），漏了某条路径`);
});

/* ========================================================= R6 旧模块 / 探针 */

test("R6：approval-popover 的源码 / 测试 / 样式全部删除，探针叫 __termDebugBubbles", () => {
  assert.equal(existsSync(path.join(REPO, "app/ui/approval-popover.js")), false, "旧模块还在");
  assert.equal(
    existsSync(path.join(REPO, "test/app/approval-popover.test.mjs")),
    false,
    "旧测试还在",
  );
  assert.equal(/\.approval-popover/.test(COMPONENTS_CSS), false, "CSS 里还有 .approval-popover");
  assert.equal(/\.ap-/.test(CSS_STRIPPED), false, "CSS 里还有 .ap- 规则");
  assert.equal(/__termDebugPopover/.test(APP_JS), false);
  assert.match(APP_CODE, /Object\.defineProperty\(window, "__termDebugBubbles"/);
});

test("R6：__termDebugBubbles.measure 给出气泡重写要看的全部字段", () => {
  const at = APP_CODE.indexOf('Object.defineProperty(window, "__termDebugBubbles"');
  assert.ok(at > 0);
  const probe = APP_CODE.slice(at, at + 1800);
  for (const key of [
    "visible:",
    "width:",
    "mainWidth:",
    "right:",
    "bottom:",
    "mainBottom:",
    "display:",
    "bubbleCount:",
    "headHeights:",
    "bodyVisible:",
    "hasTransition:",
    "scrollTop:",
    "scrollHeight:",
  ]) {
    assert.ok(probe.includes(key), `measure() 缺少 ${key}`);
  }
  assert.match(probe, /bubbleCount: root\.children\.length/);
  assert.match(probe, /transitionDuration/);
});

/* ================================================================ R7 样式 */

test("R7：气泡列段头逐字存在，且选择器都归本段（不再要求它是最后一段）", () => {
  const start = COMPONENTS_CSS.indexOf(SECTION_MARKER);
  assert.ok(start > 0, "「气泡列」段头必须逐字存在");
  // 0.4.0 的旧断言是「本段必须是文件最后一段」；0.5.0 起允许后面再追加新段
  // （这条只是允许项：只要段头还在、球段仍在它前面即可）。
  assert.ok(COMPONENTS_CSS.indexOf(" * 终端悬浮球") < start, "球段仍然在气泡列段之前");
  // 段内选择器只许是 .agent-bubbles / .agent-bubble / .bubble- 开头（+ 三条定位/隐藏规则）。
  const selectors = [...SECTION_CODE.matchAll(/(^|\})\s*([^{}@]+)\{/g)].map((m) => m[2].trim());
  assert.ok(selectors.length >= 20, `选择器数量异常：${selectors.length}`);
  for (const selector of selectors) {
    const ok =
      /^(\.agent-bubbles|\.agent-bubble|\.bubble-)/.test(selector) ||
      /^html\[data-files-open="true"\]/.test(selector) ||
      /^\[data-role="app"\]/.test(selector) ||
      /^\[data-role="main"\]/.test(selector) ||
      /^\[data-role="bubble-approve"\]/.test(selector) ||
      /^\[data-role="bubble-rest"\]/.test(selector) ||
      /^\.agent-bubbles:hover/.test(selector) ||
      /^\[data-role="agent-bubbles"\]/.test(selector);
    assert.ok(ok, `气泡段里出现了不该在这里的选择器：${selector}`);
  }
});

test("R7：静止 25%、hover/focus 45%、无 min-width、整列 pointer-events:auto", () => {
  const rootBlock = blockOf(CSS_STRIPPED, ".agent-bubbles");
  assert.ok(rootBlock.length > 0, "缺少 .agent-bubbles 规则");
  assert.match(rootBlock, /position:\s*absolute/);
  assert.match(rootBlock, /right:\s*16px/);
  assert.match(rootBlock, /z-index:\s*29/);
  assert.match(rootBlock, /width:\s*25%/, "静止宽必须是四分之一终端宽");
  assert.equal(/min-width/.test(rootBlock), false, "不许用 min-width 把气泡列撑超过 25%");
  assert.match(rootBlock, /pointer-events:\s*auto/, "整列必须收鼠标（缝隙里也不能缩回去）");
  assert.match(rootBlock, /gap:\s*4px/);
  assert.match(rootBlock, /max-height:\s*calc\(100% - 110px - var\(--toast-stack-h, 0px\)\)/);
  assert.match(rootBlock, /bottom:\s*calc\(16px \+ 38px \+ 10px \+ var\(--toast-stack-h, 0px\)\)/);

  const hoverBlock = blockOf(CSS_STRIPPED, ".agent-bubbles:hover,\n.agent-bubbles:focus-within");
  assert.ok(hoverBlock.length > 0, "缺少 hover / focus-within 放大规则");
  assert.match(hoverBlock, /width:\s*45%/);
  assert.match(hoverBlock, /max-height:\s*calc\(100% - 110px - var\(--toast-stack-h, 0px\)\)/);
});

test("R7：文件面板让位 / 抽屉与空态隐藏三条规则都在", () => {
  const filesOpen = blockOf(CSS_STRIPPED, 'html[data-files-open="true"] .agent-bubbles');
  assert.ok(filesOpen.length > 0, "缺少文件面板展开时的让位规则");
  assert.match(
    filesOpen,
    /bottom:\s*calc\(var\(--file-panel-h, 224px\) \+ 16px \+ 38px \+ 10px \+ var\(--toast-stack-h, 0px\)\)/,
  );

  for (const selector of [
    '[data-role="app"][data-ai-open="true"] .agent-bubbles',
    '[data-role="main"]:has(> .terminal-empty:not([hidden])) .agent-bubbles',
    '.agent-bubbles[data-visible="false"]',
  ]) {
    const at = CSS_STRIPPED.indexOf(selector);
    assert.ok(at >= 0, `缺少隐藏规则：${selector}`);
    const body = CSS_STRIPPED.slice(CSS_STRIPPED.indexOf("{", at) + 1, CSS_STRIPPED.indexOf("}", at));
    assert.match(body, /display:\s*none/, `${selector} 必须隐藏气泡列`);
  }
});

test("R7：气泡半透明（color-mix + transparent），段里没有颜色字面量", () => {
  const bubbleBlock = blockOf(CSS_STRIPPED, ".agent-bubble");
  assert.ok(bubbleBlock.length > 0, "缺少 .agent-bubble 规则");
  assert.match(bubbleBlock, /background:\s*color-mix\(in srgb,/, "底色必须走 color-mix");
  assert.match(bubbleBlock, /transparent/, "必须是半透明（不许不透明实色）");
  assert.match(bubbleBlock, /font-size:\s*12\.5px/, "正文字号 12.5（ui-ux-pro-max 的下限）");
  assert.match(bubbleBlock, /max-height:\s*56vh/);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(bubbleBlock), false, "不许出现 hex 颜色");

  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(SECTION_CODE), false, "气泡段里不许出现颜色字面量");
  assert.equal(/\brgba?\(/.test(SECTION_CODE), false, "不许出现 rgb()/rgba() 字面量");
  assert.equal(/\bhsla?\(/.test(SECTION_CODE), false, "不许出现 hsl()/hsla() 字面量");
  assert.match(blockOf(CSS_STRIPPED, '.agent-bubble[data-kind="human"]'), /color-mix\(in srgb,/);
});

/* ====================================== 0.5.0-X5：气泡不许把滚轮吃掉 */

// 注：blockOf(CSS_STRIPPED, ".agent-bubble") 用的是 /\.agent-bubble\s*\{/，只会拼进
// 「.agent-bubble」本体与「.agent-bubbles:not(…) .agent-bubble」收起态内边距这两条，
// 不会把 .agent-bubble[data-kind=…] 那几段带进来（已核对：本轮改前改后都是 2 条）。
// 那两条都没有 overscroll-behavior，所以下面的断言看的确实是本体那一条。

test("X5-1：气泡自己不许把滚轮吃掉（overscroll-behavior 不能是 contain）", () => {
  const bubbleBlock = blockOf(CSS_STRIPPED, ".agent-bubble");
  assert.ok(bubbleBlock.length > 0, "缺少 .agent-bubble 规则");
  assert.equal(
    /overscroll-behavior(-y)?\s*:\s*contain/.test(bubbleBlock),
    false,
    "气泡不许写 overscroll-behavior: contain —— 内容没溢出时它会把滚轮吃掉且不冒泡给列（实测合计 0px）",
  );
  assert.match(bubbleBlock, /overscroll-behavior\s*:\s*auto/, "必须显式 auto");
  // 前提不变：气泡仍是自己的滚动容器，长气泡不许顶出整列。
  assert.match(bubbleBlock, /overflow-y:\s*auto/);
  assert.match(bubbleBlock, /max-height:\s*56vh/);
});

test("X5-2：列自己的 contain 必须留着（否则列滚到头会去滚 .main）", () => {
  const rootBlock = blockOf(CSS_STRIPPED, ".agent-bubbles");
  assert.ok(rootBlock.length > 0, "缺少 .agent-bubbles 规则");
  assert.match(rootBlock, /overscroll-behavior\s*:\s*contain/);
});

/* ======================================== 0.5.0-X4：指针 / 键盘的焦点区分 */

/**
 * 给一条气泡摆一份「底伸出列底」的几何（键盘补偿必须把它拉进来）。
 * 列可视区固定 top=100 / bottom=400（clientHeight 300），目标气泡 top=300 / bottom=700。
 */
function layoutTallBubble(root) {
  root.clientHeight = 300;
  root.scrollHeight = 1200;
  root.scrollTop = 0;
  root._rect = { top: 100, bottom: 400, left: 0, right: 200, width: 200, height: 300 };
  const bubbles = root.querySelectorAll(".agent-bubble");
  const tall = bubbles[bubbles.length - 2] || bubbles[bubbles.length - 1];
  tall._rect = { top: 300, bottom: 700, left: 0, right: 200, width: 200, height: 400 };
  // 其余气泡都在视口里（不许它们被当成目标）。
  for (const other of bubbles) {
    if (other !== tall) other._rect = { top: 120, bottom: 140, left: 0, right: 200, width: 200, height: 20 };
  }
  return tall;
}

/** 键盘补偿的期望值：br.bottom(700) − rr.bottom(400) + 4 = 304。 */
const TALL_SCROLL_DELTA = 304;

test("新增11（0.5.0-X4）：指针手势中的 focusin 不许改 scrollTop，键盘的照旧把气泡滚进可见区", async () => {
  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    const steps = [];
    for (let i = 0; i < 8; i += 1) {
      steps.push({ stepId: `st-${i}`, index: i, kind: "command", status: "done", command: `c${i}`, output: "" });
    }
    bubble.render(snapshot({ turns: [{ round: 1, question: "点我", summary: "结论", streamText: "", steps }] }));
    const tall = layoutTallBubble(root);
    assert.ok(tall, "要有一条可以聚焦的气泡");

    // ① 键盘路径（Tab 进来 / 程序 focus）：必须补偿 —— 这是 onFocusIn 的原意图。
    root.scrollTop = 0;
    root.dispatch("focusin", { target: tall });
    assert.equal(root.scrollTop, TALL_SCROLL_DELTA, "键盘焦点进来时必须把气泡滚进可见区（原意图不许删）");

    // ② 指针路径：pointerdown 之后的 focusin 一次都不许写 scrollTop（否则按钮被搬走）。
    root.scrollTop = 0;
    root.dispatch("pointerdown", { target: tall });
    assert.equal(root.scrollTop, 0, "pointerdown 本身不许改滚动");
    root.dispatch("focusin", { target: tall });
    assert.equal(root.scrollTop, 0, "指针手势进行中不许改 scrollTop（真鼠标才点得开按钮）");

    // ③ 手势结束（mouseup 在 focusin 之后）：键盘路径必须恢复（不能把键盘用户一起卡死）。
    root.dispatch("mouseup", { target: tall });
    root.scrollTop = 0;
    root.dispatch("focusin", { target: tall });
    assert.equal(root.scrollTop, TALL_SCROLL_DELTA, "手势结束后的 focusin 必须恢复补偿");

    // ③b pointercancel / touchcancel（触屏被滚动接管）也必须清。
    for (const type of ["pointercancel", "touchcancel"]) {
      root.scrollTop = 0;
      root.dispatch("pointerdown", { target: tall });
      root.dispatch(type, { target: tall });
      root.dispatch("focusin", { target: tall });
      assert.equal(root.scrollTop, TALL_SCROLL_DELTA, `${type} 之后补偿必须恢复`);
    }

    // ③c **触屏顺序**：pointerup / touchend 比 focusin 早（真机实测），
    //     所以这两个事件本身**不许**清掉手势标志 —— 清了就等于没修。
    root.scrollTop = 0;
    root.dispatch("pointerdown", { target: tall });
    root.dispatch("pointerup", { target: tall }); // 触屏：早于 focusin
    root.dispatch("touchend", { target: tall }); // 触屏：早于 focusin
    root.dispatch("focusin", { target: tall }); // ← 触屏的 focusin 在这里才来
    assert.equal(root.scrollTop, 0, "触屏顺序下 focusin 仍属于同一次手势，不许改滚动");
    root.dispatch("mouseup", { target: tall }); // 合成 mouseup：整轮结束
    root.scrollTop = 0;
    root.dispatch("focusin", { target: tall });
    assert.equal(root.scrollTop, TALL_SCROLL_DELTA, "合成 mouseup 之后必须恢复");

    // ④ 已完整可见的气泡：指针、键盘都不动（既有行为）。
    root.scrollTop = 0;
    const small = root.querySelectorAll(".agent-bubble").find((node) => node !== tall);
    root.dispatch("focusin", { target: small });
    assert.equal(root.scrollTop, 0, "完整可见的气泡不许被滚动");
  } finally {
    fake.restore();
  }
});

test("新增12（0.5.0-X4）：手势状态不会卡死（按键 / 列外松开 / pointercancel / destroy 都能复位）", async () => {
  const fake = installFakeDocument();
  const winListeners = {};
  const originalWindow = globalThis.window;
  globalThis.window = {
    innerHeight: 800,
    addEventListener(type, fn) {
      (winListeners[type] = winListeners[type] || []).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners[type] || [];
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    },
    dispatch(type, event = {}) {
      for (const fn of (winListeners[type] || []).slice()) fn({ type, ...event });
    },
  };
  try {
    const { bubble, root } = await mountBubbles();
    const steps = [{ stepId: "s0", index: 0, kind: "command", status: "done", command: "c0", output: "" }];
    bubble.render(snapshot({ turns: [{ round: 1, question: "点我", summary: "结论", streamText: "", steps }] }));
    const tall = layoutTallBubble(root);

    // 列上的指针监听都在；window 上的逃生门也在（鼠标在列外松开也要能清）。
    for (const type of ["pointerdown", "mouseup", "pointercancel", "touchcancel"]) {
      assert.ok(((root._listeners && root._listeners[type]) || []).length >= 1, `root 必须监听 ${type}`);
    }
    for (const type of ["mouseup", "pointercancel", "touchcancel"]) {
      assert.ok((winListeners[type] || []).length >= 1, `window 必须监听 ${type}`);
    }
    // 反向：pointerup / touchend **不许**作为清除点（触屏上它们早于 focusin）。
    for (const type of ["pointerup", "touchend"]) {
      assert.equal(((root._listeners && root._listeners[type]) || []).length, 0, `root 不许在 ${type} 上清手势（触屏时序）`);
      assert.equal((winListeners[type] || []).length, 0, `window 不许在 ${type} 上清手势（触屏时序）`);
    }

    // ① 指针按住 → 不动；键盘一按就复位（鼠标在窗口外松开时收不到 pointerup）。
    root.scrollTop = 0;
    root.dispatch("pointerdown", { target: tall });
    root.dispatch("focusin", { target: tall });
    assert.equal(root.scrollTop, 0, "按钮按住时不许改滚动");
    globalThis.window.dispatch("keydown", { key: "Tab", code: "Tab" });
    root.dispatch("focusin", { target: tall });
    assert.equal(root.scrollTop, TALL_SCROLL_DELTA, "只要键盘在动，补偿就必须恢复（不许卡死）");

    // ② 列外松开：window 上的 mouseup 也要能清（焦点元素在列里、鼠标在列外抬起）。
    root.scrollTop = 0;
    root.dispatch("pointerdown", { target: tall });
    globalThis.window.dispatch("mouseup", { target: null });
    root.dispatch("focusin", { target: tall });
    assert.equal(root.scrollTop, TALL_SCROLL_DELTA, "列外松开后补偿必须恢复");

    // ③ pointercancel（触屏被滚动接管）同样能清。
    root.scrollTop = 0;
    root.dispatch("pointerdown", { target: tall });
    root.dispatch("pointercancel", { target: tall });
    root.dispatch("focusin", { target: tall });
    assert.equal(root.scrollTop, TALL_SCROLL_DELTA, "pointercancel 后补偿必须恢复");

    // ④ destroy 把新加的 root 监听与 window 监听全部摘干净（与 add 成对）。
    bubble.destroy();
    for (const type of ["pointerdown", "mouseup", "pointercancel", "touchcancel"]) {
      assert.equal(((root._listeners && root._listeners[type]) || []).length, 0, `destroy 必须摘掉 root 的 ${type}`);
    }
    for (const type of ["mouseup", "pointercancel", "touchcancel", "keydown", "resize"]) {
      assert.equal((winListeners[type] || []).length, 0, `destroy 必须摘掉 window 的 ${type}`);
    }
  } finally {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
    fake.restore();
  }
});

/* ================================================= 0.5.0 新增：收起 / 展开 */

test("新增1（0.5.0-X6 改写）：收起态把正文与按钮藏起来（display:none），并收紧气泡内边距", () => {
  // X6：收起/展开从「列级 hover」下放到「单条级」—— 原断言取的是
  // `.agent-bubbles:not(:hover):not(:focus-within) X`，那套选择器已按设计删除。
  const hidden = ".agent-bubble .bubble-body";
  assert.match(blockOf(CSS_STRIPPED, hidden), /display:\s*none/, "收起态必须藏正文");
  assert.match(
    blockOf(CSS_STRIPPED, ".agent-bubble .bubble-actions"),
    /display:\s*none/,
    "收起态必须藏按钮",
  );
  assert.match(
    blockOf(CSS_STRIPPED, ".agent-bubble"),
    /padding:\s*3px 8px/,
    "收起态要收紧内边距（高度约 18–22px）",
  );
  assert.ok(
    !/\.agent-bubbles:not\(:hover\)/.test(SECTION_CODE),
    "列级收起态必须已经下放到单条级",
  );
  // 三个展开开关都必须在位（指针指向 / 键盘焦点 / 钉住）。
  assert.match(SECTION_CODE, /\.agent-bubble\[data-open="true"\] \.bubble-body/);
  assert.match(SECTION_CODE, /\.agent-bubble:focus-within \.bubble-body/);
  assert.match(SECTION_CODE, /\.agent-bubble\[data-pinned="true"\] \.bubble-body/);
});

test("新增1b（0.5.0-X3A）：窄窗收起态把放大按钮藏起来（「要你确认改文件」才不折行）", () => {
  assert.match(
    SECTION_CODE,
    /\[data-role="agent-bubbles"\]:not\(:hover\):not\(:focus-within\):not\(\[data-pinned="true"\]\)\s*\.card-zoom-btn\s*\{\s*display:\s*none/,
    "窄窗收起态必须有「藏放大按钮」这条规则",
  );
  // 必须**落在某个** 480px 媒体块的 `{}` 里面（宽窗行为不许变）。
  //
  // 0.5.0-X4（N2）：原来的写法是两次 indexOf 比大小，挡不住「把规则挪到最后一个
  // 480 块的 `}` 之后」—— 那仍然 atRule > at480。现在按大括号配平算出每个
  // `@media (max-width: 480px)` 块的 (open, close) 区间，再看目标规则块自身
  // 的 (ruleOpen, ruleClose) 是否被某个区间包住。
  const mediaBlocks = mediaBlockRanges(SECTION_CODE, "@media (max-width: 480px)");
  assert.ok(mediaBlocks.length >= 1, "气泡段里必须有 480px 断点");
  const rule = ruleBlockRange(
    SECTION_CODE,
    /\[data-role="agent-bubbles"\]:not\(:hover\):not\(:focus-within\):not\(\[data-pinned="true"\]\)\s*\.card-zoom-btn\s*\{/,
  );
  assert.ok(rule, "必须能解析出「藏放大按钮」这条规则块的 {} 区间");
  const inside = mediaBlocks.some((m) => rule.open > m.open && rule.close < m.close);
  assert.ok(
    inside,
    `这条规则必须写在 480px 断点里，不许影响宽窗（rule ${rule.open}..${rule.close}；` +
      `media 块 ${mediaBlocks.map((m) => `${m.open}..${m.close}`).join(", ")}）`,
  );
  // 命中盒尺寸不变（既有断言继续成立，这里只防误删）。
  assert.match(blockOf(CSS_STRIPPED, ".card-zoom-btn"), /width:\s*24px/);
  assert.match(blockOf(CSS_STRIPPED, ".card-zoom-btn"), /height:\s*24px/);
});

test("新增2：容器 pointer-events:auto，段内没有 pointer-events:none", () => {
  const rootBlock = blockOf(CSS_STRIPPED, ".agent-bubbles");
  assert.match(rootBlock, /pointer-events:\s*auto/);
  assert.equal(
    /pointer-events:\s*none/.test(SECTION_CODE),
    false,
    "气泡段里不许再有 pointer-events:none（缝隙会缩回去）",
  );
});

test("新增3：气泡段 0 处 transition / animation / @keyframes", () => {
  assert.equal(/\btransition\s*:/.test(SECTION_CODE), false, "气泡段不许有 transition");
  assert.equal(/\banimation\s*:/.test(SECTION_CODE), false, "气泡段不许有 animation");
  assert.equal(/@keyframes/.test(SECTION_CODE), false, "气泡段不许有 @keyframes");
});

test("新增3b（0.5.0-X6 改写）：展开态把正文显式打开（display:block，含 :focus-within / 钉住）", () => {
  assert.match(
    blockOf(
      CSS_STRIPPED,
      '.agent-bubble[data-open="true"] .bubble-body,\n.agent-bubble:focus-within .bubble-body,\n.agent-bubble[data-pinned="true"] .bubble-body',
    ),
    /display:\s*block/,
    "展开态必须显式 display:block",
  );
  assert.match(blockOf(CSS_STRIPPED, ".bubble-command"), /font-family:\s*var\(--term-mono\)/);
  assert.match(blockOf(CSS_STRIPPED, ".bubble-actions"), /gap:\s*8px/);
  const btn = blockOf(CSS_STRIPPED, ".bubble-btn");
  assert.match(btn, /min-height:\s*32px/, "点击目标至少 32px 高");
  assert.match(btn, /font-size:\s*12px/);
  assert.match(
    blockOf(CSS_STRIPPED, '[data-role="bubble-approve"]'),
    /color:\s*var\(--term-ok\)/,
    "执行按钮用 --term-ok",
  );
  // 审阅角标四态各有一色（data-review 取 toReviewView().risk 的 safe/caution/danger/none）。
  for (const state of ["safe", "caution", "danger", "none"]) {
    assert.match(
      blockOf(CSS_STRIPPED, `.bubble-review[data-review="${state}"]`),
      /color:\s*var\(--term-/,
      `审阅角标缺少 ${state} 这一态`,
    );
  }
  assert.match(blockOf(CSS_STRIPPED, ".bubble-md p"), /margin:/);
  assert.match(blockOf(CSS_STRIPPED, ".bubble-md code"), /font-family:\s*var\(--term-mono\)/);
  assert.match(blockOf(CSS_STRIPPED, ".bubble-diff"), /font-family:\s*var\(--term-mono\)/);
});

/* ================================= 0.5.0-X6：单条展开（指针路径）状态机 */

test("X6-指针路径：只展开指针指向的那一条，同一时刻只允许一条 data-open", async () => {
  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    bubble.render(
      snapshot({
        turns: [
          {
            round: 1,
            question: "查一下仓库状态",
            summary: "",
            streamText: "",
            steps: [
              { stepId: "st-1", index: 0, kind: "command", status: "done", command: "ls", output: "" },
              { stepId: "st-2", index: 1, kind: "command", status: "done", command: "git status", output: "" },
            ],
          },
        ],
      }),
    );
    const nodes = root.querySelectorAll(".agent-bubble");
    assert.ok(nodes.length >= 3, "至少三条气泡才能验「只展开一条」");
    const second = nodes[1];
    const third = nodes[2];

    // ① 展开第 2 条：data-open / aria-expanded / 钩子三者一致。
    assert.equal(typeof bubble.open, "object", "必须暴露 X6 测试钩子");
    bubble.open.set(second);
    assert.equal(second.dataset.open, "true");
    assert.equal(second.getAttribute("aria-expanded"), "true");
    assert.equal(bubble.open.node, second);

    // ② 再展开第 3 条：第 2 条必须被收回，列里只允许一条带 data-open。
    bubble.open.set(third);
    assert.equal(second.dataset.open, undefined, "旧的那条必须被收回（属性整个删掉）");
    assert.equal(second.getAttribute("data-open"), null);
    assert.equal(second.getAttribute("aria-expanded"), "false");
    assert.equal(third.dataset.open, "true");
    assert.equal(third.getAttribute("aria-expanded"), "true");
    assert.equal(bubble.open.node, third);
    const openCount = nodes.filter((node) => node.dataset.open === "true").length;
    assert.equal(openCount, 1, "同一时刻只允许一条带 data-open");

    // ③ clear()：回到全部收起的标签态。
    bubble.open.clear();
    assert.equal(bubble.open.node, null);
    for (const node of nodes) assert.equal(node.dataset.open, undefined);
  } finally {
    fake.restore();
  }
});

test("X6-指针路径：展开后把这一条滚进列的可视区（不用 scrollIntoView）", async () => {
  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    bubble.render(
      snapshot({
        turns: [
          {
            round: 1,
            question: "查一下仓库状态",
            summary: "",
            streamText: "",
            steps: [
              { stepId: "st-1", index: 0, kind: "command", status: "done", command: "ls", output: "" },
              { stepId: "st-2", index: 1, kind: "command", status: "done", command: "git status", output: "" },
            ],
          },
        ],
      }),
    );
    const node = root.querySelectorAll(".agent-bubble")[2];
    // 列：视口 0..800；这一条展开后跑到 300..900 —— 下半截在列外。
    root._rect = { top: 0, bottom: 800, left: 0, right: 200, width: 200, height: 800 };
    node._rect = { top: 300, bottom: 900, left: 0, right: 200, width: 200, height: 600 };
    bubble.open.set(node);
    // 等一个 raf（fake DOM 里退化成 setTimeout，留 20ms 足够）。
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(root.scrollTop >= 100, `应当滚到 108（900-800+8），实际 ${root.scrollTop}`);
    // 绝不用 scrollIntoView（会把 .main 一起横滚，问题 7 的老坑）。
    assert.equal(/scrollIntoView/.test(BUBBLES_CODE), false, "不许用 scrollIntoView");
  } finally {
    fake.restore();
  }
});

test("X6-指针路径：钉住的气泡被收回后 aria-expanded 仍为 true（钉住就是常展开）", async () => {
  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    bubble.render(snapshot());
    const node = root.children[0];

    bubble.setPinned(node, true);
    bubble.open.set(node);
    assert.equal(node.dataset.open, "true");
    assert.equal(node.getAttribute("aria-expanded"), "true");

    bubble.open.clear();
    assert.equal(bubble.open.node, null);
    assert.equal(node.dataset.open, undefined, "data-open 照样要清");
    assert.equal(
      node.getAttribute("aria-expanded"),
      "true",
      "钉住的节点视觉上仍展开，说成 false 就是骗读屏用户",
    );

    // 取消钉住之后，真正的收起态才允许报 false。
    bubble.setPinned(node, false);
    bubble.open.set(node);
    bubble.open.clear();
    assert.equal(node.getAttribute("aria-expanded"), "false");
  } finally {
    fake.restore();
  }
});

/* ================================================ 0.5.0 新增：增量渲染 */

test("新增4：增量渲染 —— 两次 render 节点引用不变，且 render() 里不再整段清空", async () => {
  assert.equal(
    /root\.textContent\s*=\s*""/.test(BUBBLES_CODE),
    false,
    'render() 里不许再出现 root.textContent = ""',
  );
  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    const first = snapshot({
      turns: [
        {
          round: 1,
          question: "第一问",
          summary: "",
          streamText: "",
          steps: [
            { stepId: "st-1", index: 0, kind: "command", status: "running", command: "npm test", output: "" },
            { stepId: "st-2", index: 1, kind: "command", status: "done", command: "ls", output: "" },
          ],
        },
      ],
    });
    bubble.render(first);
    assert.equal(root.children.length, 3, "human + 两个 step");
    const [human, stepOne, stepTwo] = root.children;

    // 只改一条正文（第一条 step 的输出），别的都不动。
    const second = snapshot({
      turns: [
        {
          round: 1,
          question: "第一问",
          summary: "",
          streamText: "",
          steps: [
            {
              stepId: "st-1",
              index: 0,
              kind: "command",
              status: "done",
              command: "npm test",
              output: "全部通过",
            },
            { stepId: "st-2", index: 1, kind: "command", status: "done", command: "ls", output: "" },
          ],
        },
      ],
    });
    bubble.render(second);
    assert.equal(root.children.length, 3);
    assert.equal(root.children[0], human, "human 气泡的节点引用必须不变（没重建）");
    assert.equal(root.children[1], stepOne, "改正文的那条也必须原地更新，不许 replaceChild");
    assert.equal(root.children[2], stepTwo, "没变的更不许换节点");
    // 内容确实更新了，状态符号也跟上了。
    assert.match(stepOne.textContent, /全部通过/);
    assert.equal(stepOne.getAttribute("data-status"), "done");
  } finally {
    fake.restore();
  }
});

test("新增5：滚动位置在 render 之间保持不变（不贴底就不动 scrollTop）", async () => {
  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    const steps = [];
    for (let i = 0; i < 12; i += 1) {
      steps.push({ stepId: `st-${i}`, index: i, kind: "command", status: "done", command: `c${i}`, output: "" });
    }
    bubble.render(snapshot({ turns: [{ round: 1, question: "滚起来", summary: "", streamText: "", steps }] }));
    // 真浏览器里这些由布局给；桩里手动给一份「已经撑开、用户往上翻了」的形状。
    root.clientHeight = 200;
    root.scrollHeight = 900;
    root.scrollTop = 120;

    bubble.render(snapshot({ turns: [{ round: 1, question: "滚起来", summary: "结论", streamText: "", steps }] }));
    assert.equal(root.scrollTop, 120, "render 不许把用户往上翻的位置弹回去");
  } finally {
    fake.restore();
  }
});

test("新增6：渲染全部轮次（两轮 → 两条 human，key 覆盖两轮）", async () => {
  assert.equal(
    /const turn = turns\[turns\.length - 1\] \|\| \{\};/.test(BUBBLES_CODE),
    false,
    "不许再只取最后一轮",
  );
  assert.match(BUBBLES_CODE, /turns\.forEach\(/, "要遍历全部轮次");

  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    bubble.render(
      snapshot({
        turns: [
          { round: 1, question: "第一轮问题", summary: "第一轮结论", streamText: "", steps: [] },
          { round: 2, question: "第二轮问题", summary: "第二轮结论", streamText: "", steps: [] },
        ],
      }),
    );
    const humans = root.children.filter((node) => node.dataset.kind === "human");
    assert.equal(humans.length, 2, "两轮就要两条 human");
    assert.match(humans[0].textContent, /第一轮问题/);
    assert.match(humans[1].textContent, /第二轮问题/);
    assert.ok(root.children.length >= 4, "两轮的结论也要各一条");
  } finally {
    fake.restore();
  }
});

test("新增7：类型标签逐字（你 / AI · 命令 / AI · 改文件 / AI · 说明 / AI · 回复 / 要你确认 / 要你确认改文件 / 出错）", async () => {
  for (const tag of [
    "AI · 命令",
    "AI · 改文件",
    "AI · 说明",
    "AI · 回复",
    "要你确认",
    "要你确认改文件",
    "出错",
  ]) {
    assert.ok(BUBBLES_JS.includes(`"${tag}"`), `常量里缺少标签 ${tag}`);
  }

  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    bubble.render(
      snapshot({
        turns: [
          {
            round: 1,
            question: "问题",
            summary: "结论",
            streamText: "",
            steps: [
              { stepId: "s1", index: 0, kind: "command", status: "done", command: "ls", output: "" },
              { stepId: "s2", index: 1, kind: "edit", status: "done", editPath: "a.js", output: "" },
              { stepId: "s3", index: 2, kind: "note", status: "done", output: "" },
            ],
          },
        ],
        error: { userText: "崩了" },
        sessionPending: [
          { approvalId: "ap-1", round: 1, command: "rm x" },
          { approvalId: "ap-2", round: 1, kind: "edit", path: "b.js" },
        ],
      }),
    );
    const tagOf = (kind, index = 0) =>
      root.children
        .filter((node) => node.dataset.kind === kind)
        [index].querySelector(".bubble-tag").textContent;
    assert.equal(tagOf("human"), "你");
    assert.equal(tagOf("step", 0), "AI · 命令");
    assert.equal(tagOf("step", 1), "AI · 改文件");
    assert.equal(tagOf("step", 2), "AI · 说明");
    assert.equal(tagOf("summary"), "AI · 回复");
    assert.equal(tagOf("error"), "出错");
    assert.equal(tagOf("approval", 0), "要你确认");
    assert.equal(tagOf("approval", 1), "要你确认改文件");
    // 收起态只露这三个 span：head 里必须同时有 who / glyph / tag。
    const head = root.children[0].querySelector(".bubble-head");
    assert.ok(head, "每条气泡都要有 .bubble-head");
    assert.equal(head.children.length, 3, "head = who + glyph + tag");
  } finally {
    fake.restore();
  }
});

test("新增8：正文走 Markdown（.bubble-md 里是 <strong>）；渲染不可用时降级 textContent", async () => {
  assert.ok(BUBBLES_CODE.includes('import { renderMarkdown } from "../vendor/markdown/markdown.js";'));
  assert.ok(BUBBLES_CODE.includes("markdownCache"), "要有 64 条缓存（照抄 ai-drawer 的写法）");
  assert.match(BUBBLES_CODE, /const MARKDOWN_CACHE_MAX = 64;/);

  const fake = installFakeDocument();
  const originalMarked = globalThis.marked;
  const originalPurify = globalThis.DOMPurify;
  try {
    const { bubble, root } = await mountBubbles();

    // ① 库缺失（node --test 默认如此）：renderMarkdown 返回 null → 纯文本，且不抛。
    delete globalThis.marked;
    delete globalThis.DOMPurify;
    bubble.render(snapshot({ turns: [{ round: 1, question: "q", summary: "**粗体** 文本", streamText: "", steps: [] }] }));
    const plain = root.children.find((node) => node.dataset.kind === "summary");
    const plainMd = plain.querySelector(".bubble-md");
    assert.ok(plainMd, "summary 正文节点要有 .bubble-md");
    assert.equal(plainMd.getAttribute("data-role"), "bubble-md");
    assert.match(plainMd.textContent, /\*\*粗体\*\*/, "降级后原文一字不少");
    assert.equal(plainMd.innerHTML, "", "降级时不许把 null 塞 innerHTML");

    // ② 装上真 marked + 直通清洗器：渲染出 <strong>（换一段新文本，绕开 html|null 缓存）。
    const markedUrl = pathToFileURL(path.join(REPO, "app", "vendor", "markdown", "marked.umd.js")).href;
    await import(markedUrl);
    globalThis.DOMPurify = { sanitize: (html) => html };
    bubble.render(snapshot({ turns: [{ round: 1, question: "q", summary: "**粗体** 渲染版", streamText: "", steps: [] }] }));
    const rich = root.children.find((node) => node.dataset.kind === "summary");
    const richMd = rich.querySelector(".bubble-md");
    assert.match(richMd.innerHTML, /<strong>粗体<\/strong>/, "Markdown 必须真的渲染出来");
  } finally {
    if (originalMarked === undefined) delete globalThis.marked;
    else globalThis.marked = originalMarked;
    if (originalPurify === undefined) delete globalThis.DOMPurify;
    else globalThis.DOMPurify = originalPurify;
    fake.restore();
  }
});

test("新增9：审批气泡带 diff 卡（approval.diff 是对象时 .bubble-diff 存在）", async () => {
  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    bubble.render(
      snapshot({
        sessionPending: [
          {
            approvalId: "ap-d",
            round: 1,
            kind: "edit",
            path: "app/a.js",
            why: "要改文件",
            diff: { added: 1, removed: 0, hunks: [{ op: "add", text: "const a = 1;" }] },
          },
        ],
      }),
    );
    const approval = root.children.find((node) => node.dataset.kind === "approval");
    const diff = approval.querySelector(".bubble-diff");
    assert.ok(diff, "有 diff 就要有 .bubble-diff 卡");
    assert.match(diff.textContent, /\+1/, "diff 卡的计数要照实显示");
    assert.match(diff.textContent, /const a = 1;/, "diff 行要真的画出来");
    // 已执行步骤的 diff 也走同一条路。
    bubble.render(
      snapshot({
        turns: [
          {
            round: 1,
            question: "",
            summary: "",
            streamText: "",
            steps: [
              {
                stepId: "s1",
                index: 0,
                kind: "edit",
                status: "done",
                editPath: "b.js",
                diff: { hunks: [{ op: "del", text: "old();" }] },
              },
            ],
          },
        ],
      }),
    );
    const step = root.children.find((node) => node.dataset.kind === "step");
    assert.ok(step.querySelector(".bubble-diff"), "step.diff 也要画成同一张卡");
    // 没有 diff 就别画空卡。
    bubble.render(snapshot({ turns: [{ round: 1, question: "q", summary: "", streamText: "", steps: [] }] }));
    const human = root.children.find((node) => node.dataset.kind === "human");
    assert.equal(human.querySelector(".bubble-diff"), null);
  } finally {
    fake.restore();
  }
});

test("新增10：同一份输入两次 render，行数与顺序都不变（key 稳定）", async () => {
  const fake = installFakeDocument();
  try {
    const { bubble, root } = await mountBubbles();
    const input = snapshot({
      turns: [
        {
          round: 1,
          question: "第一问",
          summary: "第一结论",
          streamText: "",
          steps: [
            { stepId: "s1", index: 0, kind: "command", status: "done", command: "ls", output: "a" },
            { stepId: "s2", index: 1, kind: "edit", status: "done", editPath: "a.js", output: "" },
          ],
        },
        { round: 2, question: "第二问", summary: "第二结论", streamText: "", steps: [] },
      ],
      sessionPending: [{ approvalId: "ap-1", round: 2, command: "rm x", why: "清理" }],
    });
    bubble.render(input);
    const before = root.children.slice();
    const countBefore = root.children.length;
    bubble.render(input);
    assert.equal(root.children.length, countBefore, "第二次 render 不许增删节点");
    assert.deepEqual(root.children, before, "节点引用与顺序都不许变");
    // 顺序：第 1 轮（human / 2 step / summary）→ 第 2 轮（human / summary / approval）。
    assert.deepEqual(
      root.children.map((node) => node.dataset.kind),
      ["human", "step", "step", "summary", "human", "summary", "approval"],
    );
  } finally {
    fake.restore();
  }
});

test("新增2：气泡在列里按自然高度排（flex: 0 0 auto），否则 40 条会被压成细条、收起态滚不动", () => {
  const bubbleBlock = blockOf(CSS_STRIPPED, ".agent-bubble");
  assert.ok(bubbleBlock.length > 0, "缺少 .agent-bubble 规则");
  assert.match(bubbleBlock, /flex:\s*0\s+0\s+auto/, "气泡必须 flex: 0 0 auto，否则会被列压扁");
  assert.equal(/\bflex-shrink:\s*[1-9]/.test(bubbleBlock), false, "不许显式允许收缩");
  assert.equal(
    /^\s*(height|min-height)\s*:/m.test(bubbleBlock),
    false,
    "自然高度，不写死",
  );
  assert.match(
    blockOf(CSS_STRIPPED, ".agent-bubbles"),
    /flex-direction:\s*column/,
    "容器一旦不再是 flex 列，这条规则的前提就变了",
  );
});

/* ================================== 0.5.0 R2：D5 窄窗 / D4 钉住 / D6 放大入口的 CSS */

test("R2-D5：.bubble-actions 换行、.bubble-btn 不换行不伸缩（窄窗不许把按钮压成竖条）", () => {
  const actions = blockOf(CSS_STRIPPED, ".bubble-actions");
  assert.match(actions, /flex-wrap:\s*wrap/, "放不下就换行，不许压扁按钮");
  const btn = blockOf(CSS_STRIPPED, ".bubble-btn");
  assert.match(btn, /white-space:\s*nowrap/, "按钮里的字不许被拆成一行一个");
  assert.match(btn, /flex:\s*0\s+0\s+auto/, "按钮不许被 flex 压缩");
  // 380px 视口下 42×163（每字一行）的根因就是这两条缺席。
  assert.equal(/white-space:\s*pre-wrap/.test(btn), false);
});

test("R2-D5：@media (max-width: 480px) 把按钮排成一列铺满（含 0 内边距的理由）", () => {
  const at = SECTION_CODE.indexOf("@media (max-width: 480px)");
  assert.ok(at >= 0, "气泡段里必须有窄窗断点");
  const rest = SECTION_CODE.slice(at);
  const open = rest.indexOf("{");
  const close = rest.indexOf("\n}", open);
  const body = rest.slice(open + 1, close > open ? close : open + 400);
  assert.match(body, /\.bubble-actions\s*\{[^}]*flex-direction:\s*column/, "窄窗改成一列");
  assert.match(body, /\.bubble-actions\s*\{[^}]*align-items:\s*stretch/, "每个按钮铺满整行");
  assert.match(body, /\.bubble-btn\s*\{[^}]*padding:\s*6px 0/, "窄窗必须把左右内边距收到 0（否则仍溢出）");
  assert.match(body, /\.bubble-btn\s*\{[^}]*max-width:\s*100%/, "极端窄列时按钮自己收敛");
});

test("R2-D4：钉住 / 焦点环两条都在气泡段里，且段内 0 处 transition / animation", () => {
  assert.match(
    blockOf(CSS_STRIPPED, '.agent-bubbles .agent-bubble[data-pinned="true"] .bubble-body'),
    /display:\s*block/,
  );
  assert.match(
    blockOf(CSS_STRIPPED, '.agent-bubbles .agent-bubble[data-pinned="true"] .bubble-actions'),
    /display:\s*flex/,
  );
  assert.match(blockOf(CSS_STRIPPED, ".agent-bubble:focus-visible"), /outline:\s*2px solid var\(--term-focus\)/);
  // 既有硬断言继续成立（AC6）。
  assert.equal(/\btransition\s*:/.test(SECTION_CODE), false, "气泡段仍不许有 transition");
  assert.equal(/\banimation\s*:/.test(SECTION_CODE), false, "气泡段仍不许有 animation");
  assert.equal(/@keyframes/.test(SECTION_CODE), false, "气泡段仍不许有 @keyframes");
  // 也不许偷偷用 min-width 撑列（R7 的既有断言）。
  assert.equal(/min-width/.test(blockOf(CSS_STRIPPED, ".agent-bubbles")), false, ".agent-bubbles 仍不许有 min-width");
});

test("R2-D5/D4：气泡段里的选择器仍然只归本段（新加的钉住 / 窄窗 / 触屏三条也不例外）", () => {
  // 与 R7 同一套判定，但只看「新加的那几条」—— 段内选择器白名单没被打破。
  const selectors = [...SECTION_CODE.matchAll(/(^|\})\s*([^{}@]+)\{/g)].map((m) => m[2].trim());
  assert.ok(selectors.length >= 20);
  for (const selector of selectors) {
    const ok =
      /^(\.agent-bubbles|\.agent-bubble|\.bubble-)/.test(selector) ||
      /^html\[data-files-open="true"\]/.test(selector) ||
      /^\[data-role="app"\]/.test(selector) ||
      /^\[data-role="main"\]/.test(selector) ||
      /^\[data-role="bubble-approve"\]/.test(selector) ||
      /^\[data-role="bubble-rest"\]/.test(selector) ||
      /^\.agent-bubbles:hover/.test(selector) ||
      /^\[data-role="agent-bubbles"\]/.test(selector);
    assert.ok(ok, `气泡段里出现了不该在这里的选择器：${selector}`);
  }
});

test("R2-D6：气泡里的放大按钮走共享模块（createCardZoom + zoomMount），不自己建层", () => {
  assert.ok(BUBBLES_CODE.includes('import createCardZoom from "./card-zoom.js";'), "必须 import 共享放大模块");
  assert.match(BUBBLES_CODE, /zoomMount = null/, "构造参数要有 zoomMount");
  assert.match(
    BUBBLES_CODE,
    /const zoomHost = zoomMount \|\| findZoomHost\(\);/,
    "挂载点：注入优先，其次自己找 index.html 的宿主",
  );
  assert.match(BUBBLES_CODE, /const cardZoom = zoomHost \? createCardZoom\(\{ mount: zoomHost \}\) : null;/);
  assert.ok(
    BUBBLES_CODE.includes('[data-role="agent-card-zoom-host"]'),
    "必须认 index.html 的宿主（app.js 不在本卡可改范围内）",
  );
  // 气泡绝不自己造 .card-zoom 层（那样又会回到「挂在列里被裁掉」的老路）。
  assert.equal(/className: "card-zoom"/.test(BUBBLES_CODE), false, "翻层由共享模块建");
  assert.ok(BUBBLES_CODE.includes('"aria-label": ZOOM_BUTTON_LABEL'), "按钮 aria-label 走常量");
  assert.ok(BUBBLES_JS.includes('const ZOOM_BUTTON_LABEL = "放大查看这张卡片";'), "文案逐字");
  // 命中盒 24×24 由 .card-zoom-btn 给（ui-scale.test.mjs 已锁）。
  assert.match(blockOf(CSS_STRIPPED, ".card-zoom-btn"), /width:\s*24px/);
  assert.match(blockOf(CSS_STRIPPED, ".card-zoom-btn"), /height:\s*24px/);
});

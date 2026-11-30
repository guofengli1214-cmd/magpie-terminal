// 0.4.0 需求 9 的前半句：卡片能放大看全文。
//
// 三条静态契约（放大层的两个 data-role 探针、两处调用点、CSS）+ 一条**真跑**的行为
// 测试：`buildDiffBlock` 对 `{}` / `null` / 缺 `hunks` / 老服务端完全不发 diff 这几种
// 输入都必须「返回一个节点、不抛」——卡片必须照常显示。
//
// 为什么 buildDiffBlock 用真实调用而不是源码断言：它是纯 DOM 构造 + 只读字段，
// 仓里没有 jsdom（见 download-dir-ui.test.mjs 的说明），但**不需要** jsdom ——
// 下面这个 fake document 只实现 `createElement` / `createTextNode` 与用到的那几个
// 方法，就足以把真实的 buildDiffBlock 与 buildZoomButton 跑起来。
//
// buildDiffBlock 的可用性来自 ai-drawer.js 里的一行 `export { buildDiffBlock }`
// （只为测试导出：模块级函数，不依赖 createAiDrawer 的闭包）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");

async function read(rel) {
  const text = await readFile(path.join(REPO, rel), "utf8");
  return text.replace(/\r\n/g, "\n");
}

const DRAWER_JS = await read("app/ui/ai-drawer.js");
const ZOOM_JS = await read("app/ui/card-zoom.js");
const COMPONENTS_CSS = await read("app/styles/components.css");

/** 去掉注释行，只在真代码里断言（不匹配说明文字）。 */
const code = (source) =>
  source
    .split(/\r?\n/)
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");

const DRAWER_CODE = code(DRAWER_JS);
const ZOOM_CODE = code(ZOOM_JS);
const CSS_STRIPPED = COMPONENTS_CSS.replace(/\/\*[\s\S]*?\*\//g, "");

/* ---------------------------------------------------------------- 最简 DOM 桩 */

/**
 * 一个「够用」的 fake DOM：createElement / createTextNode + 节点上用到的方法。
 *
 * 刻意不实现任何渲染：这里只关心「返回了节点、没抛、内容对不对」。
 * `textContent` 是普通字段（fake 节点上 setter 语义与真实 DOM 的差别不影响断言）。
 */
function fakeNode(tag) {
  const node = {
    tagName: String(tag || "").toUpperCase(),
    children: [],
    attributes: {},
    className: "",
    dataset: {},
    textContent: "",
    hidden: false,
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    getAttribute(name) {
      return name in this.attributes ? this.attributes[name] : null;
    },
    removeAttribute(name) {
      delete this.attributes[name];
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    append(...items) {
      for (const item of items) this.children.push(item);
    },
    addEventListener() {},
    set textContentValue(value) {
      this.textContent = value;
    },
  };
  return node;
}

function installFakeDocument() {
  const original = globalThis.document;
  const created = [];
  globalThis.document = {
    createElement(tag) {
      const node = fakeNode(tag);
      created.push(node);
      return node;
    },
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text) };
    },
  };
  return {
    created,
    restore() {
      if (original === undefined) delete globalThis.document;
      else globalThis.document = original;
    },
  };
}

/** 把一棵 fake 节点的文本全跑出来（断言 diff 行内容用）。 */
function flattenText(node) {
  if (!node) return "";
  if (node.nodeType === 3) return node.textContent;
  let text = typeof node.textContent === "string" ? node.textContent : "";
  for (const child of node.children || []) text += flattenText(child);
  return text;
}

/* ---------------------------------------------------------------- 1. 放大层探针 */

test("需求9：放大层与正文容器两个 data-role 探针（0.5.0 D6：已搬进 ui/card-zoom.js）", () => {
  // 0.5.0 D6：放大层的 DOM 从 ai-drawer.js 搬到了共享模块 app/ui/card-zoom.js
  // （气泡列也要用同一条能力）。探针字符串随之搬家 —— 原断言查的是 DRAWER_CODE 里
  // 有没有这两个 data-role，现在查模块；抽屉这一侧改查「有没有把 host 交给它」。
  assert.ok(
    ZOOM_CODE.includes('"data-role": "agent-card-zoom"'),
    '缺少 data-role="agent-card-zoom" 的放大层',
  );
  assert.ok(
    ZOOM_CODE.includes('"data-role": "card-zoom-body"'),
    '缺少 data-role="card-zoom-body" 的正文容器（放大后要能读到全文）',
  );
  // 抽屉仍然要建在 buildShell 里、且挂在抽屉根节点 host 上（挂 document.body 会关不掉）。
  const shell = DRAWER_CODE.slice(
    DRAWER_CODE.indexOf("function buildShell()"),
    DRAWER_CODE.indexOf("function terminalMeta()"),
  );
  assert.ok(
    shell.includes("createCardZoom({ mount: host })"),
    "抽屉必须把根节点 host 交给共享放大层（挂 document.body 会关不掉）",
  );
  assert.ok(shell.includes("host.textContent = \"\""), "buildShell 开头会清空 host —— 放大层必须建在末尾");
  assert.ok(
    shell.indexOf("host.appendChild(composerEl)") < shell.indexOf("createCardZoom({ mount: host })"),
    "放大层必须建在 composerEl 之后（buildShell 的最后）",
  );
  // 共享模块自己不允许回落到 document.body（同样的理由）。
  assert.equal(/document\.body/.test(ZOOM_CODE), false, "放大层绝不回落到 document.body");
});

/* ---------------------------------------------------------------- 2. 两处调用点 */

test("需求9：buildZoomButton 定义 1 处、被命令卡与确认卡各调 1 处", () => {
  const all = [...DRAWER_CODE.matchAll(/buildZoomButton\(/g)].length;
  assert.ok(all >= 3, `buildZoomButton( 至少要出现 3 次（定义 1 + 调用 2），实际 ${all}`);

  const tool = DRAWER_CODE.slice(
    DRAWER_CODE.indexOf("function buildToolCard(step, snapshot, index) {"),
    DRAWER_CODE.indexOf("function dotTone(status) {"),
  );
  assert.ok(tool.includes("buildZoomButton("), "命令卡必须能给用户放大看全文（需求 9 的前半句）");

  const approval = DRAWER_CODE.slice(
    DRAWER_CODE.indexOf("function buildApprovalCard(approval) {"),
    DRAWER_CODE.indexOf("function buildReasoningBlock(turn, index) {"),
  );
  assert.ok(approval.includes("buildZoomButton("), "确认卡必须能给用户放大看完整命令");
  assert.ok(approval.includes("buildDiffBlock(approval.diff)"), "改文件确认卡必须在卡片里就画 diff（确认前）");
  assert.ok(approval.includes("approval.path"), "改文件确认卡要显示文件路径");
});

/* ---------------------------------------------------------------- 3. buildDiffBlock 真跑 */

test("需求9：buildDiffBlock 对 {} / null / 缺 hunks 都返回节点且不抛（真跑）", async () => {
  const fake = installFakeDocument();
  try {
    const { buildDiffBlock } = await import("../../app/ui/ai-drawer.js");
    assert.equal(typeof buildDiffBlock, "function", "ai-drawer.js 必须导出 buildDiffBlock（只为测试）");

    for (const input of [undefined, null, {}, { hunks: null }, { hunks: [] }, { added: 1 }, "garbage", 42]) {
      const node = buildDiffBlock(input);
      assert.ok(node, `buildDiffBlock(${JSON.stringify(input)}) 必须返回一个节点`);
      assert.equal(node.tagName, "DIV");
      assert.ok(node.children.length > 0, "空 diff 也要给一句「没有可显示的差异」，不许留白");
      // 不许抛就是这条的全部意义：老服务端 / 老会话文件没有 diff 字段。
      assert.match(flattenText(node), /没有可显示的差异|太长/, "空 diff 必须有一句人话");
    }
  } finally {
    fake.restore();
  }
});

test("需求9：buildDiffBlock 把 hunks 画成 +/-/空格 行，计数与截断标记照实显示", async () => {
  const fake = installFakeDocument();
  try {
    const { buildDiffBlock } = await import("../../app/ui/ai-drawer.js");
    const node = buildDiffBlock({
      added: 2,
      removed: 1,
      truncated: true,
      hunks: [
        { op: "ctx", text: "const a = 1;" },
        { op: "del", text: "const b = 2;" },
        { op: "add", text: "const b = 3;" },
        { op: "add", text: "const c = 4;" },
        // 坏 hunk（null / 缺 text / 未知 op）只跳过，不许抛。
        null,
        { op: "weird" },
      ],
    });
    const text = flattenText(node);
    assert.match(text, /\+2/, "新增计数");
    assert.match(text, /−1/, "删除计数（U+2212，与卡片同一符号）");
    assert.match(text, /太长，已截断/, "truncated 必须照实说");
    // 行内容只看 <pre> 自己的文本（head 里没有换行，混在一起会把 ^ 铺错）。
    const pre = node.children.find((child) => child.tagName === "PRE");
    assert.ok(pre, "diff 行必须装在一个 <pre> 里");
    const lines = flattenText(pre).split("\n");
    assert.equal(lines[0], "  const a = 1;", "ctx 行前缀是一个空格");
    assert.equal(lines[1], "- const b = 2;", "del 行前缀是 -");
    assert.equal(lines[2], "+ const b = 3;", "add 行前缀是 +");
    assert.equal(lines[4], "  ", "未知 op 当作 ctx（前缀一个空格）");

    const classes = [];
    const walk = (n) => {
      if (n.className) classes.push(n.className);
      for (const child of n.children || []) walk(child);
    };
    walk(node);
    assert.ok(classes.some((c) => c.includes("diff-add")), "add 行要有 diff-add 类（配色靠它）");
    assert.ok(classes.some((c) => c.includes("diff-del")), "del 行要有 diff-del 类");
    assert.ok(classes.some((c) => c.includes("diff-ctx")), "ctx 行要有 diff-ctx 类");
  } finally {
    fake.restore();
  }
});

/* ---------------------------------------------------------------- 4. CSS */

test("需求9：CSS 有 .card-zoom[hidden] 的隐藏规则与 diff 的增/删两色", () => {
  assert.match(
    CSS_STRIPPED,
    /\.card-zoom\[hidden\]\s*\{\s*display:\s*none;?\s*\}/,
    "放大层收起必须靠 .card-zoom[hidden] { display:none }（不然 hidden 属性会被 display:flex 盖掉）",
  );
  const add = /\.diff-add\s*\{([^}]*)\}/.exec(CSS_STRIPPED);
  const del = /\.diff-del\s*\{([^}]*)\}/.exec(CSS_STRIPPED);
  assert.ok(add, "缺少 .diff-add 颜色规则");
  assert.ok(del, "缺少 .diff-del 颜色规则");
  assert.match(add[1], /color:\s*var\(--term-ok\)/, "新增行用 --term-ok");
  assert.match(del[1], /color:\s*var\(--term-danger\)/, "删除行用 --term-danger");
  // 放大段里不许出现颜色字面量（与抽屉段同一条规矩）。
  const section = CSS_STRIPPED.slice(CSS_STRIPPED.indexOf("卡片放大（0.4.0 需求 9"));
  assert.equal(
    /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/.test(section),
    false,
    "放大段不许出现写死的颜色（只许 var(--term-*)）",
  );
});

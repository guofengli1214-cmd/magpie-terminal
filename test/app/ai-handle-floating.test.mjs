// 0.4.0 B 卡：AI 入口从「右侧 24px 竖条把手 + 终端让位带」改成
// 「终端右上角 28×28 浮动图标」。
//
// 为什么要这组断言：这条改动的前身（F-12 / pane-handle-gap.test.mjs）用 5 条
// 断言把「inset: 0 var(--term-handle-width) 0 0」钉死，本卡明确授权作废 ——
// 让位带的代价（终端永远少一列 + 一条异色竖边）比收益大。
// 但「删掉旧约定」不等于「什么都没约定」，新的几条同样容易被顺手改回去：
//   * inset 又被改回带让位宽度的四值（让位带复活，但把手已经不在那条带里了）；
//   * 把手又变回右缘竖条（position:absolute + top/right 全丢）→ 会盖住标签栏；
//   * 有人把拿掉的热区用 ::before 加回来（ACCEPT3 V04 的历史教训）；
//   * 抽屉宽度公式没跟着改 → 抽屉左边永远空一条 24px 的缝；
//   * index.html 里还留着早已没有样式的 handle-text 节点。
//
// 只读文件文本断言，不起浏览器、不写探针。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");

const LAYOUT_CSS = await readFile(path.join(REPO, "app", "styles", "layout.css"), "utf8");
const INDEX_HTML = await readFile(path.join(REPO, "app", "index.html"), "utf8");

/** 去掉注释，只为「在真实声明里 grep」而不是匹配到说明文字（本文件的注释里
    就写着被废弃的旧写法，不去掉会自己命中自己）。 */
const strip = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");

const LAYOUT = strip(LAYOUT_CSS);

/** 取 `selector { ... }` 的声明块（只用于断言，不追求完整 CSS 解析）。 */
function blockOf(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matches = [...css.matchAll(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\}`, "g"))].map((m) => m[1]);
  return matches.join("\n");
}

/* ------------------------------------------------- 1. 让位带已取消（inset: 0） */

test("0.4.0：.terminal-pane 的 inset 回到 0（不再让出 24px）", () => {
  const block = blockOf(LAYOUT, '[data-role="terminal-host"] .terminal-pane');
  assert.ok(block.trim().length > 0, '找不到 [data-role="terminal-host"] .terminal-pane 规则');
  assert.match(block, /inset:\s*0\s*;/, "pane 必须铺满 terminal-host：`inset: 0;`");
  assert.equal(
    /inset:[^;]*var\(/.test(block),
    false,
    "inset 里不许再出现任何 var() —— 那会是让位带的复活（把手已经不在右缘了）",
  );
});

test("0.4.0：整个 layout.css 里没有任何 inset 再引 --term-handle-width", () => {
  const hits = [...LAYOUT.matchAll(/inset\s*:[^;]*--term-handle-width[^;]*;/g)].map((m) => m[0]);
  assert.deepEqual(hits, [], `inset 不该再依赖把手宽度：${JSON.stringify(hits)}`);
});

/* --------------------------------------------- 2. 把手是右上角的浮动图标按钮 */

test("0.4.0：ai-handle 是 28×28 的 absolute 浮动按钮，落在右上角", () => {
  const block = blockOf(LAYOUT, '[data-role="ai-handle"]');
  assert.ok(block.trim().length > 0, '找不到 [data-role="ai-handle"] 规则');
  for (const decl of [
    [/position:\s*absolute/, "position: absolute（相对 .main 浮动，不占布局）"],
    [/top:\s*6px/, "top: 6px"],
    [/right:\s*6px/, "right: 6px"],
    [/width:\s*28px/, "width: 28px"],
    [/height:\s*28px/, "height: 28px"],
  ]) {
    assert.match(block, decl[0], `把手必须有 ${decl[1]}`);
  }
  // 命中区 = 元素本体（28px 已远超最小边），不许再靠伪元素扩。
  assert.equal(/::before|::after/.test(block), false, "把手本体不许出现伪元素");
});

/* --------------------------------------------------- 3. 展开态跟着抽屉左缘走 */

test("0.4.0：展开态把手贴抽屉左缘，位置由 --term-drawer-open-width 决定", () => {
  const selector = '[data-role="app"][data-ai-open="true"] [data-role="ai-handle"]';
  const block = blockOf(LAYOUT, selector);
  assert.ok(block.trim().length > 0, `找不到展开态规则：${selector}`);
  assert.match(
    block,
    /right:\s*calc\([^;]*--term-drawer-open-width/,
    "展开态的 right 必须由抽屉宽度算出来，否则图标会被抽屉盖住（点不到就等于没有入口）",
  );
});

/* ------------------------------------------- 4. 没有指向把手的伪元素规则回归 */

test("0.4.0：layout.css 里没有把手的 ::before / ::after 规则", () => {
  const pseudo = [...LAYOUT.matchAll(/\[data-role="ai-handle"\][^{]*::(before|after)[^{]*\{/g)].map(
    (m) => m[0],
  );
  assert.deepEqual(
    pseudo,
    [],
    `把手不许用伪元素扩热区：${JSON.stringify(pseudo)}（ACCEPT3 V04：48px 热区会盖住终端最右一列，拖选不中字）`,
  );
});

/* ------------------------------------------------------ 5. index.html 的图标 */

test("0.4.0：index.html 的把手块是 SVG 图标，且不再有 handle-text", () => {
  const start = INDEX_HTML.indexOf('data-role="ai-handle"');
  assert.ok(start > 0, "index.html 里找不到 ai-handle");
  // 从把手开始截到它的结束标签（块内没有嵌套 button，取第一个 </button> 即可）。
  const end = INDEX_HTML.indexOf("</button>", start);
  assert.ok(end > start, "ai-handle 块没有闭合");
  const block = INDEX_HTML.slice(start, end);
  assert.match(block, /<svg[\s\S]*viewBox="0 0 24 24"/, "图标必须是 24 网格的内联 SVG");
  assert.match(block, /stroke="currentColor"/, "SVG 用描边 + currentColor（与 rail 图标同一套）");
  assert.match(block, /data-role="ai-handle-badge"/, "角标节点必须保留");
  assert.equal(/handle-text/.test(block), false, "竖排「AI」文本节点已废弃，不许留着");
  assert.equal(/handle-icon/.test(block), false, "旧的字符图标节点已由 SVG 取代");
  assert.match(
    block,
    /aria-label="AI 助手"/,
    "读屏文案统一成「AI 助手」（不再有「打开/收起」的方向性，方向由 aria-expanded 表达）",
  );
});

/* -------------------------------------- 6. 抽屉宽度公式不再引用把手宽（否则留缝） */

test("0.4.0：ai-drawer 的宽度不再扣掉 --term-handle-width", () => {
  const block = blockOf(LAYOUT, '[data-role="ai-drawer"]');
  assert.ok(block.trim().length > 0, '找不到 [data-role="ai-drawer"] 规则');
  const width = (/width:\s*([^;]+);/.exec(block) || [])[1] || "";
  assert.ok(width.length > 0, "抽屉必须声明宽度");
  assert.equal(
    /--term-handle-width/.test(width),
    false,
    `抽屉宽度还在扣 24px 让位带 → 抽屉左边会空一条缝：${width}`,
  );
  assert.match(width, /100%\s*-\s*44px/, "抽屉要留 44px，让浮动把手永远够得着");
});

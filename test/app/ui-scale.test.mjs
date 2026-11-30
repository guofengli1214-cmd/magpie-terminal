// 0.5.0 F4：UI 可读性 / 动效 / 命中盒的文本断言。
//
// 依据 ui-ux-pro-max 的实测条目：
//   * Typography / Font Size Scale（Medium）—— 字号只许出现在一套模数里；
//   * Responsive / Readable Font Size（High）—— 正文有可读下限（本卡取 12px，
//     桌面终端密集界面，理由见 .dispatch/0.5.0/f4/REPORT.md）；
//   * Typography / Line Height（Medium）—— 正文行高 1.5–1.75；
//   * Animation / Transform Performance（Medium）—— 只许过渡 transform / opacity；
//   * Animation / Reduced Motion（High）—— 必须尊重 prefers-reduced-motion；
//   * Accessibility / Target Size（High）—— 可点控件命中盒 ≥ 24×24。
//
// 只读 CSS 文本断言，不起浏览器、不写探针。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, "..", "..", "app");
const readCss = (name) => {
  const raw = readFileSync(join(appDir, "styles", name), "utf8").replace(/\r\n/g, "\n");
  return raw.replace(/\/\*[\s\S]*?\*\//g, ""); // 注释里的数字不算
};

function blockOf(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...css.matchAll(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\}`, "g"))].map((m) => m[1]).join("\n");
}

const COMPONENTS = readCss("components.css");
const LAYOUT = readCss("layout.css");
const SHEETS = [
  ["components.css", COMPONENTS],
  ["layout.css", LAYOUT],
];

/** 所有字号声明：[值, 上下文]（`font-size:` 与 `font: <size>px/…` 简写都算）。 */
function fontSizeHits(css) {
  const hits = [];
  const patterns = [/font-size:\s*([\d.]+)px/g, /font:\s*([\d.]+)px/g];
  for (const re of patterns) {
    for (const m of css.matchAll(re)) {
      const at = Math.max(0, m.index - 24);
      hits.push([Number(m[1]), css.slice(at, m.index + m[0].length).replace(/\s+/g, " ").trim()]);
    }
  }
  return hits;
}

/* ---------------------------------------------------------------- 1. 字号下限 */

test("F4-1：两套 CSS 里没有任何 <12px 的字号（font-size 与 font 简写都扫）", () => {
  const bad = [];
  for (const [name, css] of SHEETS) {
    for (const [value, context] of fontSizeHits(css)) {
      if (value < 12) bad.push(`${name}: ${value}px ← ${context}`);
    }
  }
  assert.deepEqual(bad, [], `仍有小于 12px 的字号（ui-ux-pro-max 的可读下限）：\n${bad.join("\n")}`);
});

test("F4-2：字号只落在 {12, 12.5, 13, 14, 15, 16, 20} 这套模数上，且两档映射都做过", () => {
  const allowed = new Set([12, 12.5, 13, 14, 15, 16, 20]);
  const seen = new Set();
  for (const [, css] of SHEETS) {
    for (const [value] of fontSizeHits(css)) seen.add(value);
  }
  const stray = [...seen].filter((v) => !allowed.has(v)).sort((a, b) => a - b);
  assert.deepEqual(stray, [], `出现了模数以外的字号：${JSON.stringify(stray)}`);
  assert.ok(seen.has(12), "12px（三级元信息档）必须存在，否则两档映射没做");
  assert.ok(seen.has(12.5), "12.5px（次级正文档）必须存在，否则两档映射没做");
});

/* ------------------------------------------------------------ 2. 命中盒 ≥ 24 */

test("F4-3：.think-btn 命中盒 ≥24px（WCAG 2.5.8）", () => {
  const block = blockOf(COMPONENTS, '[data-role="agent-reasoning"] .think-btn');
  assert.ok(block.trim().length > 0, "找不到 .think-btn 规则");
  assert.match(block, /height:\s*24px/, ".think-btn 必须 24px 高（原 20px 低于命中下限）");
});

test("F4-4：.card-zoom-btn 是 24×24 的命中盒", () => {
  const block = blockOf(COMPONENTS, ".card-zoom-btn");
  assert.ok(block.trim().length > 0, "找不到 .card-zoom-btn 规则");
  assert.match(block, /width:\s*24px/, ".card-zoom-btn 宽 24px");
  assert.match(block, /height:\s*24px/, ".card-zoom-btn 高 24px");
});

/* -------------------------------------------- 3. 只过渡合成属性（不再动布局） */

test("F4-5：把手的 transition 不再含 right，但仍过渡 background / color", () => {
  const block = blockOf(LAYOUT, '[data-role="ai-handle"]');
  assert.ok(block.trim().length > 0, '找不到 [data-role="ai-handle"] 规则');
  assert.equal(
    /transition:[^;]*\bright\b/.test(block),
    false,
    "right 是布局属性，过渡它每帧都要重排（Transform Performance 明令禁止）",
  );
  assert.match(block, /transition:[^;]*\bbackground\b/, "background 的过渡必须保留");
  assert.match(block, /transition:[^;]*\bcolor\b/, "color 的过渡必须保留（别把整条 transition 删光）");
});

test("F4-6：两处拖拽手柄的 ::before 用 transform:scaleX 加宽，不再过渡 width", () => {
  const cases = [
    ['[data-role="ai-drawer"] .composer-grip::before', /transform:\s*scaleX\(1\)/],
    [".file-panel-grip::before", /transform:\s*scaleX\(1\)/],
  ];
  for (const [selector, hasScale] of cases) {
    const block = blockOf(COMPONENTS, selector);
    assert.ok(block.trim().length > 0, `找不到 ${selector} 规则`);
    assert.equal(
      /\btransition:[^;]*\bwidth\b/.test(block),
      false,
      `${selector} 的 transition 不许含 width（会每帧重排）`,
    );
    assert.match(block, /\btransition:[^;]*\btransform\b/, `${selector} 必须过渡 transform`);
    assert.match(block, hasScale, `${selector} 必须有 transform: scaleX(1) 作为基准态`);
  }
  assert.match(
    blockOf(COMPONENTS, '[data-role="ai-drawer"] .composer-grip:hover::before,\n[data-role="ai-drawer"] .composer[data-resizing="true"] .composer-grip::before'),
    /transform:\s*scaleX\(1\.1667\)/,
    "hover 态 42/36 的放大比例",
  );
  assert.match(
    blockOf(COMPONENTS, ".file-panel-grip:hover::before,\n[data-role=\"file-panel\"][data-drag=\"true\"] .file-panel-grip::before"),
    /transform:\s*scaleX\(1\.5652\)/,
    "hover 态 72/46 的放大比例",
  );
});

/* ------------------------------------------------------- 4. reduced-motion */

test("F4-7：layout.css 末尾有 prefers-reduced-motion 守卫（0.01ms + !important）", () => {
  const at = LAYOUT.indexOf("@media (prefers-reduced-motion: reduce)");
  assert.ok(at >= 0, "layout.css 必须有 @media (prefers-reduced-motion: reduce)（写在 components 的气泡段里会红）");
  const rest = LAYOUT.slice(at);
  const block = rest.slice(rest.indexOf("{") + 1, rest.indexOf("\n}"));
  assert.ok(block.trim().length > 0, "reduced-motion 块不能是空的");
  assert.match(block, /transition-duration:\s*0\.01ms\s*!important/, "块内必须有 transition-duration: 0.01ms !important");
  assert.match(block, /animation-duration:\s*0\.01ms\s*!important/, "块内必须有 animation-duration: 0.01ms !important");
});

/* ------------------------------------------------------------------ 5. 行高 */

test("F4-8：正文段落的行高补到 1.5（ui-ux-pro-max 建议 1.5–1.75）", () => {
  const cases = [".toast-why", ".autonomy-desc", ".bubble-diff", '[data-role="agent-summary-md"] h6'];
  for (const selector of cases) {
    const block = blockOf(COMPONENTS, selector);
    assert.ok(block.trim().length > 0, `找不到 ${selector} 规则`);
    assert.match(block, /line-height:\s*1\.5/, `${selector} 的行高必须是 1.5`);
  }
});

/* ------------------------------------------------- 6. 固定盒随字号一起长大 */

test("F4-9：字号抬到 12px 后，12 个固定盒同步放大（否则裁字）", () => {
  const boxes = [
    ['[data-role="agent-step"] .tool-status-icon', /width:\s*16px/, "状态图标宽 16px"],
    ['[data-role="agent-step"] .tool-status-icon', /height:\s*16px/, "状态图标高 16px"],
    ['[data-role="agent-approval"] .approval-head-glyph', /width:\s*16px/, "审批角标宽 16px"],
    ['[data-role="agent-approval"] .approval-head-glyph', /height:\s*16px/, "审批角标高 16px"],
    ['[data-role="agent-sessions-menu"] .gr-ico', /width:\s*20px/, "分组图标宽 20px"],
    ['[data-role="agent-sessions-menu"] .gr-ico', /height:\s*20px/, "分组图标高 20px"],
    ['[data-role="agent-sessions-menu"] [data-role="agent-session-item"] .si-mark', /width:\s*16px/, "会话图标列宽 16px"],
    ['[data-role="agent-sessions-menu"] [data-role="agent-session-badge"]', /height:\s*20px/, "来源徽标高 20px"],
    ['[data-role="agent-sessions-menu"] .gr-count', /line-height:\s*20px/, "计数胶囊行高 20px"],
    [".file-panel-status", /height:\s*22px/, "文件面板状态条高 22px"],
    [".file-panel-upload", /min-height:\s*22px/, "上传行高 22px"],
    [".toast-dot", /width:\s*18px/, "toast 圆点宽 18px"],
    [".toast-dot", /height:\s*18px/, "toast 圆点高 18px"],
    [".bubble-head", /min-height:\s*20px/, "气泡头高 20px"],
    ['[data-role="agent-sessions-menu"] .sess-rename-input', /height:\s*24px/, "重命名输入框高 24px（要能点能打字）"],
    ['[data-role="ai-handle"] .handle-badge', /min-width:\s*18px/, "把手角标宽 18px"],
    ['[data-role="ai-handle"] .handle-badge', /height:\s*18px/, "把手角标高 18px"],
  ];
  for (const [selector, re, label] of boxes) {
    const sheet = selector.includes("ai-handle") ? LAYOUT : COMPONENTS;
    const block = blockOf(sheet, selector);
    assert.ok(block.trim().length > 0, `找不到 ${selector} 规则`);
    assert.match(block, re, `${selector}：${label}`);
  }
});

/* --------------------------------------- 7. 气泡段没被动画/过渡污染（守门） */

test("F4-10：气泡段里仍然 0 处 transition（reduced-motion 不许写错地方）", () => {
  const SECTION_MARKER =
    "/* =====================================================================\n * 气泡列（0.4.0 需求 4/5：抽屉收起时 AI 过程贴终端右侧显示）";
  const raw = readFileSync(join(appDir, "styles", "components.css"), "utf8").replace(/\r\n/g, "\n");
  const start = raw.indexOf(SECTION_MARKER);
  assert.ok(start >= 0, "「气泡列」段头必须逐字存在");
  const headEnd = raw.indexOf("*/", start + SECTION_MARKER.length);
  assert.ok(headEnd > start, "段头注释必须闭合");
  const after = headEnd + 2;
  const next = raw.indexOf("/* =====================================================================", after);
  const section = raw.slice(after, next > after ? next : raw.length).replace(/\/\*[\s\S]*?\*\//g, "");
  assert.equal(/\btransition\s*:/.test(section), false, "气泡段里不许出现 transition（段内 0 处的既有断言会被带红）");
  assert.equal(/\b@keyframes\b/.test(section), false, "气泡段里不许出现 @keyframes");
});

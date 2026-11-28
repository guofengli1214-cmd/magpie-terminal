// 0.4.0 需求 4/5：终端右侧的 AI 气泡列（取代 0.3.0 的浮层确认卡）的静态契约。
//
// 为什么是源码级断言而不是 DOM 单测：本仓没有 jsdom / happy-dom（见
// download-dir-ui.test.mjs 的说明），气泡列依赖真实布局（25% / 60% 宽度）、
// backdrop-filter 与真点击，只能在真浏览器里证。这里锁死的是「别人改回去会当场红」
// 的那几条源码事实：
//   * 只画最后一轮 + 待确认（历史在抽屉里，不在这里重画一遍）
//   * 审批走注入的 onApprove（app.js 的唯一实现），不自己拼 agent.approve 帧
//   * 不回落 document.body、不要求再改骨架
//   * DOM 契约（data-role / class / data-kind / data-status）逐字
//   * 宽度是 25%→60%，半透明只用 color-mix + transparent，段里没有颜色字面量
//   * 旧模块（approval-popover）从源码 / 测试 / CSS 里彻底消失
//
// 行为验证交给 .dispatch/0.4.0/b3d/probe-bubbles.mjs（真 Chrome + CDP）。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

/* ------------------------------------------------- R1：组件形态与导出 */

test("R1：agent-bubbles.js 默认导出 createAgentBubbles(options = {}) → { render, destroy, element }", () => {
  assert.match(BUBBLES_CODE, /export default function createAgentBubbles\(options = \{\}\)/);
  assert.match(BUBBLES_CODE, /^\s*render,\s*$/m);
  assert.match(BUBBLES_CODE, /destroy\(\)\s*\{/);
  assert.match(BUBBLES_CODE, /get element\(\)\s*\{/);
  assert.match(BUBBLES_CODE, /document\.createElement\(tag\)/, "自建 DOM（同 command-orb 的 el 工厂）");
});

test("R1：不回落 document.body；不要求改 index.html 以外的骨架", () => {
  assert.equal(/document\.body/.test(BUBBLES_JS), false, "没有 mount 时返回空壳，绝不挂到 body");
  assert.equal(/index\.html/.test(BUBBLES_JS), false, "气泡列不许要求改骨架");
  // 空壳要有 render / destroy / element 三个成员，不能是 undefined。
  assert.match(BUBBLES_CODE, /if \(!mount\)\s*\{/);
  assert.match(BUBBLES_CODE, /render: \(\) => null/);
});

test("R1：不许 window.prompt / confirm / alert（也不许 emoji）", () => {
  assert.equal(/window\.prompt/.test(BUBBLES_JS), false);
  assert.equal(/window\.confirm/.test(BUBBLES_JS), false);
  assert.equal(/\balert\(/.test(BUBBLES_JS), false);
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(BUBBLES_JS), false, "不许用 emoji");
});

/* ------------------------------------------------- R2：DOM 契约 */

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
  // 根：data-role + data-visible="false" 初值。
  assert.match(BUBBLES_CODE, /"data-role": "agent-bubbles"/);
  assert.match(BUBBLES_CODE, /"data-visible": "false"/);
  // 三段结构固定：head → body（→ actions 仅 approval）。
  assert.match(BUBBLES_CODE, /node\.append\(head, body\)/);
  assert.match(BUBBLES_CODE, /node\.append\(actions\)/);
});

test("R2：五类 kind 齐全，data-status 只给 step", () => {
  for (const kind of ["human", "step", "summary", "error", "approval"]) {
    assert.ok(BUBBLES_JS.includes(`kind: "${kind}"`), `缺少 kind=${kind}`);
  }
  // data-status 只有 step / approval 传，其它类型不写这个属性。
  assert.match(BUBBLES_CODE, /\.\.\.\(spec\.status \? \{ "data-status": spec\.status \} : \{\}\)/);
  assert.match(BUBBLES_CODE, /"data-kind": spec\.kind/);
  // 审批气泡两个按钮逐字（执行 / 跳过）。
  assert.ok(BUBBLES_JS.includes('"data-role": "bubble-approve"'));
  assert.ok(BUBBLES_JS.includes('"data-role": "bubble-skip"'));
  assert.ok(BUBBLES_JS.includes('"执行"'));
  assert.ok(BUBBLES_JS.includes('"跳过"'));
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
});

test("R2：只有 approval 气泡带按钮（其它类型不画 bubble-actions）", () => {
  assert.match(BUBBLES_CODE, /if \(spec\.kind === "approval"\)\s*\{/);
});

/* ------------------------------------------------- R3：渲染规则 */

test("R3：可见性 = 抽屉关着 + 有当前会话 + 至少一轮（写 dataset.visible，不可见就清空返回）", () => {
  assert.match(
    BUBBLES_CODE,
    /const visible =\s*\n?\s*!isDrawerOpen\(\) && data\.currentSessionId && Array\.isArray\(data\.turns\) && data\.turns\.length > 0;/,
    "可见性必须同时看 isDrawerOpen() / currentSessionId / turns.length",
  );
  assert.match(BUBBLES_CODE, /root\.dataset\.visible = visible \? "true" : "false";/);
  assert.match(BUBBLES_CODE, /root\.textContent = "";\s*\n\s*return \{ visible: false, count: 0 \};/);
});

test("R3：只取最后一轮（历史留在抽屉里）", () => {
  assert.match(BUBBLES_CODE, /const turn = turns\[turns\.length - 1\] \|\| \{\};/);
  // 不许遍历所有轮次（那等于在气泡里重画整条时间线）。
  assert.equal(/for \(const turn of turns\)/.test(BUBBLES_CODE), false);
});

test("R3：正文截断 —— 命令第一行 80 字 / 结论 240 字 / userText 优先", () => {
  assert.match(BUBBLES_CODE, /const STEP_TEXT_LIMIT = 80;/);
  assert.match(BUBBLES_CODE, /const SUMMARY_TEXT_LIMIT = 240;/);
  assert.match(BUBBLES_CODE, /const body = \(userText \|\| firstLine\(step\.command\)\)\.slice\(0, STEP_TEXT_LIMIT\);/);
  assert.match(BUBBLES_CODE, /body: summary\.slice\(0, SUMMARY_TEXT_LIMIT\)/);
  // userText 优先：step.userText 存在时不看 command。
  assert.match(BUBBLES_CODE, /const userText = pickText\(step\.userText\);/);
});

test("R3：待确认来自 sessionPending，body = why 优先、否则命令第一行", () => {
  assert.match(BUBBLES_CODE, /const pending = Array\.isArray\(data\.sessionPending\)/);
  assert.match(
    BUBBLES_CODE,
    /pickText\(approval\.why\) \|\| firstLine\(approval\.command\)\.slice\(0, STEP_TEXT_LIMIT\)/,
  );
  // approvalId 记在节点上（渲染与点击之间可能来新帧）。
  assert.match(BUBBLES_CODE, /node\.dataset\.approvalId = String\(approvalId\);/);
});

test("R3：出错显示 error.userText，没有才回落 error.code", () => {
  assert.match(BUBBLES_CODE, /if \(data\.error\)\s*\{/);
  assert.match(BUBBLES_CODE, /pickText\(data\.error\.userText\) \|\| pickText\(data\.error\.code\)/);
});

test("R3：最多 40 条（超了从最早的丢）", () => {
  assert.match(BUBBLES_CODE, /const MAX_BUBBLES = 40;/);
  assert.match(BUBBLES_CODE, /bubbles\.slice\(bubbles\.length - MAX_BUBBLES\)/);
});

test("R3：整段重建 + 保持滚动位置（贴底才回到底部）", () => {
  assert.match(
    BUBBLES_CODE,
    /const atBottom = root\.scrollTop \+ root\.clientHeight >= root\.scrollHeight - 24;/,
  );
  assert.match(BUBBLES_CODE, /root\.textContent = "";/);
  assert.match(BUBBLES_CODE, /if \(atBottom\) root\.scrollTop = root\.scrollHeight;/);
});

/* ------------------------------------------------- R4：审批链路 */

test("R4：执行 / 跳过分别带 approved: true / false，scope 固定 once", () => {
  assert.match(
    BUBBLES_CODE,
    /safeApprove\(\{ approvalId, approved: true, scope: "once" \}\)/,
    "执行必须 approved:true + scope:once",
  );
  assert.match(
    BUBBLES_CODE,
    /safeApprove\(\{ approvalId, approved: false, scope: "once" \}\)/,
    "跳过必须 approved:false + scope:once",
  );
});

test("R4：safeApprove 调注入的 onApprove；返回 false 时明确提示（不许假装成功）", () => {
  assert.match(BUBBLES_CODE, /function safeApprove\(payload\)\s*\{/);
  assert.match(BUBBLES_CODE, /ok = onApprove\(payload\) === true;/);
  assert.match(BUBBLES_CODE, /if \(!ok\) notice\(APPROVE_FAILED_TEXT, "error"\);/);
  assert.ok(
    BUBBLES_JS.includes("审批没发出去：连接断了。点状态栏「重连」后重试。"),
    "提示文案必须与 app.js 的 approveAgent 同一句",
  );
  // 自己不许拼审批帧（唯一实现是 app.js 的 approveAgent）。
  assert.equal(/type: "agent\.approve"/.test(BUBBLES_CODE), false, "气泡列不许自己拼 agent.approve 帧");
  assert.equal(/\bwsClient\b/.test(BUBBLES_CODE), false, "气泡列不认识 ws");
});

/* ------------------------------------------------- R5：app.js / index.html 接线 */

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
  // 审批帧只发一次：仍然只在 approveAgent 里。
  assert.equal((APP_JS.match(/type: "agent\.approve"/g) || []).length, 1, "审批帧只许有一处");
});

test("R5：app.js 的刷新点已改名（refreshAgentBubbles），旧名字清零", () => {
  assert.match(APP_CODE, /function refreshAgentBubbles\(\)\s*\{\s*\n\s*if \(!agentBubbles\) return null;/);
  // 所有调用点统一改名：旧函数名与新变量名都不许残留。
  assert.equal(/refreshApprovalPopover/.test(APP_JS), false);
  assert.equal(/approvalPopover/.test(APP_JS), false);
  // 调用点足够多（帧末尾 / 抽屉开合 / approve 之后 / stop / 订阅 / 构造后初刷）。
  const calls = (APP_CODE.match(/refreshAgentBubbles\(\);/g) || []).length;
  assert.ok(calls >= 8, `刷新点太少（${calls}），漏了某条路径`);
});

/* ------------------------------------------------- R6：旧模块彻底删掉 */

test("R6：approval-popover 的源码 / 测试 / 样式全部删除", () => {
  assert.equal(existsSync(path.join(REPO, "app/ui/approval-popover.js")), false, "旧模块还在");
  assert.equal(
    existsSync(path.join(REPO, "test/app/approval-popover.test.mjs")),
    false,
    "旧测试还在",
  );
  assert.equal(/\.approval-popover/.test(COMPONENTS_CSS), false, "CSS 里还有 .approval-popover");
  assert.equal(/\.ap-/.test(CSS_STRIPPED), false, "CSS 里还有 .ap- 规则");
  // 探针钩子也换名了。
  assert.equal(/__termDebugPopover/.test(APP_JS), false);
  assert.match(APP_CODE, /Object\.defineProperty\(window, "__termDebugBubbles"/);
});

/* ------------------------------------------------- R7：样式 */

test("R7：气泡列段在文件末尾，段头逐字，选择器都归本段", () => {
  const start = COMPONENTS_CSS.indexOf(SECTION_MARKER);
  assert.ok(start > 0, "「气泡列」段头必须逐字存在");
  // 段头之后到文件末尾不许再出现别的段头（本段是最后一段）。
  const tail = COMPONENTS_CSS.slice(start);
  const headers = [...tail.matchAll(/\/\* ={69}/g)].length;
  assert.equal(headers, 1, "气泡列段必须是最后一段");
  // 球段仍然在气泡列段之前（顺序不动）。
  assert.ok(COMPONENTS_CSS.indexOf(" * 终端悬浮球") < start);
});

test("R7：静止 25%、hover/focus 60%、无 min-width 撑宽", () => {
  const rootBlock = blockOf(CSS_STRIPPED, ".agent-bubbles");
  assert.ok(rootBlock.length > 0, "缺少 .agent-bubbles 规则");
  assert.match(rootBlock, /position:\s*absolute/);
  assert.match(rootBlock, /right:\s*16px/);
  assert.match(rootBlock, /z-index:\s*29/);
  assert.match(rootBlock, /width:\s*25%/, "静止宽必须是四分之一终端宽");
  assert.equal(/min-width/.test(rootBlock), false, "不许用 min-width 把气泡列撑超过 25%");
  assert.match(rootBlock, /pointer-events:\s*none/, "空白区不许吞终端点击");

  const hoverBlock = blockOf(CSS_STRIPPED, ".agent-bubbles:hover,\n.agent-bubbles:focus-within");
  assert.ok(hoverBlock.length > 0, "缺少 hover / focus-within 放大规则");
  assert.match(hoverBlock, /width:\s*60%/);
});

test("R7：文件面板让位 / 抽屉与空态隐藏三条规则都在", () => {
  const filesOpen = blockOf(CSS_STRIPPED, 'html[data-files-open="true"] .agent-bubbles');
  assert.ok(filesOpen.length > 0, "缺少文件面板展开时的让位规则");
  assert.match(filesOpen, /bottom:\s*calc\(var\(--file-panel-h, 224px\) \+ 16px \+ 38px \+ 10px\)/);

  for (const selector of [
    '[data-role="app"][data-ai-open="true"] .agent-bubbles',
    '[data-role="main"]:has(> .terminal-empty:not([hidden])) .agent-bubbles',
    '.agent-bubbles[data-visible="false"]',
  ]) {
    // 三条隐藏选择器同属一个规则块（逗号分组），所以按「选择器 → 紧随的 { … }」取正文。
    const at = CSS_STRIPPED.indexOf(selector);
    assert.ok(at >= 0, `缺少隐藏规则：${selector}`);
    const body = CSS_STRIPPED.slice(CSS_STRIPPED.indexOf("{", at) + 1, CSS_STRIPPED.indexOf("}", at));
    assert.match(body, /display:\s*none/, `${selector} 必须隐藏气泡列`);
  }
});

test("R7：气泡半透明（color-mix + transparent）且段里没有颜色字面量", () => {
  const bubbleBlock = blockOf(CSS_STRIPPED, ".agent-bubble");
  assert.ok(bubbleBlock.length > 0, "缺少 .agent-bubble 规则");
  assert.match(bubbleBlock, /background:\s*color-mix\(in srgb,/, "底色必须走 color-mix");
  assert.match(bubbleBlock, /transparent/, "必须是半透明（不许不透明实色）");
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(bubbleBlock), false, "不许出现 hex 颜色");

  const start = COMPONENTS_CSS.indexOf(SECTION_MARKER);
  const section = COMPONENTS_CSS.slice(start);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(section), false, "气泡段里不许出现颜色字面量");
  assert.equal(/\brgba?\(/.test(section), false, "不许出现 rgb()/rgba() 字面量");
  assert.equal(/\bhsla?\(/.test(section), false, "不许出现 hsl()/hsla() 字面量");
  // 人的话与 AI 的话必须看得出来（human 换底色 + 边框）。
  assert.match(blockOf(CSS_STRIPPED, '.agent-bubble[data-kind="human"]'), /color-mix\(in srgb,/);
});

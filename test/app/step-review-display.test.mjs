// 0.4.0 需求 10 的前端一半：AI 审阅的结论，命令执行完之后不许消失。
//
// 用户原话（这是判断标准）：
//   「如果有ai审阅的，审阅结果执行完都要保留，用户浏览点击卡片放大要能看到，
//     如果ai自动放行也要显示为什么能够自动放行」
// 拆成三条可验证的：
//   * 保留 —— 重开抽屉时历史步骤的 review 从会话文件接回来（以前是空白）；
//   * 放大能看 —— 点卡片放大看得到审阅结论全文；
//   * 自动放行要说明为什么 —— 不许只显示一个「已放行」。
//
// 为什么用「读源码 + 正则/字符串断言」而不是 DOM 单测：本仓没有 jsdom
// （见 download-dir-ui.test.mjs 的说明），抽屉渲染依赖真实布局。但 `toReviewView`
// / `reviewHeadline` / `reviewDecisionText` 是**模块级纯函数**（不依赖闭包），
// 所以在下面用真实调用把「autorest / 空理由 / confirm」这三种文案钉死 ——
// 光断言源码里出现「自己放行」四个字证明不了分支真的走对了。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");

async function read(rel) {
  // Windows 上 core.autocrlf=true 的检出会把源文件写成 CRLF；统一成 \n 再断言。
  const text = await readFile(path.join(REPO, rel), "utf8");
  return text.replace(/\r\n/g, "\n");
}

const STORE_JS = await read("app/core/agent-store.js");
const DRAWER_JS = await read("app/ui/ai-drawer.js");
const COMPONENTS_CSS = await read("app/styles/components.css");

/** 去掉注释行，只在真代码里断言（不匹配说明文字）。 */
const code = (source) =>
  source
    .split(/\r?\n/)
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");

const STORE_CODE = code(STORE_JS);
const DRAWER_CODE = code(DRAWER_JS);

/** 取某个函数体（按「函数定义 → 下一个同级函数定义」切）。 */
function bodyOf(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start > 0, `找不到 ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `找不到 ${startMarker} 的结束标记 ${endMarker}`);
  return source.slice(start, end);
}

/* ---------------------------------------------------- 1. 保留：store 透传 review */

// 0.4.0 b10fix 缺陷 1（返工卡强制要求）：restoreSession 拆成两条路 ——
//   * 内存里没在跑（idle/done/stopped/error 或第一次恢复）→ 整条重建，review 仍要在 steps 映射里透传；
//   * 内存里正在跑 → 只合并补齐（mergeLiveSession），不许按磁盘重建。
// 所以断言从「restoreSession 函数体里有且只有一行 step.review」改成「两条路都接得住 review」。
// 冲突原文（原断言）：
//   assert.equal(restoreLines.length, 1, "step.review 只该在 steps 映射里占一行");
// 冲突原因：重建那条路搬进了 `stepFromDisk(step)` 这个小函数（返工卡要求「给合并逻辑写一个内部小函数，
// 别把 restoreSession 写成 200 行」），函数体里已经不可能再有 steps 映射那一行。
test("需求10：restoreSession 把 step.review 接回历史步骤（重开抽屉不许是空白）", () => {
  const restore = bodyOf(
    STORE_CODE,
    "restoreSession(id, full) {",
    "beginRun({ requestId, question }) {",
  );
  assert.ok(restore.includes("stepFromDisk"), "重建那条路必须走 stepFromDisk 统一建 step");
  assert.ok(restore.includes("mergeLiveSession"), "正在跑的那条路必须走 mergeLiveSession 合并补齐");
  // review / diff / editPath 的透传仍然只能有一处（避免两条路各写一遍、日后一改一漏）。
  const disk = bodyOf(STORE_CODE, "function stepFromDisk(step) {", "function mergeLiveSession(");
  assert.match(
    disk,
    /\.\.\.\(step\.review && typeof step\.review === "object" \? \{ review: step\.review \} : \{\}\)/,
    "必须把 review 原样透传进 step（与 kind / editPath / diff 同一种写法）",
  );
  assert.equal(
    STORE_CODE.split("step.review && typeof step.review === \"object\"").length - 1,
    1,
    "step.review 的透传只该有一处（stepFromDisk），实时帧那处走的是 frame.review",
  );
});

test("需求10：onStep（实时帧）也透传 review —— 服务端每处 agent.step 都带它", () => {
  // 0.4.0 b9fix：需求 10 要的是「执行完就保留、点开就能看」。只靠落盘的话必须切会话/刷新，
  // 跑完当场是空白；所以实时帧也带 review，store 条件透传（缺字段的后续帧不覆盖已有值）。
  const onStep = bodyOf(STORE_JS, "onStep(frame) {", "onReview(frame) {");
  assert.match(
    onStep,
    /frame\.review && typeof frame\.review === "object" \? \{ review: frame\.review \} : \{\}/,
    "onStep 必须条件透传 frame.review（老服务端 / 没带 review 的帧不抹掉已有结论）",
  );
  assert.equal(onStep.includes("这里故意不接 review"), false, "那句「不接 review」的旧注释必须去掉");
});

/* ---------------------------------------------------- 2. UI 探针与文案 */

test("需求10：卡片上有 data-role=agent-step-review 与 data-decision 两个锚点", () => {
  assert.ok(
    DRAWER_CODE.includes('"data-role": "agent-step-review"'),
    '缺少 data-role="agent-step-review"（测试与样式都靠它）',
  );
  assert.match(
    DRAWER_CODE,
    /"data-decision": auto,/,
    '必须有 data-decision="auto|confirm"，让人一眼分出「自动放行 / 问过你」',
  );
});

test("需求10：三种文案各有分支（自己放行 / autoRest 授权 / 问过你）", () => {
  assert.ok(DRAWER_JS.includes("AI 自己放行了"), "自动放行必须直说「AI 自己放行了」");
  assert.ok(DRAWER_JS.includes("按你的「剩下的都自动执行」"), "autoRest 必须说清这一条属于你的授权范围");
  assert.ok(DRAWER_JS.includes("问过你"), "confirm 分支必须说「问过你」");
  // 内部字段名不许出现在**真代码**里（注释里的说明不算）。
  for (const internal of ["tier", "guardOk", "aligned"]) {
    assert.equal(
      new RegExp(`["\`]${internal}[="\`]|\\$\\{[^}]*\\b${internal}\\b`).test(DRAWER_CODE),
      false,
      `文案里不许出现内部字段名 ${internal}`,
    );
  }
});

test("需求10：reason 为空时如实说「没有记录」，不许编理由", () => {
  assert.ok(DRAWER_JS.includes("没有记录理由"), "auto 且无 reason → 「没有记录理由」");
  assert.ok(DRAWER_JS.includes("没记录原因"), "confirm 且无 reason → 「没记录原因」");
  // 只有 decision=auto 才能说「自己放行」；非空才拼理由。
  assert.match(
    DRAWER_CODE,
    /if \(view\.decision === "auto"\) \{\s*\n\s*return why \? `AI 自己放行了：\$\{why\}` : "AI 自己放行了，但没有记录理由";/,
    "decision=auto 且 reason 非空才拼理由，空了就如实说没有",
  );
});

/* ---------------------------------------------------- 3. forcedBy / autoRest 分支 */

test("需求10：forcedBy=autoRest 有自己的分支（不是靠 reason 文案里恰好有那句话）", () => {
  const headline = bodyOf(DRAWER_JS, "function reviewHeadline(review) {", "\n}\n");
  assert.match(headline, /view\.forcedBy === "autoRest"/, "必须显式判 forcedBy，不许靠 reason 字符串匹配");
  // 顺序：confirm 优先，其次 autoRest，最后才是「AI 自己判的」。
  assert.ok(
    headline.indexOf('view.decision === "confirm"') < headline.indexOf('view.forcedBy === "autoRest"'),
    "先判 confirm 再判 autoRest（问过你的那一支不许被授权文案盖掉）",
  );
});

test("需求10：toReviewView 把 step.review 的 reason 归一成「为什么」（没有凭空造 confirmWhy）", () => {
  const view = bodyOf(DRAWER_JS, "function toReviewView(source) {", "\n}\n");
  assert.ok(view.includes("input.reason"), "step.review 的「为什么」来自 reason");
  assert.match(
    view,
    /const confirmWhy = pickStr\(input\.confirmWhy\) \|\| reason \|\| pickStr\(input\.reviewReason\);/,
    "confirmWhy 只做归一化（确认卡的 confirmWhy 原样保留，step.review 用 reason 顶上来）",
  );
});

/* ---------------------------------------------------- 4. 放大层 */

test("需求10：buildToolCard 的 zoomNodes 里有审阅（放大能看全文）", () => {
  const tool = bodyOf(DRAWER_CODE, "function buildToolCard(step, snapshot, index) {", "function dotTone(status) {");
  assert.ok(tool.includes("zoomNodes.push(buildStepReviewZoom(step.review))"), "有 step.review 时必须铺进放大层");
  // 「没有可展开的内容」那句兜底要把 command/why/diff/output/userText/review 全算进去：
  // 改文件步骤的 command 是空字符串（内容在 editPath / diff 里），只判 command 会误报。
  assert.match(
    tool,
    /!step\.command && !step\.why && !step\.diff && !step\.output && !step\.userText && !step\.review/,
    "兜底空文案的条件必须把 command/why/diff/output/userText/review 全算上（改文件步骤 command 为空，漏判 diff 会误报「没有可展开的内容」）",
  );
  // 放大层给全文：为什么 + 影响 + 依据 + 模型名。
  const zoom = bodyOf(DRAWER_CODE, "function buildStepReviewZoom(review) {", "\n  }\n");
  for (const piece of ["为什么没问你", "为什么问你", "TIP_TITLE_EFFECT", "审阅判断", "审核 AI"]) {
    assert.ok(zoom.includes(piece), `放大层缺少「${piece}」`);
  }
});

test("需求10：确认卡的放大层补上了「审核 AI：<model>」", () => {
  const approval = bodyOf(DRAWER_CODE, "function buildApprovalCard(approval) {", "function buildReasoningBlock(turn, index) {");
  assert.match(approval, /`审核 AI：\$\{approval\.reviewModel\}`/, "确认卡放大层漏了审阅模型名");
});

/* ---------------------------------------------------- 5. 真实调用（纯函数） */

test("需求10：reviewHeadline 对四种真实输入给出对的话（真跑）", async () => {
  const { reviewHeadline, reviewDecisionText } = await import("../../app/ui/ai-drawer.js");
  assert.equal(
    reviewHeadline({ decision: "auto", reason: "读取操作，不写盘", risk: "safe" }),
    "AI 自己放行了：读取操作，不写盘",
    "自动放行要说为什么没问你",
  );
  assert.equal(
    reviewHeadline({ decision: "auto", reason: "用户已选择剩下的都自动执行", forcedBy: "autoRest", risk: "caution" }),
    "按你的「剩下的都自动执行」，放行了这一条",
    "autoRest 不许把用户自己点过的授权说成 AI 的判断",
  );
  assert.equal(
    reviewHeadline({ decision: "auto", reason: null }),
    "AI 自己放行了，但没有记录理由",
    "没有理由就如实说没有，不许编",
  );
  assert.equal(
    reviewHeadline({ decision: "confirm", reason: "" }),
    "问过你，但没记录原因",
    "confirm 且没原因也要如实说",
  );
  assert.equal(
    reviewHeadline({ decision: "confirm", reason: "删除整个目录，不可恢复" }),
    "问过你：删除整个目录，不可恢复",
    "confirm 要说问过你 + 原因",
  );
  // 放大层用的完整判定的中文说明（同样不许暴露内部字段）。
  assert.equal(reviewDecisionText({ decision: "auto" }), "AI 自己放行，没问你");
  assert.equal(reviewDecisionText({ decision: "confirm" }), "问过你才执行（没有自动放行）");
  assert.match(reviewDecisionText({ decision: "auto", forcedBy: "autoRest" }), /属于「剩下的都自动执行」的范围/);
  // decision 缺失：说不知道，不许猜。
  assert.equal(reviewDecisionText({}), "没记录是自动放行还是问过你");
});

test("需求10：reviewHeadline 对垃圾输入不抛（老会话缺字段）", async () => {
  const { reviewHeadline, toReviewView } = await import("../../app/ui/ai-drawer.js");
  for (const input of [undefined, null, {}, { reason: 42 }, { decision: "weird" }, "garbage"]) {
    const line = reviewHeadline(input);
    assert.equal(typeof line, "string");
    assert.ok(line.length > 0, `reviewHeadline(${JSON.stringify(input)}) 必须给一句人话`);
    // decision 缺失时**不许猜**成「AI 自己放行」—— 猜错等于把「问过你」说成「没问你」。
    assert.equal(
      /自己放行/.test(line),
      false,
      `没有 decision 时不许猜成自动放行，实际：${line}`,
    );
    assert.match(line, /没记全|没记录/, "缺字段就如实说没记全");
    const view = toReviewView(input);
    assert.equal(view.risk, null, "认不出的 risk 一律 null（四态角标走 none）");
  }
});

/* ---------------------------------------------------- 6. 样式 */

test("需求10：审阅行有样式，自动放行明显但不用危险色", () => {
  const stripped = COMPONENTS_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  const autoBlock = /\.step-review-auto\s*\{([^}]*)\}/.exec(stripped);
  assert.ok(autoBlock, "缺少 .step-review-auto 规则");
  assert.match(autoBlock[1], /var\(--term-accent-soft\)/, "自动放行用自己的淡底色（--term-accent-soft）");
  assert.match(autoBlock[1], /var\(--term-accent\)/, "自动放行左侧竖线用强调色");
  assert.equal(
    /--term-danger/.test(autoBlock[1]),
    false,
    "自动放行不是危险事，不许用红色",
  );

  const confirmBlock = /\.step-review-confirm\s*\{([^}]*)\}/.exec(stripped);
  assert.ok(confirmBlock, "缺少 .step-review-confirm 规则");
  assert.match(confirmBlock[1], /var\(--term-warn\)/, "问过用户的那一支与确认卡同色系");

  // 新段不许出现颜色字面量（本仓规矩）。
  const start = COMPONENTS_CSS.indexOf(" * 已执行步骤的审阅结论（0.4.0 需求 10");
  assert.ok(start > 0, "缺少「已执行步骤的审阅结论」段头");
  const end = COMPONENTS_CSS.indexOf(" * 气泡列（0.4.0 需求 4/5", start);
  assert.ok(end > start, "新段必须插在气泡列段之前");
  const section = COMPONENTS_CSS.slice(start, end);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(section), false, "新段不许写死十六进制颜色");
  assert.equal(/\brgba?\(/.test(section), false, "新段不许写死 rgb()/rgba()");
});

test("需求10：确认卡的角标定位没被新规则盖掉（下拉里限定 .step-review）", () => {
  const stripped = COMPONENTS_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  // 确认卡的角标仍然是 absolute 右下角 —— 新加的那条只许限定在 .step-review 里。
  assert.match(
    stripped,
    /\[data-role="agent-approval"\] \[data-role="approval-review"\] \{\s*position:\s*absolute;/,
    "确认卡的角标必须还是 absolute 定位",
  );
  assert.match(
    stripped,
    /\.step-review \[data-role="approval-review"\] \{\s*position:\s*relative;/,
    "步骤行里的角标归位规则必须限定 .step-review（否则会撞确认卡）",
  );
});

test("需求10：有审阅的卡片不被 overflow:hidden 裁掉角标说明（老卡片不受影响）", () => {
  const stripped = COMPONENTS_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  // `.tool`（[data-role="agent-step"]）原本是 overflow:hidden —— 四态角标的 tooltip
  // 向上弹出 254px 高，会被整块裁掉。只在有 review 的卡片上放开。
  assert.match(
    stripped,
    /\[data-role="agent-step"\]\[data-has-review="true"\] \{\s*overflow:\s*visible;/,
    "有审阅的卡片必须 overflow:visible，否则 hover 看不到 tooltip",
  );
  assert.match(
    DRAWER_CODE,
    /\.\.\.\(step\.review \? \{ "data-has-review": "true" \} : \{\}\)/,
    "data-has-review 只在有 review 时挂（老会话布局一个像素不变）",
  );
});

/* ---------------------------------------------------- 6. b10fix 缺陷 3：端到端一句 */

// 缺陷 3 的链路要一路走通：agent.mjs 的 edit 路径写 review.forcedBy = "autoRest"
// → 落盘 review 带 forcedBy → restoreSession 透传 → 抽屉 reviewHeadline 说对你的授权。
// 这里钉的是最后那一跳：给定服务端真正会给出的输入，文案必须是「按你的…」而不是
// 「AI 自己放行了：用户已选择剩下的都自动执行」（后者自相矛盾）。
test("b10fix：edit 路径 autoRest 的 review 一路到文案 —— 说成「按你的」而不是「AI 自己放行」", async () => {
  const { reviewHeadline, reviewDecisionText } = await import("../../app/ui/ai-drawer.js");
  const review = { decision: "auto", reason: "用户已选择剩下的都自动执行", forcedBy: "autoRest", tier: "edit-auto" };
  assert.equal(
    reviewHeadline(review),
    "按你的「剩下的都自动执行」，放行了这一条",
    "带 forcedBy=autoRest 时必须说成用户自己的授权范围",
  );
  assert.equal(
    reviewHeadline(review).includes("AI 自己放行"),
    false,
    "带 forcedBy=autoRest 时不许说是 AI 自己放行的（那是用户点过的授权）",
  );
  assert.match(reviewDecisionText(review), /属于「剩下的都自动执行」的范围/, "放大层也要说清属于那个授权范围");

  // 反证：同样的 reason 但**没有** forcedBy（就是缺陷 3 的旧行为）会掉进错误分支 ——
  // 这条断言是缺陷 3 的「回归探针」，agent.mjs 里少了那一行它就会在这里说错话。
  assert.equal(
    reviewHeadline({ decision: "auto", reason: "用户已选择剩下的都自动执行" }),
    "AI 自己放行了：用户已选择剩下的都自动执行",
    "缺 forcedBy 时会说成 AI 自己放行（这正是缺陷 3 的症状，agent.mjs 必须写 forcedBy）",
  );

  // 结构约束：edit 路径那段必须写 forcedBy（与命令路径的 reviewRecord.forcedBy 各一处）。
  const agentJs = await read("src/ai/agent.mjs");
  const hits = agentJs.split("\n").filter((line) => line.includes('forcedBy = "autoRest"')).length;
  assert.equal(hits, 2, `agent.mjs 里 forcedBy = "autoRest" 必须出现 2 次（命令路径 + edit 路径），实际 ${hits}`);
});

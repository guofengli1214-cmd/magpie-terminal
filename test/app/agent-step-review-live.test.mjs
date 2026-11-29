// 0.4.0 需求 10 的「实时路径」一半（b9fix 补）：审阅结论必须随 agent.step 帧一起到前端。
//
// 真机走查抓到的缺口：落盘侧早就齐全（step.review 写进会话文件、restoreSession 读得回来），
// 但实时帧一个 review 字段都不带，于是任务**刚跑完**时抽屉里的卡片没有审阅行，
// 必须切会话 / 刷新才看得到。用户要的是「执行完就保留、点开就能看」。
//
// 为什么这里用「读源码 + 正则」而不是行为单测：帧的 12 处 emit 分散在 run_command /
// edit_file 两个工具的六种状态分支里，要逐个分支驱动需要伪造审批、停止、写盘失败、
// 执行失败等一大堆环境；真正把它们钉住的是「每一处 emit 都带 review」这条结构约束。
// 行为侧的证据在 test/ai/agent.test.mjs（真跑自动放行 / 要确认两条路径）与
// test/ai/agent-store.test.mjs（onStep 透传 + 不被后续帧抹掉）里。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");

async function read(rel) {
  // Windows 上 core.autocrlf=true 的检出会把源文件写成 CRLF；统一成 \n 再逐行扫。
  const text = await readFile(path.join(REPO, rel), "utf8");
  return text.replace(/\r\n/g, "\n");
}

const AGENT_MJS = await read("src/ai/agent.mjs");
const STORE_JS = await read("app/core/agent-store.js");
const AGENT_LINES = AGENT_MJS.split("\n");

/** 取某个函数体（按「函数定义 → 下一个同级函数定义」切）。 */
function bodyOf(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start > 0, `找不到 ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `找不到 ${startMarker} 的结束标记 ${endMarker}`);
  return source.slice(start, end);
}

/* -------------------------------------- 1. 帧的 12 处 emit 全都带 review */

test("需求10：agent.step 帧一共 12 处 emit（run_command 6 + edit_file 6）", () => {
  const count = AGENT_LINES.filter((line) => line.includes('type: "agent.step"')).length;
  assert.equal(
    count,
    12,
    `agent.step 应该有 12 处 emit（run_command 的 running/awaiting/skipped/denied/failed/done + edit_file 同一套），实际 ${count}`,
  );
});

test("需求10：12 处 agent.step 每一处之后 25 行内都带 review", () => {
  const hits = [];
  AGENT_LINES.forEach((line, index) => {
    if (line.includes('type: "agent.step"')) hits.push(index);
  });
  assert.equal(hits.length, 12, `应该找到 12 处 agent.step，实际 ${hits.length}`);

  const missing = [];
  hits.forEach((lineIndex, nth) => {
    // 窗口含 emit 那一行本身（有一处是单行 emit，review 就写在同一行）。
    const window = AGENT_LINES.slice(lineIndex, lineIndex + 25).join("\n");
    if (!/\breview\b/.test(window)) missing.push(`第 ${nth + 1} 处（第 ${lineIndex + 1} 行）`);
  });
  assert.deepEqual(
    missing,
    [],
    `这些 agent.step 之后 25 行内没有 review，实时帧会丢审阅结论：${missing.join("、")}`,
  );
});

test("需求10：run_command 与 edit_file 两个工具各自的 emit 数量对得上（各 6 处）", () => {
  // 按工具切段：从两个工具的定义点切（tools: { run_command: ... } 那是挂载处，不是定义）。
  const toolsAt = AGENT_MJS.indexOf("const runCommandTool = tool({");
  const editAt = AGENT_MJS.indexOf("const editFileTool = tool({");
  assert.ok(toolsAt > 0, "找不到 run_command 工具定义");
  assert.ok(editAt > toolsAt, "找不到 edit_file 工具定义");
  const runCmd = AGENT_MJS.slice(toolsAt, editAt);
  const editFile = AGENT_MJS.slice(editAt);
  const countIn = (text) => text.split('type: "agent.step"').length - 1;
  assert.equal(countIn(runCmd), 6, `run_command 里应该 6 处 agent.step，实际 ${countIn(runCmd)}`);
  assert.equal(countIn(editFile), 6, `edit_file 里应该 6 处 agent.step，实际 ${countIn(editFile)}`);
});

/* -------------------------------------- 2. 前端 onStep 条件透传 */

test("需求10：onStep 条件透传 frame.review（老服务端 / 缺字段的帧不覆盖）", () => {
  const onStep = bodyOf(STORE_JS, "onStep(frame) {", "onReview(frame) {");
  assert.ok(
    onStep.includes("frame.review && typeof frame.review === \"object\""),
    "必须判 frame.review 是对象才透传（老服务端没这个字段）",
  );
  assert.ok(
    onStep.includes("? { review: frame.review } : {}"),
    "写法要与 kind / editPath / diff 一致：条件展开，缺字段时一个键都不加",
  );
});

test("需求10：onStep 里「这里故意不接 review」的旧注释已经删掉", () => {
  const onStep = bodyOf(STORE_JS, "onStep(frame) {", "onReview(frame) {");
  assert.equal(
    onStep.includes("这里故意不接 review"),
    false,
    "协议已经改了（帧上带 review），那句「走落盘、实时帧永远是空的」已经不成立",
  );
});

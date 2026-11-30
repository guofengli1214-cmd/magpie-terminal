// 0.5.0 F3：整页刷新恢复 + 轮次号落位的锁定测试。
//
// 两个用户实测缺陷：
//
// A. 整页刷新后，正在跑的 AI 任务被判成「已完成」。
//    链路：刷新 → agent.store 空 → currentServerSessionId() 返 null → open 时一个
//    agent.attach 都不发 → focusTerminalSession → restoreSessionIfNeeded →
//    restoreSession 走「按磁盘重建」→ isLiveSession 恒假 → 必判 done。
//    服务端磁盘只有 open|stopped，open 是唯一可用的「可能还在跑」信号。
// B. 轮次号错乱（0.4.0 的 N1/N2）。服务端 0.5.0 起给 agent.text / agent.reasoning /
//    agent.done / agent.error 四帧补了 round，前端必须按 round 落位，不再一律 lastTurn。
//
// 写法照 test/ai/agent-store.test.mjs 的 store 构造法（纯状态机，不碰 DOM）
// + test/app/agent-attach-wiring.test.mjs 的源码级断言法（装配层只有真浏览器能断线重连）。

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import createAgentStore, { draftKey } from "../../app/core/agent-store.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");

async function read(rel) {
  // Windows 上 core.autocrlf=true 的检出会把源文件写成 CRLF，精确 indexOf 会恒为 -1。
  const text = await readFile(path.join(REPO, rel), "utf8");
  return text.replace(/\r\n/g, "\n");
}

const APP_JS = await read("app/app.js");
const STORE_JS = await read("app/core/agent-store.js");

/** 去掉注释行，只在真代码里断言（不匹配说明文字）。 */
const code = (source) =>
  source
    .split(/\r?\n/)
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");

const APP_CODE = code(APP_JS);
const STORE_CODE = code(STORE_JS);

function makeStore() {
  const store = createAgentStore();
  return store;
}

/** 一条已落盘、绑在本机终端上的会话（restoreSession 的真实入口）。 */
function boundStore(id, terminalId) {
  const store = makeStore();
  store.setSessionsList([{ id, terminalId, title: "T", updatedAt: 1, messageCount: 1, status: "open" }]);
  store.focusTerminal(terminalId, { shell: "bash" });
  store.selectSession(id);
  return store;
}

/* ---------------------------------------------------- 1. beginRun 的轮次号 */

test("轮次号：beginRun 在 turns 里已有 round 3 时给 4（不是 2）", () => {
  const store = makeStore();
  store.focusTerminal("pty-a", { shell: "bash" });
  // 模拟 trimSession 之后的现场：只剩第 3 轮（前两轮被裁掉了），turns.length === 1。
  store.onState({ sessionId: null, requestId: "r3", taskId: "t3", round: 3, status: "running", steps: 1 });
  store.onDone({ requestId: "r3", taskId: "t3", round: 3, text: "第三答", steps: 1, stopped: false });
  const before = store.getSnapshot();
  assert.deepEqual(before.turns.map((turn) => turn.round), [3], "前置：本地只剩第 3 轮");

  store.beginRun({ requestId: "r4", question: "第四问" });
  const after = store.getSnapshot();
  assert.deepEqual(
    after.turns.map((turn) => turn.round),
    [3, 4],
    "新轮次号必须是 max(已有 round)+1 = 4（旧写法 turns.length+1 会给出 2，与磁盘撞号）",
  );
  assert.equal(after.turns[1].question, "第四问");
});

/* ---------------------------------------------------- 2/3. 帧按 round 落位 */

test("轮次号：onText 带 round 2 的帧落进 round 2 那一轮，不是最后一轮", () => {
  const store = makeStore();
  store.focusTerminal("pty-a", { shell: "bash" });
  store.selectSession("s-1");
  // 三轮都已存在（刷新后由 restore 建出来，此时末轮是第 3 轮）。
  store.restoreSession("s-1", {
    id: "s-1",
    terminalId: "pty-a",
    status: "stopped",
    messages: [
      { role: "user", text: "第一问", round: 1 },
      { role: "user", text: "第二问", round: 2 },
      { role: "user", text: "第三问", round: 3 },
    ],
    steps: [],
  });
  assert.deepEqual(store.getSnapshot().turns.map((turn) => turn.round), [1, 2, 3], "前置：三轮都在");

  store.onText({ requestId: "r1", sessionId: "s-1", round: 2, text: "第二轮的增量" });
  const turns = store.getSnapshot().turns;
  assert.equal(turns[1].round, 2);
  assert.equal(turns[1].streamText, "第二轮的增量", "文本必须落进 round 2，不许挂到末轮（round 3）");
  assert.equal(turns[2].streamText, "", "末轮不许被写脏");
});

test("轮次号：onDone 带 round 1 时总结写进 round 1", () => {
  const store = makeStore();
  store.focusTerminal("pty-a", { shell: "bash" });
  store.selectSession("s-1");
  store.restoreSession("s-1", {
    id: "s-1",
    terminalId: "pty-a",
    status: "stopped",
    messages: [
      { role: "user", text: "第一问", round: 1 },
      { role: "user", text: "第二问", round: 2 },
    ],
    steps: [],
  });

  store.onDone({ requestId: "r1", sessionId: "s-1", round: 1, text: "第一答", steps: 1, stopped: false });
  const turns = store.getSnapshot().turns;
  assert.equal(turns[0].round, 1);
  assert.equal(turns[0].summary, "第一答", "总结必须写进 round 1（旧写法一律写末轮 → 落到 round 2）");
  assert.equal(turns[1].summary, "", "末轮（round 2）不许被写脏");
});

/* ------------------------------------------- 4/5. restoreSession 不再盲判 done */

test("刷新恢复：磁盘 status=open 且无 awaiting → running 且 awaitingAttach=true", () => {
  const store = boundStore("S-OPEN", "pty-open");
  // 刷新后内存是空的：restoreSession 走「按磁盘重建」那条路。
  store.restoreSession("S-OPEN", {
    id: "S-OPEN",
    terminalId: "pty-open",
    status: "open",
    messages: [{ role: "user", text: "帮我构建", round: 1 }],
    steps: [{ stepId: "k1", command: "npm run build", status: "running", round: 1 }],
  });
  const snapshot = store.getSnapshot();
  assert.equal(snapshot.status, "running", "磁盘 open = 可能还在跑，先按在跑显示（以前必判 done）");
  const view = snapshot.sessions.find((item) => item.id === "S-OPEN");
  assert.ok(view, "会话必须在快照的 sessions 里（app.js 靠它决定要不要补发 attach）");
  assert.equal(view.awaitingAttach, true, "要标记「等 agent.attach 的回应」");
});

test("刷新恢复：磁盘 status=stopped → status=stopped 且 awaitingAttach 不为 true", () => {
  const store = boundStore("S-STOP", "pty-stop");
  store.restoreSession("S-STOP", {
    id: "S-STOP",
    terminalId: "pty-stop",
    status: "stopped",
    messages: [{ role: "user", text: "跑完了", round: 1 }],
    steps: [{ stepId: "k1", command: "ls", status: "done", round: 1 }],
  });
  const snapshot = store.getSnapshot();
  assert.equal(snapshot.status, "stopped", "磁盘 stopped 就是终态，不许显示成在跑");
  const view = snapshot.sessions.find((item) => item.id === "S-STOP");
  assert.notEqual(view.awaitingAttach, true, "stopped 不需要等 attach，也不许发 attach");
  assert.equal(view.awaitingAttach, false);
});

/* ---------------------------------------------------- 6. applyAttachResult */

test("刷新恢复：applyAttachResult(\"gone\") 把 running / awaiting 收尾成 done 并清 pendingApprovals", () => {
  // 6a. running → done
  const running = makeStore();
  running.focusTerminal("pty-a", { shell: "bash" });
  running.selectSession("s-run");
  running.restoreSession("s-run", {
    id: "s-run",
    terminalId: "pty-a",
    status: "open",
    messages: [{ role: "user", text: "构建", round: 1 }],
    steps: [{ stepId: "k1", command: "npm run build", status: "running", round: 1 }],
  });
  assert.equal(running.getSnapshot().status, "running", "前置：磁盘 open → 先按在跑显示");
  const handled = running.applyAttachResult("s-run", "gone");
  assert.equal(handled, true, "running → done 属于真收尾，返回 true");
  const afterRun = running.getSnapshot();
  assert.equal(afterRun.status, "done", "服务端说没有在跑的任务 → 磁盘那条 open 是残留，收尾成 done");
  assert.equal(afterRun.steps.find((step) => step.stepId === "k1").status, "done", "未完成的步骤要收尾");
  assert.equal(afterRun.sessions.find((item) => item.id === "s-run").awaitingAttach, false, "标记要清掉");

  // 6b. awaiting → done，且 pendingApprovals 被清空
  const awaiting = makeStore();
  awaiting.focusTerminal("pty-b", { shell: "bash" });
  awaiting.selectSession("s-await");
  awaiting.restoreSession("s-await", {
    id: "s-await",
    terminalId: "pty-b",
    status: "open",
    messages: [{ role: "user", text: "删目录", round: 1 }],
    steps: [{ stepId: "x1", command: "rm -rf old", status: "awaiting", round: 1 }],
  });
  assert.equal(awaiting.getSnapshot().status, "awaiting", "前置：磁盘里有 awaiting 步骤");
  awaiting.applyAttachResult("s-await", "gone");
  const afterAwait = awaiting.getSnapshot();
  assert.equal(afterAwait.status, "done");
  assert.equal(afterAwait.pendingApprovals.length, 0, "残留的待确认必须清掉（否则卡片永远挂着点不动）");
  assert.equal(afterAwait.sessionPending.length, 0);
});

/* ---------------------------------------------------- 7. onState 凭空建会话 */

test("刷新恢复：onState 在 sessions 里没有该 id 时会建会话", () => {
  const store = makeStore();
  // 刷新后 store 完全是空的：连当前会话都没有。
  assert.deepEqual(store.getSnapshot().sessions, [], "前置：store 是空的");
  const result = store.onState({
    sessionId: "s-ghost",
    requestId: "r-ghost",
    taskId: "t-ghost",
    round: 2,
    status: "running",
    steps: 3,
    streaming: "还在跑…",
  });
  assert.deepEqual(result, { adopted: true, reason: "ok" }, "快照不许被丢掉（否则界面显示没有在跑的任务）");
  const snapshot = store.getSnapshot();
  assert.equal(snapshot.status, "running");
  const view = snapshot.sessions.find((item) => item.id === "s-ghost");
  assert.ok(view, "凭空建出来的会话必须能在快照的 sessions 里查到");
  assert.equal(view.awaitingAttach, false, "agent.state 已到 = attach 的疑问解除");
  assert.equal(store.getSnapshot().turns[0].round, 2, "轮次号对齐服务端");
});

/* ------------------------------------------- 8/9. 源码级接线契约 */

test("源码契约：app.js 有 AI_LAST_SESSION_KEY / recallAiSession / sendAgentAttach / pendingAttachIds", () => {
  for (const needle of ["AI_LAST_SESSION_KEY", "recallAiSession", "sendAgentAttach", "pendingAttachIds"]) {
    assert.ok(APP_CODE.includes(needle), `app.js 缺少 ${needle}`);
  }
  // agent.attach 的 wsClient.send 只许出现在 sendAgentAttach 内（open 分支与
  // restoreSessionIfNeeded 必须共用同一处登记，否则「已发过 / 等回应」会各说各话）。
  const attachAt = APP_CODE.indexOf('type: "agent.attach"');
  assert.notEqual(attachAt, -1, 'app.js 里找不到 type: "agent.attach"');
  const fnAt = APP_CODE.indexOf("function sendAgentAttach(");
  assert.notEqual(fnAt, -1, "app.js 缺少 function sendAgentAttach(");
  assert.ok(attachAt > fnAt, "agent.attach 的发送必须在 sendAgentAttach 里面（不许在别处另发一份）");
  // sendAgentAttach 的整个函数体里要有这一次发送，且它到下一个顶层 function 之前没有第二处。
  const rest = APP_CODE.slice(fnAt);
  const nextTop = rest.indexOf("\nfunction ", 1);
  const body = nextTop === -1 ? rest : rest.slice(0, nextTop);
  assert.equal(
    [...body.matchAll(/type:\s*"agent\.attach"/g)].length,
    1,
    "sendAgentAttach 里恰好一处 agent.attach",
  );
  assert.ok(body.includes("wsClient.send("), "必须真的把帧发出去");
  assert.ok(body.includes("aiAttachWait"), "要登记超时（没回应就按 gone 收尾）");
  assert.ok(body.includes("resumePendingAgentAttach"), "要登记「已发过」，否则每次 open 都重发");
  // 超时兜底要落在 applyAttachResult(\"gone\") 上。
  assert.ok(APP_CODE.includes('applyAttachResult(id, "gone")'), "超时兜底必须调 applyAttachResult(id, \"gone\")");
});

test("源码契约：agent-store.js 的 onText / onReasoning / onDone 都按 turnForRound 落位", () => {
  const bodyOf = (startMarker, endMarker) => {
    const start = STORE_CODE.indexOf(startMarker);
    assert.notEqual(start, -1, `找不到 ${startMarker}`);
    const end = STORE_CODE.indexOf(endMarker, start + startMarker.length);
    assert.notEqual(end, -1, `找不到 ${startMarker} 的结束标记 ${endMarker}`);
    return STORE_CODE.slice(start, end);
  };
  const onText = bodyOf("onText(frame) {", "onReasoning(frame) {");
  const onReasoning = bodyOf("onReasoning(frame) {", "onDone(frame) {");
  const onDone = bodyOf("onDone(frame) {", "onError(frame) {");
  for (const [name, body] of [["onText", onText], ["onReasoning", onReasoning], ["onDone", onDone]]) {
    assert.ok(body.includes("turnForRound("), `${name} 必须用 turnForRound(frame.round) 落位（不许一律 lastTurn）`);
    assert.ok(body.includes("frameRound(frame)"), `${name} 必须先用 frameRound 判帧里有没有 round`);
  }
  // turnForRound 的定义本体也要在（AC2 的 4 处：定义 1 + 三处消费）。
  assert.ok(STORE_CODE.includes("function turnForRound(session, round) {"), "缺少 turnForRound 的定义");
  // 待定 attach 的收尾方法必须导出。
  assert.ok(STORE_CODE.includes("applyAttachResult(sessionId, kind) {"), "missing applyAttachResult(sessionId, kind)");
  // awaitingAttach 只活在内存里：不许出现在任何落盘/快照以外的字段赋值里由服务端回填。
  assert.equal(/full\.awaitingAttach/.test(STORE_CODE), false, "awaitingAttach 是本地字段，不许从磁盘读");
});

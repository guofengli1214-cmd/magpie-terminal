// 标签短名（TASK-V4-F 遗留小修，V4-H §8 附带修）与 AI 会话前端 store 的行为锁。
//
// 这两块都不碰 DOM：tab-bar 的 shellShortName 是纯函数，
// agent-store 是纯状态机（Map + 订阅，不读 document）。

import test from "node:test";
import assert from "node:assert/strict";
import { shellShortName } from "../../app/ui/tab-bar.js";
import createAgentStore, { draftKey } from "../../app/core/agent-store.js";

// ---------------------------------------------------------------- titleFor

test("PowerShell 5 与 PowerShell 7 必须能区分（以前都是 PowerShell）", () => {
  const five = shellShortName("PowerShell 5");
  const seven = shellShortName("PowerShell 7");
  assert.notEqual(five, seven, `PS5=${five} PS7=${seven} 必须不同`);
  assert.match(five, /5|PS5/);
  assert.match(seven, /7|PS7/);
});

test("带完整版本号的 shell 名也能区分", () => {
  assert.equal(shellShortName("PowerShell 5 5.1.22621.6133"), "PS5");
  assert.equal(shellShortName("PowerShell 7 7.7.0"), "PS7");
});

test("bash 保持 bash（含 git bash 的版本号尾巴）", () => {
  assert.equal(shellShortName("bash"), "bash");
  assert.equal(shellShortName("bash 5.2.37"), "bash");
  assert.equal(shellShortName("Bash 5.2"), "bash");
});

test("其它 shell 不做猜测：带版本的去版本号，不带的原样", () => {
  assert.equal(shellShortName("zsh 5.9"), "zsh");
  assert.equal(shellShortName("fish"), "fish");
  assert.equal(shellShortName("pwsh 7"), "pwsh");
});

test("空 / 非字符串回落 shell", () => {
  assert.equal(shellShortName(""), "shell");
  assert.equal(shellShortName(null), "shell");
  assert.equal(shellShortName(undefined), "shell");
});

// ---------------------------------------------------------------- agent-store

function makeStore() {
  const store = createAgentStore();
  const seen = [];
  store.subscribe((snapshot) => seen.push(snapshot));
  return { store, seen };
}

function local(store, terminalId) {
  return store.focusTerminal(terminalId, { terminalKind: "local", shell: "bash 5.2.37" });
}

test("focusTerminal：没有会话时给一个草稿（key 前缀 draft:）", () => {
  const { store } = makeStore();
  const key = local(store, "pty-a");
  assert.equal(key, draftKey("pty-a"));
  const snapshot = store.getSnapshot();
  assert.equal(snapshot.currentSessionId, key);
  assert.equal(snapshot.currentTerminalId, "pty-a");
  assert.equal(snapshot.turns.length, 0);
  assert.equal(snapshot.status, "idle");
});

test("setSessionsList：草稿就地并到该终端最近的已落会话（刷新后能看到历史）", () => {
  const { store } = makeStore();
  local(store, "pty-a");
  store.setSessionsList([
    { id: "s-1", terminalId: "pty-a", terminalKind: "local", shell: "bash 5.2.37", title: "旧会话", messageCount: 4 },
  ]);
  assert.equal(store.getSnapshot().currentSessionId, "s-1");
});

test("focusTerminal：切终端 → 会话跟着切；切回来还是原来那个", () => {
  const { store } = makeStore();
  const a = local(store, "pty-a");
  const b = local(store, "pty-b");
  assert.notEqual(a, b);
  assert.equal(store.getSnapshot().currentSessionId, b);
  local(store, "pty-a");
  assert.equal(store.getSnapshot().currentSessionId, a);
});

test("两轮：beginRun 开新轮，agent.step 落在最新一轮，agent.done 写总结", () => {
  const { store } = makeStore();
  local(store, "pty-a");
  store.beginRun({ requestId: "r1", question: "第一问" });
  store.onStart({ requestId: "r1", taskId: "t1", sessionId: "s-real", round: 1 });
  assert.equal(store.getSnapshot().currentSessionId, "s-real", "草稿升级成真实 id");
  store.onStep({
    requestId: "r1",
    taskId: "t1",
    sessionId: "s-real",
    stepId: "st1",
    index: 1,
    kind: "command",
    status: "done",
    command: "ls",
    output: "a.txt",
    exitCode: 0,
    durationMs: 12,
  });
  store.onDone({ requestId: "r1", taskId: "t1", sessionId: "s-real", text: "第一答", steps: 1, stopped: false });

  const first = store.getSnapshot();
  assert.equal(first.turns.length, 1);
  assert.equal(first.turns[0].question, "第一问");
  assert.equal(first.turns[0].summary, "第一答");
  assert.equal(first.turns[0].steps.length, 1);
  assert.equal(first.status, "done");

  store.beginRun({ requestId: "r2", question: "第二问" });
  store.onStart({ requestId: "r2", taskId: "t2", sessionId: "s-real", round: 2 });
  store.onDone({ requestId: "r2", taskId: "t2", sessionId: "s-real", text: "第二答", steps: 0, stopped: false });
  const second = store.getSnapshot();
  assert.equal(second.turns.length, 2, "第二轮不能把第一轮吃掉");
  assert.equal(second.turns[0].summary, "第一答");
  assert.equal(second.turns[1].summary, "第二答");
});

test("onApproval：审阅四字段（risk / effect / confirmWhy / reversible）进 pendingApprovals", () => {
  const { store } = makeStore();
  local(store, "pty-a");
  store.beginRun({ requestId: "r1", question: "q" });
  store.onStart({ requestId: "r1", taskId: "t1", sessionId: "s-1", round: 1 });
  store.onStep({
    requestId: "r1",
    taskId: "t1",
    sessionId: "s-1",
    stepId: "st1",
    index: 1,
    kind: "command",
    status: "awaiting",
    command: "mkdir a",
  });
  store.onApproval({
    requestId: "r1",
    taskId: "t1",
    sessionId: "s-1",
    stepId: "st1",
    approvalId: "a1",
    command: "mkdir a",
    why: "建目录",
    risk: "caution",
    effect: "会新建一个空目录 a",
    confirmWhy: "写盘操作，要你点头",
    reversible: true,
    reviewModel: "m/x",
  });
  const snapshot = store.getSnapshot();
  assert.equal(snapshot.pendingApprovals.length, 1);
  const item = snapshot.pendingApprovals[0];
  assert.equal(item.risk, "caution");
  assert.equal(item.effect, "会新建一个空目录 a");
  assert.equal(item.confirmWhy, "写盘操作，要你点头");
  assert.equal(item.reversible, true);
  assert.equal(snapshot.status, "awaiting");
});

test("onApproval：risk=null（审阅不可用）也保留，前端据此画灰色角标", () => {
  const { store } = makeStore();
  local(store, "pty-a");
  store.beginRun({ requestId: "r1", question: "q" });
  store.onStart({ requestId: "r1", taskId: "t1", sessionId: "s-1", round: 1 });
  store.onApproval({
    requestId: "r1",
    taskId: "t1",
    sessionId: "s-1",
    stepId: "st1",
    approvalId: "a1",
    command: "rm x",
    risk: null,
    effect: null,
    confirmWhy: null,
    reversible: null,
  });
  const item = store.getSnapshot().pendingApprovals[0];
  assert.equal(item.risk, null);
  assert.equal(item.effect, null);
  assert.equal(item.confirmWhy, null);
  assert.equal(item.reversible, null);
});

test("跨会话的待确认在快照里是并集（把手角标要看到别的标签），但 sessionPending 只有当前会话", () => {
  const { store } = makeStore();
  local(store, "pty-a");
  store.beginRun({ requestId: "ra", question: "a" });
  store.onStart({ requestId: "ra", taskId: "ta", sessionId: "s-a", round: 1 });
  store.onApproval({
    requestId: "ra",
    taskId: "ta",
    sessionId: "s-a",
    stepId: "sta",
    approvalId: "apa",
    command: "mkdir a",
    risk: "caution",
  });
  // 切到终端 B（另一个会话），A 的待确认仍在并集里。
  local(store, "pty-b");
  const snapshot = store.getSnapshot();
  assert.equal(snapshot.pendingApprovals.length, 1, "并集要包含别的会话的待确认");
  assert.equal(snapshot.sessionPending.length, 0, "当前会话自己没有待确认");
});

test("onText / onReasoning 落到最新一轮（AC13 / AC5）", () => {
  const { store } = makeStore();
  local(store, "pty-a");
  store.beginRun({ requestId: "r1", question: "q" });
  store.onStart({ requestId: "r1", taskId: "t1", sessionId: "s-1", round: 1 });
  store.onText({ requestId: "r1", taskId: "t1", sessionId: "s-1", text: "最大" });
  store.onText({ requestId: "r1", taskId: "t1", sessionId: "s-1", text: "的是 a.txt" });
  store.onReasoning({ requestId: "r1", taskId: "t1", sessionId: "s-1", text: "先 ls" });
  const turn = store.getSnapshot().turns[0];
  assert.equal(turn.streamText, "最大的是 a.txt");
  assert.equal(turn.reasoning, "先 ls");
});

test("markStopped：清待确认但保留步骤，状态变 stopped（AC12）", () => {
  const { store } = makeStore();
  local(store, "pty-a");
  store.beginRun({ requestId: "r1", question: "q" });
  store.onStart({ requestId: "r1", taskId: "t1", sessionId: "s-1", round: 1 });
  store.onStep({
    requestId: "r1",
    taskId: "t1",
    sessionId: "s-1",
    stepId: "st1",
    index: 1,
    kind: "command",
    status: "done",
    command: "ls",
    output: "a.txt",
  });
  store.onApproval({
    requestId: "r1",
    taskId: "t1",
    sessionId: "s-1",
    stepId: "st2",
    approvalId: "a2",
    command: "rm x",
    risk: "danger",
  });
  store.markStopped();
  const snapshot = store.getSnapshot();
  assert.equal(snapshot.status, "stopped");
  assert.equal(snapshot.pendingApprovals.length, 0);
  assert.equal(snapshot.turns[0].steps.length, 1, "已跑完的步骤要留着");
});

test("restoreSession：从服务端全文还原多轮时间线（AC2 / AC3 切回）", () => {
  const { store } = makeStore();
  store.restoreSession("s-restore", {
    id: "s-restore",
    title: "修复 PTY 尺寸同步",
    terminalId: "pty-a",
    terminalKind: "local",
    shell: "bash 5.2.37",
    status: "open",
    messages: [
      { role: "user", text: "第一问", round: 1 },
      { role: "assistant", text: "第一答", reasoning: "想了一下", round: 1 },
      { role: "user", text: "第二问", round: 2 },
    ],
    steps: [
      { stepId: "x1", command: "ls", status: "done", output: "a.txt", round: 1 },
      { stepId: "x2", command: "pwd", status: "done", output: "/tmp", round: 2 },
    ],
  });
  const snapshot = store.getSnapshot();
  assert.equal(snapshot.turns.length, 2);
  assert.equal(snapshot.turns[0].question, "第一问");
  assert.equal(snapshot.turns[0].summary, "第一答");
  assert.equal(snapshot.turns[0].reasoning, "想了一下");
  assert.equal(snapshot.turns[0].steps.length, 1);
  assert.equal(snapshot.turns[1].steps[0].command, "pwd");
  assert.equal(snapshot.currentSessionId, "s-restore");
});

test("作用域隔离：别的 requestId 的帧被丢弃，不动当前会话", () => {
  const { store } = makeStore();
  local(store, "pty-a");
  store.beginRun({ requestId: "cur", question: "q" });
  store.onStart({ requestId: "cur", taskId: "tc", sessionId: "s-1", round: 1 });
  const applied = store.onStep({
    requestId: "other",
    taskId: "to",
    sessionId: "s-1",
    stepId: "st-other",
    index: 1,
    kind: "command",
    status: "done",
    command: "ls",
  });
  assert.equal(applied, null);
  assert.equal(store.getSnapshot().turns[0].steps.length, 0);
});

test("newDraft：再点「新会话」不覆盖当前会话的历史", () => {
  const { store } = makeStore();
  local(store, "pty-a");
  store.beginRun({ requestId: "r1", question: "旧问题" });
  store.onStart({ requestId: "r1", taskId: "t1", sessionId: "s-old", round: 1 });
  store.onDone({ requestId: "r1", taskId: "t1", sessionId: "s-old", text: "旧回答", steps: 0, stopped: false });
  store.newDraft("pty-a", { terminalKind: "local", shell: "bash 5.2.37" });
  const snapshot = store.getSnapshot();
  assert.equal(snapshot.turns.length, 0, "新草稿是空的");
  assert.notEqual(snapshot.currentSessionId, "s-old");
  // 旧会话还在 store 里（切回去还能看到）。
  store.selectSession("s-old");
  assert.equal(store.getSnapshot().turns.length, 1);
  assert.equal(store.getSnapshot().turns[0].summary, "旧回答");
});

// ---------------------------------------------------------------- TASK-FIX17-H R3
//
// approval 帧新增 reviewReason / reviewHit：risk=null 时前端靠它们说人话，
// 不再把「因为命令含重定向所以没送审」冒充成「审阅服务坏了」。

test("onApproval：reviewReason / reviewHit 进 pendingApprovals", () => {
  const { store } = makeStore();
  local(store, "pty-a");
  store.beginRun({ requestId: "r1", question: "q" });
  store.onStart({ requestId: "r1", taskId: "t1", sessionId: "s-1", round: 1 });
  store.onApproval({
    requestId: "r1",
    taskId: "t1",
    sessionId: "s-1",
    stepId: "st1",
    approvalId: "a1",
    command: "ls > out.txt",
    risk: null,
    reviewReason: "命令含输出重定向，可能写文件",
    reviewHit: "redirect",
  });
  const item = store.getSnapshot().pendingApprovals[0];
  assert.equal(item.reviewReason, "命令含输出重定向，可能写文件");
  assert.equal(item.reviewHit, "redirect");
  // 老字段语义一个都不许变。
  assert.equal(item.risk, null);
  assert.equal(item.command, "ls > out.txt");
});

test("onApproval：非字符串 / 空串的 reviewReason → null（前端回落到原文案）", () => {
  const { store } = makeStore();
  local(store, "pty-a");
  store.beginRun({ requestId: "r1", question: "q" });
  store.onStart({ requestId: "r1", taskId: "t1", sessionId: "s-1", round: 1 });
  store.onApproval({
    requestId: "r1",
    taskId: "t1",
    sessionId: "s-1",
    stepId: "st1",
    approvalId: "a1",
    command: "rm x",
    risk: null,
    reviewReason: 42,
    reviewHit: "",
  });
  const item = store.getSnapshot().pendingApprovals[0];
  assert.equal(item.reviewReason, null);
  assert.equal(item.reviewHit, null);
});

// ---------------------------------------------------------------- 0.4.0 需求 8

test("0.4.0 需求8：同一终端有多条会话时，focusTerminal 落到最新那一条", () => {
  const { store } = makeStore();
  local(store, "pty-a");
  // 服务端按 updatedAt 降序：s-new 在前
  store.setSessionsList([
    { id: "s-new", terminalId: "pty-a", terminalKind: "local", shell: "bash", title: "新的", messageCount: 2 },
    { id: "s-old", terminalId: "pty-a", terminalKind: "local", shell: "bash", title: "旧的", messageCount: 9 },
  ]);
  // 先切到别的终端再切回来，确保走的是 focusTerminal 的选择逻辑
  local(store, "pty-b");
  store.focusTerminal("pty-a", { terminalKind: "local", shell: "bash" });
  assert.equal(store.getSnapshot().currentSessionId, "s-new");
});

test("0.4.0 需求8：该终端没有已落会话时给草稿（下一条消息才建会话）", () => {
  const { store } = makeStore();
  store.setSessionsList([
    { id: "s-other", terminalId: "pty-b", terminalKind: "local", shell: "bash", title: "别人的", messageCount: 1 },
  ]);
  const key = store.focusTerminal("pty-a", { terminalKind: "local", shell: "bash" });
  assert.equal(key, draftKey("pty-a"));
  assert.equal(store.currentServerSessionId(), null);
});

/* ------------------------------------------- 0.4.0 需求 6：agent.state 接管 */

test("需求6：onState 在本地没有会话内容时补一轮，并把 status 置 running", () => {
  const { store } = makeStore();
  local(store, "pty-a");
  // 刷新过页面：本地一条都没有。
  assert.equal(store.getSnapshot().turns.length, 0);

  const result = store.onState({
    sessionId: null,
    requestId: "r-resume",
    taskId: "t-resume",
    round: 3,
    status: "running",
    steps: 5,
    streaming: "我正在看目录…",
    pendingApprovals: [],
  });
  assert.deepEqual(result, { adopted: true, reason: "ok" });

  const snapshot = store.getSnapshot();
  assert.equal(snapshot.status, "running", "接管回来的任务必须显示成「还在跑」");
  assert.equal(snapshot.requestId, "r-resume");
  assert.equal(snapshot.taskId, "t-resume");
  assert.equal(snapshot.turns.length, 1, "只补一轮，不许补两条");
  const turn = snapshot.turns[0];
  assert.equal(turn.round, 3, "轮次号对齐服务端");
  assert.equal(turn.summary, "", "补的是空轮（总结由后续 agent.done 写）");
  assert.equal(turn.resumedSteps, 5, "只记「已经跑了 N 步」，不伪造步骤节点");
  assert.equal(turn.steps.length, 0, "服务端的 state 里没有逐条步骤内容");
  assert.equal(turn.streamText, "我正在看目录…", "streaming 是已经流出来的文本，要接上");
});

test("需求6：onState 的 pendingApprovals 走 onApproval（同一 approvalId 只留一条）", () => {
  const { store } = makeStore();
  local(store, "pty-a");
  const approval = {
    approvalId: "ap-1",
    stepId: "st-1",
    round: 1,
    command: "rm -rf build",
    why: "清掉旧产物",
    risk: "caution",
  };
  store.onState({ requestId: "r-1", round: 1, status: "awaiting", pendingApprovals: [approval] });
  let snapshot = store.getSnapshot();
  assert.equal(snapshot.status, "awaiting");
  assert.equal(snapshot.sessionPending.length, 1);
  assert.equal(snapshot.sessionPending[0].approvalId, "ap-1");

  // 同一条审批再来一次（重连抖动 / 重复的 state 帧）：去重后仍然只有一条。
  store.onState({ requestId: "r-1", round: 1, status: "awaiting", pendingApprovals: [approval] });
  store.onApproval(approval);
  snapshot = store.getSnapshot();
  assert.equal(snapshot.sessionPending.length, 1, "同一 approvalId 只许留一条（走的是 onApproval 同一条去重路径）");
  assert.equal(snapshot.sessionPending[0].command, "rm -rf build");
});

test('需求6：本地正在跑另一个任务时 onState 返回 {adopted:false, reason:"other-task"} 且不改状态', () => {
  const { store } = makeStore();
  local(store, "pty-a");
  store.beginRun({ requestId: "r-local", question: "列一下目录" });
  const before = store.getSnapshot();
  assert.equal(before.status, "running");
  assert.equal(before.requestId, "r-local");

  const result = store.onState({ requestId: "r-other", round: 9, status: "awaiting", steps: 7 });
  assert.deepEqual(result, { adopted: false, reason: "other-task" });

  const after = store.getSnapshot();
  assert.equal(after.status, "running", "绝不打折本地已有的那一轮");
  assert.equal(after.requestId, "r-local");
  assert.equal(after.turns.length, before.turns.length, "不许凭空多一轮");
  assert.equal(after.turns[0].round, before.turns[0].round);
  assert.equal(after.turns[0].resumedSteps, 0);
});

// ---------------------------------------------------------------- 0.4.0 需求 10（实时帧）

test("需求10：onStep 透传 review；后续帧没带 review 时不覆盖已有结论", () => {
  const { store } = makeStore();
  local(store, "pty-a");
  store.beginRun({ requestId: "r1", question: "看看目录" });
  store.onStart({ requestId: "r1", taskId: "t1", sessionId: "s-1", round: 1 });

  // 1. 实时帧带审阅结论（服务端每处 agent.step 都带）。
  const review = { decision: "auto", reason: "内置只读白名单" };
  store.onStep({
    requestId: "r1",
    taskId: "t1",
    sessionId: "s-1",
    stepId: "st-live",
    index: 1,
    kind: "command",
    status: "running",
    command: "ls",
    review,
  });
  let step = store.getSnapshot().turns[0].steps[0];
  assert.deepEqual(step.review, review, "跑完当场卡片就要有审阅结论（不必等刷新读回落盘那份）");

  // 2. 同一 stepId 的后续帧没带 review：结论必须留着，状态照常前进。
  store.onStep({
    requestId: "r1",
    taskId: "t1",
    sessionId: "s-1",
    stepId: "st-live",
    index: 1,
    kind: "command",
    status: "done",
    command: "ls",
    output: "a.txt",
    exitCode: 0,
  });
  step = store.getSnapshot().turns[0].steps[0];
  assert.equal(step.status, "done", "状态要跟着最新帧走");
  assert.deepEqual(step.review, review, "没带 review 的后续帧不许把已有结论抹成 undefined/null");
});

// ---------------------------------------------------------------- 0.4.0 b10fix 缺陷 1
//
// 触发链（真实，不是构造）：用户切到另一个终端标签再切回来
//   → app.js 的 store 订阅发现 activeId 变了 → focusTerminalSession()
//   → restoreSessionIfNeeded(bound.id)（restoredSessionIds 只在本页面生命周期内去重，
//     本次运行中新建的会话永远不在集合里）
//   → GET /api/ai/sessions/:id → agentStore.restoreSession(id, data)
//
// 磁盘上只有已经落盘的步骤，正在跑的那一步还没写完。以前这里无条件
// `session.turns = [...磁盘...]` + 按磁盘重算 status，于是：正在执行的步骤消失、
// status 变 done、agentBusy 变 false（悬浮球从「停止」变回「发送」，用户再发一条被服务端 BUSY 拒）。
//
// 本用例直接移植自 .dispatch/0.4.0/verify/probe-restore-race.mjs 的 5 条断言。

test("缺陷1：restoreSession 撞上正在跑的任务时不得覆盖实时现场（5 条断言）", () => {
  const store = createAgentStore();
  store.setSessionsList([
    { id: "S1", terminalId: "t1", title: "清构建产物", updatedAt: 1, messageCount: 2, status: "open" },
  ]);
  store.focusTerminal("t1", { shell: "bash" });
  store.selectSession("S1");
  store.beginRun({ requestId: "r1", question: "清一下构建产物" });
  // 第 1 步已经跑完（落盘了），第 2 步正在跑（还没落盘）
  store.onStep({
    stepId: "s1",
    requestId: "r1",
    index: 1,
    status: "done",
    command: "ls build",
    why: "先看看构建目录里有什么",
    output: "a.js b.js",
    exitCode: 0,
    review: { decision: "auto", reason: "只读命令" },
  });
  store.onStep({
    stepId: "s2",
    requestId: "r1",
    index: 2,
    status: "running",
    command: "rm -rf build",
    why: "删掉旧的构建产物",
    review: { decision: "confirm", reason: "会删文件" },
  });

  const before = store.getSnapshot();
  assert.equal(before.status, "running", "前置条件：任务正在跑");

  // 磁盘上只有第 1 步（第 2 步还没落盘）
  store.restoreSession("S1", {
    id: "S1",
    terminalId: "t1",
    status: "open",
    messages: [
      { role: "user", text: "清一下构建产物", round: 1 },
      { role: "assistant", text: "", round: 1 },
    ],
    steps: [
      {
        stepId: "s1",
        command: "ls build",
        status: "done",
        output: "…（已截断）",
        round: 1,
        review: { decision: "auto", reason: "只读命令" },
      },
    ],
  });

  const after = store.getSnapshot();
  // 1. 任务仍在跑时 status 不许被判成 done
  assert.notEqual(after.status, "done", `before=${before.status} after=${after.status}：不许按磁盘算状态`);
  assert.equal(after.status, "running", "status 要保持内存值");
  // 2. 正在执行的步骤（s2）不许从时间线里消失
  assert.ok(
    after.steps.some((s) => s.stepId === "s2"),
    `after=[${after.steps.map((s) => s.stepId).join(",")}]：正在跑的步骤不许消失`,
  );
  // 3. 已执行步骤的 why 不许被抹成空串
  const s1 = after.steps.find((s) => s.stepId === "s1");
  assert.equal(s1.why, "先看看构建目录里有什么", "「为什么跑这条」不许被抹成空串");
  // 4. 已执行步骤的 exitCode 不许被抹成 null
  assert.equal(s1.exitCode, 0, "exitCode 不许被抹成 null");
  // 5. 任务仍在跑时 agentBusy 必须为 true（否则用户会再发一条，服务端回 BUSY）
  const busy = after.status === "running" || after.status === "awaiting";
  assert.equal(busy, true, "任务仍在跑时 agentBusy 必须为 true（悬浮球显示「停止」）");
  // 顺带：磁盘那份的旧 output 不许盖掉内存里更完整的输出。
  assert.equal(s1.output, "a.js b.js", "内存的 output 更新，不许被磁盘的截断版本覆盖");
});

test("缺陷1：awaiting（等确认）同样是「在跑」，合并后 status 不变", () => {
  const store = createAgentStore();
  store.setSessionsList([{ id: "S2", terminalId: "t2", title: "删目录", updatedAt: 1, messageCount: 1 }]);
  store.focusTerminal("t2", { shell: "bash" });
  store.selectSession("S2");
  store.beginRun({ requestId: "r2", question: "删掉旧目录" });
  store.onApproval({
    approvalId: "a1",
    requestId: "r2",
    sessionId: "S2",
    stepId: "x1",
    command: "rm -rf old",
    why: "用户要求删掉",
    risk: "danger",
  });
  assert.equal(store.getSnapshot().status, "awaiting");

  store.restoreSession("S2", {
    id: "S2",
    terminalId: "t2",
    status: "open",
    messages: [{ role: "user", text: "删掉旧目录", round: 1 }],
    steps: [],
  });
  const after = store.getSnapshot();
  assert.equal(after.status, "awaiting", "等确认时切标签回来，status 不许按磁盘判成 done");
  assert.equal(after.pendingApprovals.length, 1, "待确认列表不许被清空");
  // 注意：onApproval 只往 pendingApprovals 里插卡片，本身不造时间线节点
  // （时间线节点来自 agent.step 帧）。所以这里断言的是「restore 不许把列表清掉」，
  // 而不是凭空要求一个 step。
});

test("缺陷1：磁盘有、内存没有的轮次与步骤被补回来（刷新后补历史）", () => {
  const store = createAgentStore();
  store.setSessionsList([{ id: "S3", terminalId: "t3", title: "两轮", updatedAt: 1, messageCount: 2 }]);
  store.focusTerminal("t3", { shell: "bash" });
  store.selectSession("S3");
  // 内存现场：新一轮（服务端轮次号 2），第 1 轮只在磁盘上有（刷新过）。
  // onState 是「本地那一轮还是空占位」的标准对齐路径。
  store.beginRun({ requestId: "r3", question: "第二问" });
  store.onState({ requestId: "r3", sessionId: "S3", round: 2, status: "running", steps: 1 });
  store.onStep({ stepId: "live1", requestId: "r3", index: 1, status: "running", command: "df -h", why: "看磁盘" });

  store.restoreSession("S3", {
    id: "S3",
    terminalId: "t3",
    status: "open",
    messages: [
      { role: "user", text: "第一问", round: 1 },
      { role: "assistant", text: "第一答", round: 1 },
    ],
    steps: [
      // 第 1 轮的历史步骤（磁盘有、内存没有）
      { stepId: "old1", command: "ls", status: "done", output: "a.txt", round: 1, why: "先看看", exitCode: 0 },
      { stepId: "live1", command: "df -h", status: "done", output: "12% used", round: 1, why: "磁盘占用", exitCode: 0 },
    ],
  });

  const snapshot = store.getSnapshot();
  assert.equal(snapshot.status, "running", "仍在跑 → status 保持内存值");
  // 磁盘里第 1 轮（内存没有）→ 补一轮，问题与总结都要带上。
  const first = snapshot.turns.find((turn) => turn.round === 1);
  assert.ok(first, `磁盘里第 1 轮要被补出来，实际 rounds=[${snapshot.turns.map((t) => t.round)}]`);
  assert.equal(first.question, "第一问", "补轮次时不能丢问题");
  assert.equal(first.summary, "第一答");
  assert.ok(first.steps.some((step) => step.stepId === "old1"), "历史步骤按 round 落到第 1 轮");
  assert.equal(snapshot.turns.length, 2, "不许凭空多出轮次");
  const live = snapshot.steps.find((step) => step.stepId === "live1");
  // 返工卡的规则：**只补磁盘有、内存没有的字段**，不覆盖内存已有的
  // status / why / exitCode / output（磁盘那份可能是旧的）。
  assert.equal(live.status, "running", "内存里正在跑的步骤不许被磁盘的旧状态改掉");
  assert.equal(live.why, "看磁盘", "内存已有的 why 优先，不许被磁盘的旧值覆盖");
  // 内存里还没有的字段（exitCode / output 为空 / null）可以按磁盘补齐 ——
  // 这正是「合并补齐」与「重建」的区别所在。
  assert.equal(live.exitCode, 0, "内存没有的 exitCode 从磁盘补回来");
  assert.equal(live.output, "12% used", "内存没有的 output 从磁盘补回来");
});

test("缺陷1：没在跑的会话仍然整条重建（并把 why / exitCode / durationMs 读回来）", () => {
  const store = createAgentStore();
  // 真实路径：会话列表里已有 S4 绑在 t4 上 → focusTerminal 把当前会话切到 S4 →
  // restoreSessionIfNeeded(S4) 拉全文回来。内存里这时是空的（第一次恢复）。
  store.setSessionsList([{ id: "S4", terminalId: "t4", title: "看看磁盘", updatedAt: 1, messageCount: 1 }]);
  store.focusTerminal("t4", { shell: "bash" });
  assert.equal(store.getSnapshot().currentSessionId, "S4");
  store.restoreSession("S4", {
    id: "S4",
    terminalId: "t4",
    status: "open",
    messages: [{ role: "user", text: "看看磁盘", round: 1 }],
    steps: [
      {
        stepId: "h1",
        command: "df -h",
        status: "done",
        output: "/dev/sda1 71%",
        round: 1,
        why: "看根分区占用",
        exitCode: 0,
        durationMs: 128,
        review: { decision: "auto", reason: "只读命令" },
      },
    ],
  });
  const snapshot = store.getSnapshot();
  // 内存里是空的（第一次恢复）→ 走整条重建，status 按磁盘算。
  assert.equal(snapshot.status, "done", "没在跑的会话按磁盘整条重建（与以前一致）");
  assert.equal(snapshot.steps.length, 1);
  assert.equal(snapshot.steps[0].why, "看根分区占用", "缺陷2：why 要从磁盘读回来，不许写死空串");
  assert.equal(snapshot.steps[0].exitCode, 0, "缺陷2：exitCode 要读磁盘值");
  assert.equal(snapshot.steps[0].durationMs, 128, "缺陷2：durationMs 要读磁盘值");
  assert.equal(snapshot.steps[0].review.reason, "只读命令", "review 照旧透传");
});

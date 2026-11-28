// 0.4.0 需求 7：长任务断线不中断 —— 任务与 socket 解耦、重连接管。
//
// 这里锁的是内核侧的两件事：
//   1. 出口可换（`task.setSender`）：切换之后后续帧只进新出口，任务不停。
//   2. 会话索引与接管入口（`agent.attach` / `agent.taskForSession` / `task.state()`）。
//
// 注入方式与 test/ai/agent.test.mjs 同款（假 generateText 走真实工具路径），
// 不 import 那边的私有工具，自带最小实现。

import test from "node:test";
import assert from "node:assert/strict";
import { createAgentRunner } from "../../src/ai/agent.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 造一个假 generateText：按 plan 依次调用 run_command（可插 sleep / hook），最后返回 text。 */
function scriptedGenerateText(plan, { text = "都跑完了，没有失败。" } = {}) {
  const calls = [];
  const fn = async (args) => {
    calls.push(args);
    const tools = args.tools || {};
    for (const item of plan) {
      if (item.waitMs) await sleep(item.waitMs);
      if (args.abortSignal && args.abortSignal.aborted) {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }
      if (typeof item.hook === "function") await item.hook();
      await tools.run_command.execute(
        { command: item.command, why: item.why || "测试用理由" },
        { toolCallId: `call_${calls.length}_${item.command}` },
      );
    }
    return { text, steps: [] };
  };
  fn.calls = calls;
  return fn;
}

/** 记录出站帧的 send。 */
function makeSend() {
  const frames = [];
  const send = (frame) => frames.push(frame);
  send.frames = frames;
  send.ofType = (type) => frames.filter((frame) => frame.type === type);
  send.first = (type) => frames.find((frame) => frame.type === type) || null;
  return send;
}

/** 假的命令执行器：记录调用，返回预设结果。 */
function fakeRunner(result = { ok: true, exitCode: 0, output: "a.txt b.txt", truncated: false, durationMs: 12 }) {
  const calls = [];
  return {
    calls,
    async run(input) {
      calls.push(input);
      return typeof result === "function" ? result(input) : result;
    },
    async probe() {
      return true;
    },
    dispose() {},
  };
}

const autoJudge = async () => ({
  decision: "auto",
  reason: "内置只读白名单",
  hit: null,
  risk: null,
  reviewModel: null,
});

const confirmJudge = async () => ({
  decision: "confirm",
  reason: "AI 审阅：可能需要你确认",
  hit: null,
  risk: "danger",
  reviewModel: "review/model",
});

const SOCKET = { marker: "socket-a" };

async function waitUntil(fn, timeoutMs = 3000) {
  const started = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - started > timeoutMs) return false;
    await sleep(10);
  }
}

// ------------------------------------------------------------------ 1. 出口可换

test("需求7：任务跑到一半换出口 → 后续帧只进新出口，新出口收到 agent.done", async () => {
  const oldSend = makeSend();
  const newSend = makeSend();
  const runner = fakeRunner();
  const fn = scriptedGenerateText([
    { command: "ls", why: "看看有什么" },
    // 用 sleep 制造时序：切换发生在第 1 步之后、第 2 步之前。
    { waitMs: 120, command: "cat a.txt", why: "读一下内容" },
  ]);
  const agent = createAgentRunner({ log: () => {}, runner, generateText: fn, judgeFn: autoJudge });
  const task = agent.start({
    requestId: "r1",
    question: "看看这里有几个文件",
    sessionId: "s1",
    aiSessionId: "s1",
    socket: SOCKET,
    send: oldSend,
    config: {},
  });

  // 等第 1 步跑完（旧出口已经拿到 agent.step{status:"done"}）。
  const firstDone = await waitUntil(() => oldSend.ofType("agent.step").some((f) => f.status === "done"));
  assert.equal(firstDone, true, "第 1 步应先在旧出口跑完");

  task.setSender(newSend);
  const oldCountAtSwitch = oldSend.frames.length;
  // 切换之后旧出口一帧都不许再涨。
  await sleep(20);
  assert.equal(oldSend.frames.length, oldCountAtSwitch, "setSender 之后旧出口不该再收到任何帧");

  const gotDone = await waitUntil(() => newSend.ofType("agent.done").length === 1);
  assert.equal(gotDone, true, "新出口必须收到 agent.done");
  assert.equal(oldSend.frames.length, oldCountAtSwitch, "切换后旧出口的帧数不再增长");
  assert.equal(runner.calls.length, 2, "换出口不影响任务继续执行");
  assert.equal(newSend.ofType("agent.done")[0].stopped, false);
  assert.equal(oldSend.ofType("agent.done").length, 0, "agent.done 只进新出口");
});

// ------------------------------------------------------------------ 2/3. attach 与状态快照

test("需求7：agent.attach 在有在跑任务时返回 {taskId, state}，state.status=running", async () => {
  const send = makeSend();
  const fn = scriptedGenerateText([{ waitMs: 120, command: "ls", why: "看目录" }]);
  const agent = createAgentRunner({ log: () => {}, runner: fakeRunner(), generateText: fn, judgeFn: autoJudge });
  const task = agent.start({
    requestId: "r1",
    question: "q",
    sessionId: "s1",
    aiSessionId: "s1",
    socket: SOCKET,
    send,
    config: {},
  });
  await waitUntil(() => send.ofType("agent.start").length === 1);

  const newSend = makeSend();
  const newSocket = { marker: "socket-b" };
  const attached = agent.attach({ aiSessionId: "s1", send: newSend, socket: newSocket });
  assert.ok(attached, "有在跑任务时 attach 不能返回 null");
  assert.equal(attached.taskId, task.taskId);
  assert.equal(attached.state.type, "agent.state");
  assert.equal(attached.state.taskId, task.taskId);
  assert.equal(attached.state.requestId, "r1");
  assert.equal(attached.state.status, "running");
  assert.equal(attached.state.sessionId, "s1");
  assert.equal(typeof attached.state.round, "number");
  assert.equal(typeof attached.state.steps, "number");
  assert.equal(typeof attached.state.startedAt, "number");
  assert.equal(typeof attached.state.streaming, "string");
  assert.deepEqual(attached.state.pendingApprovals, []);
  // 接管后 bySocket 也要跟着换：ws.mjs 的 agent.stop 就是靠 taskForSocket 找到任务。
  assert.equal(agent.taskForSocket(newSocket), task, "attach 之后新 socket 必须能路由到同一个任务");
  assert.equal(agent.taskForSocket(SOCKET), task, "旧 socket 的索引不主动删（断线时它本来就没了）");

  // attach 把出口换成了 newSend，收尾的 agent.done 走新出口。
  await waitUntil(() => newSend.ofType("agent.done").length === 1, 4000);
  assert.equal(newSend.ofType("agent.done").length, 1);
});

test("需求7：在等确认时 state.status=awaiting，pendingApprovals 带 approvalId 与 command", async () => {
  const send = makeSend();
  const fn = scriptedGenerateText([{ command: "rm -rf build", why: "清理构建产物" }]);
  const agent = createAgentRunner({ log: () => {}, runner: fakeRunner(), generateText: fn, judgeFn: confirmJudge });
  agent.start({
    requestId: "r1",
    question: "清一下构建",
    sessionId: "s1",
    aiSessionId: "s1",
    socket: SOCKET,
    send,
    config: {},
  });
  await waitUntil(() => send.ofType("agent.approval").length === 1);

  const newSend = makeSend();
  const attached = agent.attach({ aiSessionId: "s1", send: newSend });
  assert.ok(attached, "等确认时也算在跑任务");
  assert.equal(attached.state.status, "awaiting");
  assert.equal(attached.state.pendingApprovals.length, 1);
  assert.equal(typeof attached.state.pendingApprovals[0].approvalId, "string");
  assert.equal(attached.state.pendingApprovals[0].command, "rm -rf build");
  assert.equal(attached.state.pendingApprovals[0].type, "agent.approval");

  // 收尾，别把 pending 留到别的用例。
  agent.resolveApproval({ approvalId: attached.state.pendingApprovals[0].approvalId, approved: false });
  await waitUntil(() => newSend.ofType("agent.done").length === 1);
});

// ------------------------------------------------------------------ 4. 接管后审批放行

test("需求7：attach 之后新 socket 仍能 approve（命令真的被执行）", async () => {
  const oldSend = makeSend();
  const newSend = makeSend();
  const runner = fakeRunner({ ok: true, exitCode: 0, output: "removed", truncated: false, durationMs: 5 });
  const fn = scriptedGenerateText([{ command: "rm -rf build", why: "清理" }], { text: "删掉了。" });
  const agent = createAgentRunner({ log: () => {}, runner, generateText: fn, judgeFn: confirmJudge });
  agent.start({
    requestId: "r1",
    question: "清一下构建",
    sessionId: "s1",
    aiSessionId: "s1",
    socket: SOCKET,
    send: oldSend,
    config: {},
  });
  await waitUntil(() => oldSend.ofType("agent.approval").length === 1);

  const attached = agent.attach({ aiSessionId: "s1", send: newSend, socket: { marker: "socket-b" } });
  assert.ok(attached);
  assert.equal(attached.state.status, "awaiting");
  assert.equal(attached.state.pendingApprovals.length, 1);
  const approvalId = attached.state.pendingApprovals[0].approvalId;

  // 新连接沿用同一个 resolveApproval 入口（approvalId 是全局唯一的）。
  const ok = agent.resolveApproval({ approvalId, approved: true });
  assert.equal(ok, true);

  const done = await waitUntil(() => newSend.ofType("agent.done").length === 1);
  assert.equal(done, true, "新出口必须收到 agent.done");
  assert.equal(runner.calls.length, 1, "放行后命令必须真的被执行");
  assert.equal(runner.calls[0].command, "rm -rf build");
  assert.equal(oldSend.ofType("agent.done").length, 0, "done 只进接管后的出口");
});

// ------------------------------------------------------------------ 5. 找不到任务

test("需求7：没有在跑任务时 attach 返回 null（未知 id / 任务已结束）", async () => {
  const send = makeSend();
  const fn = scriptedGenerateText([]);
  const agent = createAgentRunner({ log: () => {}, runner: fakeRunner(), generateText: fn, judgeFn: autoJudge });

  assert.equal(agent.attach({ aiSessionId: "nope" }), null, "未知会话 id 返回 null");
  assert.equal(agent.attach({}), null, "缺 aiSessionId 返回 null");

  const task = agent.start({
    requestId: "r1",
    question: "q",
    sessionId: "s1",
    aiSessionId: "s1",
    socket: SOCKET,
    send,
    config: {},
  });
  await waitUntil(() => send.ofType("agent.done").length === 1);
  assert.equal(task.settled, true);
  assert.equal(agent.attach({ aiSessionId: "s1" }), null, "任务结束后再 attach 返回 null");
});

// ------------------------------------------------------------------ 6. taskForSession

test("需求7：taskForSession 在跑时返回任务，结束后返回 null", async () => {
  const send = makeSend();
  const fn = scriptedGenerateText([{ waitMs: 100, command: "ls", why: "看目录" }]);
  const agent = createAgentRunner({ log: () => {}, runner: fakeRunner(), generateText: fn, judgeFn: autoJudge });
  const task = agent.start({
    requestId: "r1",
    question: "q",
    sessionId: "s1",
    aiSessionId: "s1",
    socket: SOCKET,
    send,
    config: {},
  });
  await waitUntil(() => send.ofType("agent.start").length === 1);

  const found = agent.taskForSession("s1");
  assert.equal(found, task, "在跑时按会话 id 能找回同一个任务对象");
  assert.equal(found.sessionId, "s1", "task.sessionId 异步赋值后可读");
  assert.equal(agent.taskForSession("nope"), null);

  await waitUntil(() => send.ofType("agent.done").length === 1);
  assert.equal(agent.taskForSession("s1"), null, "任务结束后按会话 id 找不到任务");
});

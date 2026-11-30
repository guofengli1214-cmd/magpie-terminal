// 0.5.0：终端 PTY id -> 在跑任务 的第二套索引（agent.taskForTerminal）。
//
// 起因（用户实测）：AI 跑长命令时整页刷新 → SESSION_ORPHAN_EXPIRED → PTY 被回收 →
// 下一条命令 EXEC_UNSUPPORTED（"pty sentinel probe failed"）。
// ws.mjs 的 checkExpired(id) 拿到的 id 是**终端 PTY id**，旧代码用 taskForSession 去查
// **AI 会话 id**，两个 id 空间不相交 → 永远 miss → 保护等于没有。
// 这里锁住：两套索引并存、互不影响；任务结束两套都清干净；非法入参不抛。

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

const SOCKET = { marker: "socket-terminal-index" };

async function waitUntil(fn, timeoutMs = 4000) {
  const started = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - started > timeoutMs) return false;
    await sleep(10);
  }
}

/** 起一条「跑到一半会停一下」的任务：sessionId 是终端 PTY id，aiSessionId 是 AI 会话 id。 */
function startSlowTask({ terminalId = "pty-1", aiSessionId = "s-1" } = {}) {
  const send = makeSend();
  const runner = fakeRunner();
  const fn = scriptedGenerateText([{ waitMs: 250, command: "ls", why: "看目录" }]);
  const agent = createAgentRunner({ log: () => {}, runner, generateText: fn, judgeFn: autoJudge });
  const task = agent.start({
    requestId: "r1",
    question: "看看这里有几个文件",
    // ws.mjs 就是这么传的：sessionId = 目标终端 PTY id，aiSessionId = AI 会话 id。
    sessionId: terminalId,
    aiSessionId,
    socket: SOCKET,
    send,
    config: {},
  });
  return { agent, task, send, runner };
}

// ------------------------------------------------------------------ 1. 终端 id 索引

test("0.5.0：在跑时 taskForTerminal(终端 id) 返回同一个任务，task.terminalId 就是它", async () => {
  const { agent, task, send } = startSlowTask({ terminalId: "pty-1", aiSessionId: "s-1" });
  await waitUntil(() => send.ofType("agent.start").length === 1);

  const found = agent.taskForTerminal("pty-1");
  assert.ok(found, "在跑时按终端 PTY id 必须能查到任务");
  assert.equal(found, task, "查到的必须是同一个任务对象");
  assert.equal(found.terminalId, "pty-1", "task.terminalId 就是目标终端 PTY id");

  await waitUntil(() => send.ofType("agent.done").length === 1);
});

// ------------------------------------------------------------------ 2. 两套索引并存

test("0.5.0：同一时刻 taskForSession(AI 会话 id) 与 taskForTerminal(终端 id) 都能查到同一个任务", async () => {
  const { agent, task, send } = startSlowTask({ terminalId: "pty-1", aiSessionId: "s-1" });
  await waitUntil(() => send.ofType("agent.start").length === 1);

  const byTerminal = agent.taskForTerminal("pty-1");
  const byAiSession = agent.taskForSession("s-1");
  assert.equal(byTerminal, task, "终端 id 索引命中");
  assert.equal(byAiSession, task, "AI 会话 id 索引仍照旧命中（语义不变）");
  assert.equal(byTerminal, byAiSession, "两套索引指向同一个任务对象");
  // 反向不能串：终端 id 查不到 AI 会话索引，AI 会话 id 也查不到终端索引。
  assert.equal(agent.taskForSession("pty-1"), null, "终端 id 不该被当成 AI 会话 id 命中");
  assert.equal(agent.taskForTerminal("s-1"), null, "AI 会话 id 不该被当成终端 id 命中");

  await waitUntil(() => send.ofType("agent.done").length === 1);
});

// ------------------------------------------------------------------ 3. 结束后清干净

test("0.5.0：任务结束后 taskForTerminal(终端 id) 返回 null（索引被清掉）", async () => {
  const { agent, task, send } = startSlowTask({ terminalId: "pty-1", aiSessionId: "s-1" });
  await waitUntil(() => send.ofType("agent.start").length === 1);
  assert.ok(agent.taskForTerminal("pty-1"), "先确认在跑时能查到");

  const done = await waitUntil(() => send.ofType("agent.done").length === 1);
  assert.equal(done, true, "任务必须自己跑完");
  assert.equal(task.settled, true);
  assert.equal(agent.taskForTerminal("pty-1"), null, "结束后按终端 id 查不到任务");

  // 停止路径（fail/stop）也要清：再起一条，用 stop 收尾。
  const second = startSlowTask({ terminalId: "pty-2", aiSessionId: "s-2" });
  await waitUntil(() => second.send.ofType("agent.start").length === 1);
  assert.ok(second.agent.taskForTerminal("pty-2"), "第二条任务在跑时能查到");
  second.task.stop({ reason: "user" });
  await waitUntil(() => second.send.ofType("agent.done").length === 1);
  assert.equal(second.agent.taskForTerminal("pty-2"), null, "停止后按终端 id 也查不到任务");
});

// ------------------------------------------------------------------ 4. 非法入参

test("0.5.0：taskForTerminal 对未知 id / undefined / 非字符串 返回 null，不抛", async () => {
  const { agent, send } = startSlowTask({ terminalId: "pty-1", aiSessionId: "s-1" });
  await waitUntil(() => send.ofType("agent.start").length === 1);

  assert.equal(agent.taskForTerminal("nope"), null, "未知终端 id 返回 null");
  assert.equal(agent.taskForTerminal(undefined), null, "undefined 返回 null");
  assert.equal(agent.taskForTerminal(null), null, "null 返回 null");
  assert.equal(agent.taskForTerminal(123), null, "非字符串返回 null");
  assert.equal(agent.taskForTerminal(""), null, "空串返回 null");
  // 不抛，并且没把正常索引弄坏。
  assert.ok(agent.taskForTerminal("pty-1"), "非法入参不能影响正常查询");

  await waitUntil(() => send.ofType("agent.done").length === 1);
});

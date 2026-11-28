// 0.4.0 需求 8：AI 会话按终端隔离。
//
// 锁三件事：
//   1. 一条会话只服务它创建时的那个终端；跨终端使用会被改绑（而不是带着 A 的上下文控制 B）。
//   2. 同一终端多条会话时，服务端兜底优先接回仍然 open 的最近一条。
//   3. sessions.mjs 新增的 listByTerminal / terminalOf 的形状（前端切终端时靠它们挑会话）。
//
// 全部在临时目录里跑：MAGPIE_TERMINAL_CONFIG_PATH 指到 mkdtemp 的目录，
// sessionsDir() 现算，所以 ai-sessions/ 也跟着走，绝不碰用户真实的会话目录。

import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp } from "node:fs/promises";
import { createAgentRunner } from "../../src/ai/agent.mjs";
import { createSessionStore } from "../../src/ai/sessions.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 造一个隔离的会话目录并跑用例。
 * 走环境变量而不是 createSessionStore({dir})：这样顺带锁住「sessionsDir() 现算」这条。
 */
async function withStore(fn, opts = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mt-session-iso-"));
  const previous = process.env.MAGPIE_TERMINAL_CONFIG_PATH;
  process.env.MAGPIE_TERMINAL_CONFIG_PATH = path.join(dir, "config.json");
  const store = createSessionStore({ log: () => {}, ...opts });
  try {
    return await fn({ store, dir });
  } finally {
    if (previous === undefined) delete process.env.MAGPIE_TERMINAL_CONFIG_PATH;
    else process.env.MAGPIE_TERMINAL_CONFIG_PATH = previous;
  }
}

/** 记录出站帧的 send（与 test/ai/agent.test.mjs 同一套写法）。 */
function makeSend() {
  const frames = [];
  const send = (frame) => frames.push(frame);
  send.frames = frames;
  send.ofType = (type) => frames.filter((frame) => frame.type === type);
  send.first = (type) => frames.find((frame) => frame.type === type) || null;
  return send;
}

/** 假的命令执行器：记录调用，返回预设结果。 */
function fakeRunner(result = { ok: true, exitCode: 0, output: "a.txt b.txt", truncated: false, durationMs: 5 }) {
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

/** 假 generateText：按剧本依次调 run_command，最后返回一段总结。 */
function scriptedGenerateText(plan = [], { text = "都跑完了，没有失败。" } = {}) {
  const calls = [];
  const fn = async (args) => {
    calls.push(args);
    for (const item of plan) {
      await args.tools.run_command.execute(
        { command: item.command, why: item.why || "测试用理由" },
        { toolCallId: `call_${calls.length}_${item.command}` },
      );
    }
    return { text, steps: [] };
  };
  fn.calls = calls;
  return fn;
}

const autoJudge = async () => ({
  decision: "auto",
  reason: "内置只读白名单",
  hit: null,
  risk: null,
  reviewModel: null,
});

function makeAgent({ store, plan, logs } = {}) {
  const send = makeSend();
  const agent = createAgentRunner({
    log: (entry) => {
      if (Array.isArray(logs)) logs.push(entry);
    },
    runner: fakeRunner(),
    sessions: store,
    generateText: scriptedGenerateText(plan),
    judgeFn: autoJudge,
  });
  return { agent, send };
}

/** 等某个帧出现（全量并行跑时固定 sleep 不可靠）。 */
async function waitForFrame(send, type, count = 1, timeoutMs = 8000) {
  const started = Date.now();
  for (;;) {
    const frames = send.ofType(type);
    if (frames.length >= count) return frames;
    if (Date.now() - started > timeoutMs) return frames;
    await sleep(10);
  }
}

/** 等条件成立。 */
async function waitUntil(fn, timeoutMs = 3000) {
  const started = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - started > timeoutMs) return false;
    await sleep(15);
  }
}

/** 跑一次任务并等它收尾（agent.done 或 agent.error）。 */
async function runTask({ agent, send, question, terminal, aiSessionId, requestId = "r1", socket }) {
  agent.start({
    requestId,
    question,
    sessionId: terminal.id,
    terminal,
    ...(aiSessionId ? { aiSessionId } : {}),
    socket: socket || { marker: `sock-${requestId}` },
    send,
    config: {},
  });
  await waitForFrame(send, "agent.start");
  await waitForFrame(send, "agent.done");
  return send.first("agent.start");
}

const termA = (id = "term-A") => ({ id, kind: "remote", shell: "ssh u@a", hostName: "a", hostAddr: "10.0.0.1" });
const termB = (id = "term-B") => ({ id, kind: "remote", shell: "ssh u@b", hostName: "b", hostAddr: "10.0.0.2" });

// ------------------------------------------------------------ 1. 跨终端：会话不串

test("需求8：拿 A 的会话去控制 B → agent.start 不是 sA，且带 reboundFrom='term-A'", async () => {
  await withStore(async ({ store }) => {
    const sA = await store.createSession({ terminalId: "term-A", title: "A 的会话" });
    await store.appendMessage(sA.id, { role: "user", text: "A 里问过的问题", round: 1 });
    await store.flush();

    const { agent, send } = makeAgent({ store });
    const start = await runTask({ agent, send, question: "在 B 上看看目录", terminal: termB(), aiSessionId: sA.id });

    assert.notEqual(start.sessionId, sA.id, "B 上绝不能复用 A 的会话");
    assert.equal(start.reboundFrom, "term-A", "agent.start 要告诉前端这次是改绑来的");
  });
});

test("需求8：跨终端任务落的步骤/消息写进 B 的会话，sA 一条不多", async () => {
  await withStore(async ({ store }) => {
    const sA = await store.createSession({ terminalId: "term-A", title: "A 的会话" });
    await store.appendMessage(sA.id, { role: "user", text: "A 里问过的问题", round: 1 });
    await store.appendMessage(sA.id, { role: "assistant", text: "A 的回答", round: 1 });
    await store.flush();
    const before = (await store.getSession(sA.id)).messages.length;

    const { agent, send } = makeAgent({ store, plan: [{ command: "ls", why: "看目录" }] });
    const start = await runTask({ agent, send, question: "B 上的新问题", terminal: termB(), aiSessionId: sA.id });

    const own = start.sessionId;
    assert.notEqual(own, sA.id);
    const ownSession = await store.getSession(own);
    assert.equal(ownSession.terminalId, "term-B");
    assert.equal(ownSession.steps.length, 1, "这一步必须落在 B 自己的会话里");
    assert.ok(
      ownSession.messages.some((item) => item.text.includes("B 上的新问题")),
      "B 的会话里要有本次提问",
    );
    assert.ok(
      !ownSession.messages.some((item) => item.text.includes("A 里问过的问题")),
      "B 的会话不该带上 A 的上下文",
    );

    await store.flush();
    await waitUntil(async () => (await store.getSession(sA.id)).messages.length !== before, 500);
    const afterSession = await store.getSession(sA.id);
    assert.equal(afterSession.messages.length, before, `sA 的消息条数不该变（原 ${before}）`);
    assert.equal(afterSession.steps.length, 0, "sA 不该多出步骤");
  });
});

test("需求8：B 没有任何会话时 → 为 B 新建一条（terminalId='term-B'），不复用 sA", async () => {
  await withStore(async ({ store }) => {
    const sA = await store.createSession({ terminalId: "term-A", title: "A 的会话" });
    await store.flush();
    const totalBefore = (await store.listSessions({})).length;

    const { agent, send } = makeAgent({ store });
    const start = await runTask({ agent, send, question: "B 的第一问", terminal: termB(), aiSessionId: sA.id });

    await store.flush();
    const created = await store.getSession(start.sessionId);
    assert.equal(created.terminalId, "term-B");
    assert.notEqual(created.id, sA.id);
    const list = await store.listSessions({});
    assert.equal(list.length, totalBefore + 1, "只为 B 新建一条");
    const ofB = list.filter((item) => item.terminalId === "term-B");
    assert.equal(ofB.length, 1);
    assert.equal(ofB[0].id, start.sessionId);
  });
});

// ------------------------------------------------------------ 2. 本终端：不改绑

test("需求8：会话本来就属于本终端 → 不改绑（无 reboundFrom，sessionId 就是 sA）", async () => {
  await withStore(async ({ store }) => {
    const sA = await store.createSession({ terminalId: "term-A", title: "A 的会话" });
    await store.appendMessage(sA.id, { role: "user", text: "上一轮的问题", round: 1 });
    await store.flush();

    const logs = [];
    const { agent, send } = makeAgent({ store, logs });
    const start = await runTask({ agent, send, question: "接着问", terminal: termA(), aiSessionId: sA.id });

    assert.equal(start.sessionId, sA.id, "本终端的会话要原样续上");
    assert.equal("reboundFrom" in start, false, "没改绑就不许出现 reboundFrom 字段");
    assert.equal(start.round, 2, "接着上一轮，round 应该是 2");
    assert.equal(
      logs.some((entry) => entry && entry.code === "AGENT_SESSION_TERMINAL_MISMATCH"),
      false,
      "本终端不该记改绑日志",
    );
  });
});

// ------------------------------------------------------------ 3. findByTerminal 优先 open

test("需求8：findByTerminal 优先返回 open（更新但 stopped 的不算）", async () => {
  let clock = 1_000_000;
  const stepNow = () => (clock += 1000);
  await withStore(
    async ({ store }) => {
      const olderOpen = await store.createSession({ terminalId: "term-C", title: "更早但 open" });
      const newer = await store.createSession({ terminalId: "term-C", title: "更新但已停止" });
      await store.setStatus(newer.id, "stopped");
      await store.flush();

      const found = await store.findByTerminal("term-C");
      assert.equal(found.id, olderOpen.id, "有 open 的就不能接一条 stopped 的旧会话");
      assert.equal(found.status, "open");
    },
    { now: stepNow },
  );
});

test("需求8：同一终端两条都 open → 返回 updatedAt 更大的那条", async () => {
  let clock = 5_000_000;
  const stepNow = () => (clock += 1000);
  await withStore(
    async ({ store }) => {
      const first = await store.createSession({ terminalId: "term-D", title: "先建的" });
      const second = await store.createSession({ terminalId: "term-D", title: "后建的" });
      await store.flush();

      const firstSession = await store.getSession(first.id);
      const secondSession = await store.getSession(second.id);
      assert.equal(firstSession.status, "open");
      assert.equal(secondSession.status, "open");
      assert.ok(secondSession.updatedAt > firstSession.updatedAt, "注入时钟保证后建的更新");

      const found = await store.findByTerminal("term-D");
      assert.equal(found.id, second.id);
    },
    { now: stepNow },
  );
});

// ------------------------------------------------------------ 4. 新增的两个查询

test("需求8：terminalOf / listByTerminal 的形状", async () => {
  let clock = 9_000_000;
  const stepNow = () => (clock += 1000);
  await withStore(
    async ({ store }) => {
      const sA1 = await store.createSession({ terminalId: "term-A", title: "A-1" });
      const sA2 = await store.createSession({ terminalId: "term-A", title: "A-2" });
      const sA3 = await store.createSession({ terminalId: "term-A", title: "A-3" });
      const sB = await store.createSession({ terminalId: "term-B", title: "B-1" });
      await store.flush();

      assert.equal(await store.terminalOf(sA1.id), "term-A");
      assert.equal(await store.terminalOf(sB.id), "term-B");
      // 找不到 / 空串 / 非法 id 都必须安静回 null（不能抛错）。
      assert.equal(await store.terminalOf("不存在"), null);
      assert.equal(await store.terminalOf("s-nonexistent"), null);
      assert.equal(await store.terminalOf(""), null);
      assert.equal(await store.terminalOf(null), null);

      const list = await store.listByTerminal("term-A");
      assert.equal(list.length, 3, "term-A 的三条都要在，term-B 的不许混进来");
      assert.ok(list.every((item) => item.terminalId === "term-A"));
      for (let i = 1; i < list.length; i += 1) {
        assert.ok(list[i - 1].updatedAt >= list[i].updatedAt, "必须按 updatedAt 降序");
      }
      // 注入时钟下顺序是确定的：后建的最靠前。
      assert.deepEqual(
        list.map((item) => item.id),
        [sA3.id, sA2.id, sA1.id],
      );

      assert.deepEqual(await store.listByTerminal("term-Z"), [], "没有会话的终端回空数组");
      assert.deepEqual(await store.listByTerminal(""), []);
      assert.deepEqual(await store.listByTerminal(null), []);
    },
    { now: stepNow },
  );
});

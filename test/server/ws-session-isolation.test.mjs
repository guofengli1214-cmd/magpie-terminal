// 0.4.0 需求 8：WS 侧（服务端第二道闸）的会话归属锁。
//
// 只验 `handleAgentRun` 对 `frame.sessionId` 的归属校验：
//   1. 带别的终端的会话 → 降级成空串（agent 按目标终端兜底），并记 AGENT_RUN_FOREIGN_SESSION。
//   2. 带本终端的会话 → 原样传下去。
//   3. 带不存在的会话 → 原样传下去（兜底由 agent 决定），不报错不崩。
//   4. 无 token / 非法帧 → 仍然是既有的 403 / BAD_FRAME。（回归一条）
//
// 真起一个服务（为了走真实的鉴权与帧路由），只把 agent 内核换成假实现
// （`createAgent` 注入点），因此不打真网关、不碰真 shell。

import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtemp } from "node:fs/promises";
import { startServer } from "../../src/server/http.mjs";
import { createSessionStore } from "../../src/ai/sessions.mjs";
import { WebSocket } from "ws";

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * 假 agent 内核：记录每次 start 收到的 aiSessionId，然后立刻回一帧 agent.done。
 * 只实现 ws.mjs 用到的几个方法（start / attach / stopAll / resolveApproval /
 * taskForSocket / taskForSession），不多做。
 */
function fakeAgentFactory() {
  const state = { starts: [], stopped: 0 };
  const agent = {
    start(args) {
      state.starts.push(args);
      if (typeof args.send === "function") {
        args.send({
          type: "agent.start",
          requestId: args.requestId,
          taskId: "t-fake",
          model: "fake/model",
          targetSessionId: args.sessionId,
        });
        args.send({
          type: "agent.done",
          requestId: args.requestId,
          taskId: "t-fake",
          text: "假任务",
          steps: 0,
          stopped: false,
          durationMs: 1,
        });
      }
      return { taskId: "t-fake", settled: true, state: () => ({}) };
    },
    resolveApproval() {
      return false;
    },
    stopAll() {
      state.stopped += 1;
    },
    taskForSocket() {
      return null;
    },
    attach() {
      return null;
    },
    taskForSession() {
      return null;
    },
  };
  return { agent, state };
}

/**
 * 起服务：会话存储用 mkdtemp 的隔离目录（MAGPIE_TERMINAL_CONFIG_PATH 指过去），
 * 日志走注入的收集器（AGENT_RUN_FOREIGN_SESSION 要在里面找）。
 */
async function withServer(fn, fake) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mt-wsiso-"));
  const previous = process.env.MAGPIE_TERMINAL_CONFIG_PATH;
  process.env.MAGPIE_TERMINAL_CONFIG_PATH = path.join(dir, "config.json");
  const port = await freePort();
  const logs = [];
  const aiSessions = createSessionStore({ log: () => {} });
  // 造一个假注册表壳（不打真 SSH）：handleAgentRun 要求目标终端在注册表里存在。
  // startServer 内部的 remote 是它自建的，这里直接替换它的 get（同一对象，ws.mjs 也在用）。
  const fakeRemote = {
    get(id) {
      if (id !== "pty-a" && id !== "pty-b") return null;
      return {
        id,
        kind: "remote",
        hostId: "h1",
        hostName: "host-1",
        host: "10.0.0.9",
        port: 22,
        cwd: "~",
        cols: 100,
        rows: 30,
        shell: { name: "ssh u@h", version: "unknown", path: "", fallback: false },
        recentOutput: "",
      };
    },
    create() {
      return null;
    },
    write() {
      return false;
    },
    resize() {
      return false;
    },
    close() {
      return false;
    },
    on() {},
    off() {},
    ensureExitHook() {},
    killAllSync() {},
    get size() {
      return 0;
    },
  };
  const handle = await startServer({
    port,
    log: (entry) => logs.push(entry),
    aiSessions,
    ...(fake ? { createAgent: () => fake.agent } : {}),
  });
  handle.remote.get = fakeRemote.get;
  try {
    return await fn({ port, handle, logs, aiSessions });
  } finally {
    // 客户端 ws.close() 之后立刻 handle.close() 在 Windows/node24 上会偶发 libuv 断言，
    // 与 test/server/ws-agent.test.mjs 一致：留一点收尾时间。
    await new Promise((resolve) => setTimeout(resolve, 80));
    await handle.close();
    if (previous === undefined) delete process.env.MAGPIE_TERMINAL_CONFIG_PATH;
    else process.env.MAGPIE_TERMINAL_CONFIG_PATH = previous;
  }
}

/** 连一条 WS，按需要发帧，收集所有回来的帧。 */
function connect(port, tokenOrUrl) {
  const url =
    typeof tokenOrUrl === "string" && tokenOrUrl.startsWith("ws://")
      ? tokenOrUrl
      : `ws://127.0.0.1:${port}/ws?token=${tokenOrUrl}`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const frames = [];
    const waiters = [];

    ws.addEventListener("message", (event) => {
      let frame;
      try {
        frame = JSON.parse(String(event.data));
      } catch {
        return;
      }
      frames.push(frame);
      for (const waiter of [...waiters]) {
        if (waiter.predicate(frame)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(frame);
        }
      }
    });
    ws.addEventListener("error", reject);
    ws.addEventListener("open", () =>
      resolve({
        ws,
        frames,
        send: (frame) => ws.send(JSON.stringify(frame)),
        waitFor(predicate, timeoutMs = 3000) {
          const existing = frames.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(
              () => rej(new Error(`timeout: ${frames.map((f) => f.type).join(",")}`)),
              timeoutMs,
            );
            waiters.push({
              predicate,
              resolve: (frame) => {
                clearTimeout(timer);
                res(frame);
              },
            });
          });
        },
        close: () => ws.close(),
        terminate: () => ws.terminate(),
      }),
    );
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ------------------------------------------------------------------ 1. 别家的会话 → 降级

test("需求8：agent.run 带别的终端的 sessionId → aiSessionId 降级为 ''，并记 AGENT_RUN_FOREIGN_SESSION", async () => {
  const fake = fakeAgentFactory();
  await withServer(async ({ port, handle, logs, aiSessions }) => {
    const foreign = await aiSessions.createSession({ terminalId: "pty-a", title: "A 的会话" });
    await aiSessions.flush();
    const client = await connect(port, handle.token);
    try {
      client.send({
        type: "agent.run",
        requestId: "r1",
        question: "在 B 上看看目录",
        sessionId: foreign.id,
        context: { sessionId: "pty-b" },
      });
      const done = await client.waitFor((f) => f.type === "agent.done");
      assert.equal(done.type, "agent.done");

      assert.equal(fake.state.starts.length, 1, "假 agent 应该被调了一次");
      const start = fake.state.starts[0];
      assert.equal(start.aiSessionId, "", `别家的会话必须降级成空串，实际 ${start.aiSessionId}`);
      assert.equal(start.sessionId, "pty-b", "目标终端仍是 B");
      assert.equal(start.terminal.id, "pty-b");
      assert.equal(start.terminal.hostName, "host-1", "终端归属来自目标 PTY 会话");
    } finally {
      client.close();
    }
    const hits = logs.filter((entry) => entry && entry.code === "AGENT_RUN_FOREIGN_SESSION");
    assert.equal(hits.length, 1, "必须记一条 AGENT_RUN_FOREIGN_SESSION");
    assert.equal(hits[0].level, "warn");
    assert.equal(hits[0].targetTerminalId, "pty-b");
    // 日志里只留前 12 位，不落完整 id（沿用脱敏口径）。
    assert.equal(hits[0].aiSessionId, foreign.id.slice(0, 12));
  }, fake);
});

// ------------------------------------------------------------------ 2. 本终端的会话 → 原样

test("需求8：agent.run 带本终端的 sessionId → aiSessionId 原样传下去（不记日志）", async () => {
  const fake = fakeAgentFactory();
  await withServer(async ({ port, handle, logs, aiSessions }) => {
    const own = await aiSessions.createSession({ terminalId: "pty-a", title: "A 的会话" });
    await aiSessions.flush();
    const client = await connect(port, handle.token);
    try {
      client.send({
        type: "agent.run",
        requestId: "r1",
        question: "接着问",
        sessionId: own.id,
        context: { sessionId: "pty-a" },
      });
      await client.waitFor((f) => f.type === "agent.done");
      assert.equal(fake.state.starts.length, 1);
      assert.equal(fake.state.starts[0].aiSessionId, own.id, "本终端的会话必须原样传下去");
      assert.equal(fake.state.starts[0].sessionId, "pty-a");
    } finally {
      client.close();
    }
    assert.equal(
      logs.filter((entry) => entry && entry.code === "AGENT_RUN_FOREIGN_SESSION").length,
      0,
      "本终端不该记 BELONGS_ELSEWHERE 日志",
    );
  }, fake);
});

// ------------------------------------------------------------------ 3. 不存在的会话 → 原样

test("需求8：agent.run 带不存在的 sessionId → 原样传下去，不报错不崩", async () => {
  const fake = fakeAgentFactory();
  await withServer(async ({ port, handle }) => {
    const client = await connect(port, handle.token);
    try {
      client.send({
        type: "agent.run",
        requestId: "r1",
        question: "随便问问",
        sessionId: "s-deadbeef",
        context: { sessionId: "pty-b" },
      });
      const done = await client.waitFor((f) => f.type === "agent.done");
      assert.equal(done.type, "agent.done", "不能因为会话不存在就报错");
      assert.equal(fake.state.starts.length, 1);
      assert.equal(fake.state.starts[0].aiSessionId, "s-deadbeef", "校验不了就照传（兜底交给 agent）");

      // 连接还活着：再发一条帧，仍然有回应。
      client.send({ type: "pty.attach", id: "no-such-session" });
      const err = await client.waitFor((f) => f.type === "pty.error");
      assert.equal(err.code, "SESSION_GONE");
    } finally {
      client.close();
    }
  }, fake);
});

// ------------------------------------------------------------------ 4. 回归：无 token / 非法帧

test("需求8 回归：无 token 的 upgrade 被拒（握手不成），非法帧仍是 BAD_FRAME", async () => {
  const fake = fakeAgentFactory();
  await withServer(async ({ port, handle }) => {
    await assert.rejects(
      () => connect(port, `ws://127.0.0.1:${port}/ws?token=wrong-token`),
      "错误 token 的连接必须被拒",
    );

    const client = await connect(port, handle.token);
    try {
      // agent.run 缺 question → zod 联合拒绝（旧行为）。
      client.send({ type: "agent.run", requestId: "r1", sessionId: "whatever" });
      const frame = await client.waitFor((f) => f.type === "pty.error");
      assert.equal(frame.code, "BAD_FRAME");
      assert.equal(fake.state.starts.length, 0, "非法帧绝不允许走到 agent.start");
    } finally {
      client.close();
    }
    await sleep(20);
  }, fake);
});

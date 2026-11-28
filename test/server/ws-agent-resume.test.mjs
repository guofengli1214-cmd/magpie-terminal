// 0.4.0 需求 7：WS 侧的断线语义锁。
//
// 锁三件事（真起一个服务，只是把 agent 内核换成假实现）：
//   1. 断线**不再**停任务（以前 socket close/error 会直接 task.stop({reason:"disconnect"})）。
//   2. agent.attach{aiSessionId} 能把新 socket 接到在跑的任务上，回 agent.state。
//   3. attach 之后同一 socket 的 agent.stop 仍然通（接管必须连带 bySocket 索引）。
//
// 不打真网关、不碰真 shell：`createAgent` 注入最小假内核。

import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtemp } from "node:fs/promises";
import { startServer } from "../../src/server/http.mjs";
// Node 20 没有全局 WebSocket（22 才有），用 ws 包提供的实现，接口兼容。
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
 * 假 agent 内核：记录 stop / attach 调用，`attach` 只认 s1。
 *
 * `runningTask` 是「正在跑的任务」，它的 stop 被调几次就是本卡要断言的「断线有没有杀任务」。
 */
function fakeAgentFactory() {
  const state = {
    stopped: 0,
    attachCalls: [],
    stopAllCalls: 0,
  };
  const runningTask = {
    taskId: "t1",
    settled: false,
    stop() {
      state.stopped += 1;
    },
  };
  const agent = {
    start() {
      return runningTask;
    },
    resolveApproval() {
      return false;
    },
    stopAll() {
      state.stopAllCalls += 1;
    },
    taskForSocket() {
      return runningTask;
    },
    attach({ aiSessionId, send, socket }) {
      state.attachCalls.push({ aiSessionId, hasSend: typeof send === "function", socket: Boolean(socket) });
      if (aiSessionId !== "s1") return null;
      return {
        taskId: "t1",
        state: {
          type: "agent.state",
          requestId: "r1",
          taskId: "t1",
          sessionId: "s1",
          status: "running",
          round: 1,
          steps: 2,
          startedAt: Date.now(),
          streaming: "",
          pendingApprovals: [],
        },
      };
    },
    taskForSession() {
      return null;
    },
  };
  return { agent, state, runningTask };
}

async function withServer(fn, fake) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mt-wsresume-"));
  const previous = process.env.MAGPIE_TERMINAL_CONFIG_PATH;
  process.env.MAGPIE_TERMINAL_CONFIG_PATH = path.join(dir, "config.json");
  const port = await freePort();
  const handle = await startServer({
    port,
    log: () => {},
    // 注入的是**工厂函数**（ws.mjs 里 `typeof opts.createAgent === "function"` 才用）。
    ...(fake ? { createAgent: () => fake.agent } : {}),
  });
  try {
    return await fn({ port, handle });
  } finally {
    // TASK-V4-F-FIX1 §4：客户端 ws.close() 之后立刻 handle.close() 在
    // Windows/node24 上会偶发 libuv 断言，给正在关闭的 socket 留一点收尾时间。
    await new Promise((resolve) => setTimeout(resolve, 80));
    await handle.close();
    if (previous === undefined) delete process.env.MAGPIE_TERMINAL_CONFIG_PATH;
    else process.env.MAGPIE_TERMINAL_CONFIG_PATH = previous;
  }
}

/** 连一条 WS，按需要发帧，收集所有回来的帧。 */
function connect(port, token) {
  return new Promise((resolve, reject) => {
    const url = `ws://127.0.0.1:${port}/ws?token=${token}`;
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
        waitFor(predicate, timeoutMs = 2000) {
          const existing = frames.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error(`timeout: ${frames.map((f) => f.type).join(",")}`)), timeoutMs);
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

// ------------------------------------------------------------------ 1. 断线不杀任务

test("需求7：客户端断开后服务端不再调 task.stop（断线不杀任务）", async () => {
  const fake = fakeAgentFactory();
  await withServer(async ({ port, handle }) => {
    const client = await connect(port, handle.token);
    // 发一条合法帧，确认这条 socket 真的进过业务路径。
    client.send({ type: "agent.attach", aiSessionId: "s1" });
    const state = await client.waitFor((f) => f.type === "agent.state");
    assert.equal(state.status, "running");

    client.terminate();
    await sleep(150);
    assert.equal(fake.state.stopped, 0, `断线不得停任务，实际 stop 调了 ${fake.state.stopped} 次`);
    assert.equal(fake.state.attachCalls.length, 1);
  }, fake);
});

// ------------------------------------------------------------------ 2. attach 回 agent.state

test("需求7：新连接发 agent.attach{aiSessionId:'s1'} → 收到 agent.state{status:'running'}", async () => {
  const fake = fakeAgentFactory();
  await withServer(async ({ port, handle }) => {
    const client = await connect(port, handle.token);
    try {
      client.send({ type: "agent.attach", aiSessionId: "s1" });
      const frame = await client.waitFor((f) => f.type === "agent.state");
      assert.equal(frame.type, "agent.state");
      assert.equal(frame.taskId, "t1");
      assert.equal(frame.sessionId, "s1");
      assert.equal(frame.status, "running");
      assert.deepEqual(frame.pendingApprovals, []);
      assert.equal(fake.state.attachCalls.length, 1);
      assert.equal(fake.state.attachCalls[0].aiSessionId, "s1");
      assert.equal(fake.state.attachCalls[0].hasSend, true, "attach 必须拿到新出口");
      assert.equal(fake.state.attachCalls[0].socket, true, "attach 必须带上 socket（供 stop 路由）");
    } finally {
      client.close();
    }
  }, fake);
});

// ------------------------------------------------------------------ 3. 找不到任务

test("需求7：agent.attach{aiSessionId:'nope'} → agent.error{code:'TASK_NOT_FOUND'}", async () => {
  const fake = fakeAgentFactory();
  await withServer(async ({ port, handle }) => {
    const client = await connect(port, handle.token);
    try {
      client.send({ type: "agent.attach", aiSessionId: "nope" });
      const frame = await client.waitFor((f) => f.type === "agent.error");
      assert.equal(frame.code, "TASK_NOT_FOUND");
      assert.equal(typeof frame.userText, "string");
      assert.equal(frame.userText.length > 0, true);
    } finally {
      client.close();
    }
  }, fake);
});

// ------------------------------------------------------------------ 4. 帧校验

test("需求7：agent.attach 缺 aiSessionId 或空串 → 仍是 BAD_FRAME", async () => {
  const fake = fakeAgentFactory();
  await withServer(async ({ port, handle }) => {
    const client = await connect(port, handle.token);
    try {
      client.send({ type: "agent.attach" });
      const missing = await client.waitFor((f) => f.type === "pty.error" && f.code === "BAD_FRAME");
      assert.equal(missing.code, "BAD_FRAME");

      // 空串与超长也要被 zod 挡住（min(1).max(64)）。
      client.send({ type: "agent.attach", aiSessionId: "" });
      const empty = await client.waitFor(
        (f) => f.type === "pty.error" && f.code === "BAD_FRAME" && client.frames.filter((x) => x.type === "pty.error").length >= 2,
      );
      assert.equal(empty.code, "BAD_FRAME");
      assert.equal(fake.state.attachCalls.length, 0, "非法帧绝不允许走到 agent.attach");
    } finally {
      client.close();
    }
  }, fake);
});

// ------------------------------------------------------------------ 5. 接管后 stop 通道还通

test("需求7：attach 之后同一 socket 的 agent.stop → 任务的 stop 被调用一次", async () => {
  const fake = fakeAgentFactory();
  await withServer(async ({ port, handle }) => {
    const client = await connect(port, handle.token);
    try {
      client.send({ type: "agent.attach", aiSessionId: "s1" });
      await client.waitFor((f) => f.type === "agent.state");

      client.send({ type: "agent.stop", requestId: "r-stop" });
      await sleep(120);
      assert.equal(fake.state.stopped, 1, `接管后 stop 必须通，实际 ${fake.state.stopped} 次`);
    } finally {
      client.close();
    }
  }, fake);
});

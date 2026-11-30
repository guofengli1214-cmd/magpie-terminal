// 0.5.0：孤儿回收要认「这个终端里还有 AI 任务在跑」。
//
// 真机缺陷链：AI 跑长命令时整页刷新 → SESSION_ORPHANED（10 秒宽限）→ 到期
// SESSION_ORPHAN_EXPIRED → PTY 被 close → 下一条命令 EXEC_UNSUPPORTED
// （"pty sentinel probe failed"）→ AGENT_DONE。
//
// 根因：`checkExpired(id)` 里的 id 是**终端 PTY id**，旧代码却用
// `agent.taskForSession(id)`（查 **AI 会话 id** 的索引）→ 两个 id 空间不相交，
// 永远 miss，保护形同虚设。本文件锁四件事：
//   1. 有在跑任务（taskForTerminal 命中）时**不回收**：没有 SESSION_ORPHAN_EXPIRED、PTY 没被 close。
//   2. 没在跑任务时照常回收：SESSION_ORPHAN_EXPIRED 出现、registry.close(pty-1) 被调用。
//   3. 老假 agent 根本没有 taskForTerminal 也不崩（typeof 防御），按「没任务」回收。
//   4. 新方法真被调用，且**从未**用 AI 会话 id 去查（taskForSession 调用为空）。
//
// 基建照抄 test/server/ws-session-isolation.test.mjs（freePort / withServer / connect /
// 换掉 fakeRemote.get 造出 pty-1）。定时器用的是生产常量 ORPHAN_GRACE_MS = 10000，
// 本卡不允许为了跑得快改常量（会动生产行为），所以三条用例各等 10s + 1.5s。

import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtemp } from "node:fs/promises";
import { startServer } from "../../src/server/http.mjs";
import { ORPHAN_GRACE_MS } from "../../src/server/ws.mjs";
import { createSessionStore } from "../../src/ai/sessions.mjs";
import { WebSocket } from "ws";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 宽限期 + 一点余量（close 还有约 1.07 秒的延迟，日志在 close 之前就打）。 */
const WAIT_MS = ORPHAN_GRACE_MS + 1500;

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
 * 假 agent 内核。
 *
 * `withTaskForTerminal` 控制「这个终端里有没有在跑的任务」：
 *   - true  → 实现 taskForTerminal(id)，pty-1 返回一个 truthy 的任务
 *   - false → 返回 null
 *   - "absent" → **完全不实现** taskForTerminal（老假 agent 的形状）
 *
 * state.terminalCalls 记录 taskForTerminal 的入参，state.sessionCalls 记录
 * taskForSession 的入参 —— 用来证明走的是新方法、而且没有再用 AI 会话 id 去查。
 */
function fakeAgentFactory({ withTaskForTerminal = true } = {}) {
  const state = {
    terminalCalls: [],
    sessionCalls: [],
    starts: 0,
    stopped: 0,
  };
  const runningTask = { taskId: "t-pty-1", settled: false };
  const agent = {
    start(args) {
      state.starts += 1;
      if (typeof args.send === "function") {
        args.send({
          type: "agent.start",
          requestId: args.requestId,
          taskId: runningTask.taskId,
          model: "fake/model",
          targetSessionId: args.sessionId,
        });
      }
      return runningTask;
    },
    resolveApproval() {
      return false;
    },
    stopAll() {},
    taskForSocket() {
      return null;
    },
    attach() {
      return null;
    },
    taskForSession(sessionId) {
      state.sessionCalls.push(sessionId);
      return null;
    },
  };
  if (withTaskForTerminal !== "absent") {
    agent.taskForTerminal = (terminalId) => {
      state.terminalCalls.push(terminalId);
      if (withTaskForTerminal === true && terminalId === "pty-1") return runningTask;
      return null;
    };
  }
  return { agent, state };
}

/**
 * 起服务。会话存储用 mkdtemp 的隔离目录，日志走注入的收集器
 * （SESSION_ORPHANED / SESSION_ORPHAN_EXPIRED 要在里面找）。
 */
async function withServer(fn, fake) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mt-wsorphan-"));
  const previous = process.env.MAGPIE_TERMINAL_CONFIG_PATH;
  process.env.MAGPIE_TERMINAL_CONFIG_PATH = path.join(dir, "config.json");
  const port = await freePort();
  const logs = [];
  const aiSessions = createSessionStore({ log: () => {} });
  // 假注册表壳（不打真 SSH）：只要 pty-1 在，pty.attach 就能回 session.resumed。
  // `closed` 记录 registry.close(id) 的入参 —— 回收到底有没有真的关掉 PTY。
  const closed = [];
  const fakeRemote = {
    closed,
    get(id) {
      if (id !== "pty-1") return null;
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
    close(id) {
      closed.push(id);
      return true;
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
    // 注入的是**工厂函数**（ws.mjs 里 `typeof opts.createAgent === "function"` 才用）。
    ...(fake ? { createAgent: () => fake.agent } : {}),
  });
  // startServer 内部的 remote 就是同一个对象，直接换掉 get / close（ws.mjs 也在用）。
  handle.remote.get = fakeRemote.get;
  handle.remote.close = fakeRemote.close;
  try {
    return await fn({ port, handle, logs, aiSessions, closed });
  } finally {
    // 客户端 ws.close() 之后立刻 handle.close() 在 Windows/node24 上会偶发 libuv 断言。
    await sleep(80);
    await handle.close();
    if (previous === undefined) delete process.env.MAGPIE_TERMINAL_CONFIG_PATH;
    else process.env.MAGPIE_TERMINAL_CONFIG_PATH = previous;
  }
}

/** 连一条 WS，按需要发帧，收集所有回来的帧。 */
function connect(port, token) {
  const url = `ws://127.0.0.1:${port}/ws?token=${token}`;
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

/** 走完「连上 → pty.attach pty-1 → 拿到 session.resumed → 断开」这一段。 */
async function attachThenDrop(port, token) {
  const client = await connect(port, token);
  let resumedId = null;
  try {
    client.send({ type: "pty.attach", id: "pty-1" });
    const resumed = await client.waitFor((f) => f.type === "session.resumed");
    resumedId = resumed.id;
    assert.equal(resumedId, "pty-1");
  } finally {
    client.close();
  }
  // 等 socket 真的关掉（服务端 close 事件 → orphanOwnedBy 起 10 秒定时器）。
  await sleep(200);
  return resumedId;
}

const codesOf = (logs, code) => logs.filter((entry) => entry && entry.code === code);

// ------------------------------------------------------------------ 1. 有任务时不回收

test("0.5.0：终端里有 AI 任务在跑 → 宽限到期也不回收 PTY（没有 SESSION_ORPHAN_EXPIRED）", async () => {
  const fake = fakeAgentFactory({ withTaskForTerminal: true });
  await withServer(async ({ port, handle, logs, closed }) => {
    await attachThenDrop(port, handle.token);
    assert.equal(codesOf(logs, "SESSION_ORPHANED").length, 1, "断开必须先把会话标成孤儿");

    await sleep(WAIT_MS);

    assert.equal(
      codesOf(logs, "SESSION_ORPHAN_EXPIRED").length,
      0,
      `任务在跑时不许回收，日志：${logs.map((e) => e.code).join(",")}`,
    );
    assert.deepEqual(closed, [], "任务在跑时 registry.close(id) 一次都不许调");
    assert.ok(handle.remote.get("pty-1"), "PTY 还活着：刷新之后 AI 那条命令才有回显可 probe");
    // 定时器是「顺延」，不是「取消」：这条会话还挂在 ownership 里等下一轮。
    assert.equal(codesOf(logs, "SESSION_ORPHANED").length, 1, "顺延不重复记 SESSION_ORPHANED");
    assert.ok(fake.state.terminalCalls.length >= 1, "至少查过一次 taskForTerminal");
  }, fake);
});

// ------------------------------------------------------------------ 2. 没任务时照常回收

test("0.5.0：终端里没有在跑的任务 → 宽限到期照常回收（SESSION_ORPHAN_EXPIRED + close）", async () => {
  const fake = fakeAgentFactory({ withTaskForTerminal: false });
  await withServer(async ({ port, handle, logs, closed }) => {
    await attachThenDrop(port, handle.token);
    assert.equal(codesOf(logs, "SESSION_ORPHANED").length, 1);

    await sleep(WAIT_MS);

    const expired = codesOf(logs, "SESSION_ORPHAN_EXPIRED");
    assert.equal(expired.length, 1, `没任务时必须照常回收，日志：${logs.map((e) => e.code).join(",")}`);
    assert.equal(expired[0].sessionId, "pty-1");
    assert.equal(expired[0].level, "info");
    assert.deepEqual(closed, ["pty-1"], "没任务时必须真的把 PTY 关掉");
  }, fake);
});

// ------------------------------------------------------------------ 3. 老假 agent 没有新方法

test("0.5.0：假 agent 完全没有 taskForTerminal 也不崩（走「没任务」逻辑照常回收）", async () => {
  const fake = fakeAgentFactory({ withTaskForTerminal: "absent" });
  assert.equal("taskForTerminal" in fake.agent, false, "本用例的假 agent 必须没有这个方法");
  await withServer(async ({ port, handle, logs, closed }) => {
    await attachThenDrop(port, handle.token);
    assert.equal(codesOf(logs, "SESSION_ORPHANED").length, 1);

    await sleep(WAIT_MS);

    // 没 TypeError、没把 socket 队列钉死：回收照常走完。
    assert.equal(
      codesOf(logs, "SESSION_ORPHAN_EXPIRED").length,
      1,
      `没有 taskForTerminal 时必须安全降级成「没任务」，日志：${logs.map((e) => e.code).join(",")}`,
    );
    assert.deepEqual(closed, ["pty-1"], "降级后照常回收");
    assert.equal(fake.state.sessionCalls.length, 0, "也不许退回去用 taskForSession 兜底");
  }, fake);
});

// ------------------------------------------------------------------ 4. 新方法真被调用

test("0.5.0：回收走的是 taskForTerminal(终端 id)，从不拿 AI 会话 id 调 taskForSession", async () => {
  const fake = fakeAgentFactory({ withTaskForTerminal: false });
  await withServer(async ({ port, handle, logs }) => {
    await attachThenDrop(port, handle.token);
    await sleep(WAIT_MS);

    assert.ok(fake.state.terminalCalls.length >= 1, "taskForTerminal 必须被调用过");
    assert.ok(
      fake.state.terminalCalls.every((id) => id === "pty-1"),
      `taskForTerminal 只该收到终端 PTY id，实际：${JSON.stringify(fake.state.terminalCalls)}`,
    );
    assert.ok(fake.state.terminalCalls.includes("pty-1"), "入参里必须出现过 pty-1");
    assert.deepEqual(
      fake.state.sessionCalls,
      [],
      `旧代码那条 taskForSession(id) 路径必须彻底不再被走，实际：${JSON.stringify(fake.state.sessionCalls)}`,
    );
    // 顺带确认这一轮真的回收了（否则「没调用」可能只是没跑到那一步）。
    assert.equal(codesOf(logs, "SESSION_ORPHAN_EXPIRED").length, 1);
  }, fake);
});

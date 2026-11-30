// 0.5.0 需求 2.3：四个流式帧（text / reasoning / done / error）都带 `round`。
//
// 为什么要这组：`agent.text` / `agent.reasoning` / `agent.done` / `agent.error`
// 以前不带 round，前端只能自己猜当前轮 —— 猜错就是用户看到的「回复落到错的
// 轮次」。`agent.state` 与 `agent.step` 早就带了，这里只锁这四条。
//
// 打本地 stub 网关（不连真网关）：它按 OpenAI 兼容协议回 SSE，带一段
// `reasoning_content`（否则 `agent.reasoning` 根本不会发）。真实 SDK
// （streamText / @ai-sdk/openai-compatible）全程参与，所以断言的是最终帧。

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { createAgentRunner } from "../../src/ai/agent.mjs";
import { CONFIG_PATH_ENV } from "../../src/config/store.mjs";

const ENV_URL = "MAGPIE_TERMINAL_GATEWAY_URL";
const MODEL_ID = "m/round";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(check, timeoutMs = 8000, stepMs = 20) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return true;
    await sleep(stepMs);
  }
  return false;
}

function sseChunk(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/** 一段「思考 + 正文」的正常 SSE。 */
function streamedReply(model) {
  return [
    sseChunk({
      id: "c-round",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "先看看目录。" } }],
    }),
    sseChunk({
      id: "c-round",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: { content: "目录里有两个文件。" } }],
    }),
    sseChunk({
      id: "c-round",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    }),
    sseChunk({
      id: "c-round",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    "data: [DONE]\n\n",
  ];
}

/**
 * 起本地 stub 网关。
 * `fail: true` 时对 chat/completions 直接回 500（触发 agent 的 fail()）。
 */
function startStubGateway({ fail = false } = {}) {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method === "GET" && req.url.startsWith("/v1/models")) {
        const payload = JSON.stringify({ data: [{ id: MODEL_ID, magpie_label: "Round" }] });
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
        res.end(payload);
        return;
      }
      if (req.method === "POST" && req.url.startsWith("/v1/chat/completions")) {
        if (fail) {
          const payload = JSON.stringify({ error: { message: "stub gateway always fails" } });
          res.writeHead(500, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
          res.end(payload);
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        for (const line of streamedReply(MODEL_ID)) res.write(line);
        res.end();
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
    });
  });
  return new Promise((resolve) => {
    server.listen({ host: "127.0.0.1", port: 0 }, () =>
      resolve({
        server,
        url: `http://127.0.0.1:${server.address().port}`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      }),
    );
  });
}

async function withGateway(url, fn) {
  const previous = process.env[ENV_URL];
  process.env[ENV_URL] = url;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[ENV_URL];
    else process.env[ENV_URL] = previous;
  }
}

/** 隔离的配置目录：agent 落盘会话时不碰用户真状态目录。 */
async function withStateDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mt-round-frames-"));
  const previous = process.env[CONFIG_PATH_ENV];
  process.env[CONFIG_PATH_ENV] = path.join(dir, "config.json");
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[CONFIG_PATH_ENV];
    else process.env[CONFIG_PATH_ENV] = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

function makeSend() {
  const frames = [];
  const send = (frame) => frames.push(frame);
  send.frames = frames;
  send.ofType = (type) => frames.filter((frame) => frame.type === type);
  return send;
}

function fakeRunner() {
  return {
    async run() {
      return { ok: true, exitCode: 0, output: "", truncated: false };
    },
    async probe() {
      return true;
    },
    dispose() {},
  };
}

/** 跑一轮，等收尾帧。 */
async function runOnce({ send, logs = [], config = { autonomy: "balanced", allowlist: [] } }) {
  const agent = createAgentRunner({ log: (entry) => logs.push(entry), runner: fakeRunner() });
  agent.start({ requestId: "r1", question: "看看这里有什么", model: MODEL_ID, socket: {}, send, config });
  const settled = await waitUntil(
    () => send.ofType("agent.done").length > 0 || send.ofType("agent.error").length > 0,
  );
  assert.ok(settled, "agent 必须有收尾帧（done 或 error）");
  return send;
}

test("agent.text / agent.reasoning / agent.done 三个帧都带 round === 1", async () => {
  const stub = await startStubGateway();
  try {
    await withGateway(stub.url, () =>
      withStateDir(async () => {
        const send = makeSend();
        await runOnce({ send });

        const text = send.ofType("agent.text");
        const reasoning = send.ofType("agent.reasoning");
        const done = send.ofType("agent.done");
        assert.ok(text.length >= 1, "必须真的收到 agent.text（stub 回了正文）");
        assert.equal(reasoning.length, 1, "stub 回了 reasoning_content，必须有一帧 agent.reasoning");
        assert.equal(done.length, 1);

        for (const frame of [...text, ...reasoning, ...done]) {
          assert.equal(frame.round, 1, `${frame.type} 必须带 round（实际 ${JSON.stringify(frame.round)}）`);
        }
        // 原有 key 一个都不能少（加字段不能改形状）。
        for (const frame of text) {
          assert.equal(typeof frame.requestId, "string");
          assert.equal(typeof frame.taskId, "string");
          assert.equal(typeof frame.text, "string");
        }
        assert.equal(typeof reasoning[0].text, "string");
        for (const key of ["requestId", "taskId", "text", "steps", "stopped", "durationMs"]) {
          assert.ok(Object.prototype.hasOwnProperty.call(done[0], key), `agent.done 少了 ${key}`);
        }
      }),
    );
  } finally {
    await stub.close();
  }
});

test("注入的 stream 抛错 → agent.error 帧带 round === 1（且不带 agent.done）", async () => {
  // 用注入的 streamTextFn 直接抛：这条路径就是 `fail({code:"AGENT_FAILED"})` 的触发点
  // （`agent.error` 那一帧不在真网关的 SSE 分支里发）。
  await withStateDir(async () => {
    const send = makeSend();
    const logs = [];
    const agent = createAgentRunner({
      log: (entry) => logs.push(entry),
      runner: fakeRunner(),
      streamTextFn: async () => {
        throw new Error("stub stream exploded");
      },
    });
    agent.start({
      requestId: "r1",
      question: "看看这里有什么",
      model: MODEL_ID,
      socket: {},
      send,
      config: { autonomy: "balanced", allowlist: [] },
    });
    const settled = await waitUntil(() => send.ofType("agent.error").length > 0 || send.ofType("agent.done").length > 0);
    assert.ok(settled, "agent 必须有收尾帧");

    const errors = send.ofType("agent.error");
    assert.equal(errors.length, 1, "必须恰好一条 agent.error");
    assert.equal(send.ofType("agent.done").length, 0, "失败时不许再发 done");
    assert.equal(errors[0].code, "AGENT_FAILED");
    assert.equal(errors[0].round, 1, "agent.error 必须带 round");
    // 原有 key 一个都不能少。
    assert.equal(typeof errors[0].requestId, "string");
    assert.equal(typeof errors[0].taskId, "string");
    assert.equal(typeof errors[0].userText, "string");
  });
});

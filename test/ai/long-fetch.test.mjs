// 长任务 fetch 的行为锁（PROTOCOL-AGENT.md §6.9）。
//
// 为什么要这组测试：Node 内置 fetch（undici）对响应体两次数据块之间的间隔硬编码了
// 默认 `bodyTimeout = 300_000 ms`，AI 跑长命令时 SSE 流静止会被掐断，表现为「任务
// 跑到一半断了」。`src/ai/long-fetch.mjs` 用 node:http 自造 fetch 并 `req.setTimeout(0)`
// 去掉这个空闲超时。这里逐条锁住：不空闲断、空闲开关真的生效、abort 能中止、
// 不该自己接管的请求一律转交原生。
//
// 全部打本地 127.0.0.1 的临时 node:http 服务器，不连真网关。

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createLongFetch } from "../../src/ai/long-fetch.mjs";

/**
 * 起一个本地服务器，handler 拿到 (req, res)。
 * 返回 { url, server, close }，close 保证 socket 全清掉、不挂住测试进程。
 */
async function startServer(handler) {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    server,
    url: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections?.();
      server.close();
      try {
        await once(server, "close");
      } catch {
        /* 已经关了 */
      }
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("基本 GET：状态码、正文、content-type 都对", async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("hello long fetch");
  });
  try {
    const fetchLong = createLongFetch();
    const resp = await fetchLong(`${srv.url}/hi`);
    assert.equal(resp.status, 200);
    assert.match(resp.headers.get("content-type"), /text\/plain/);
    assert.equal(await resp.text(), "hello long fetch");
  } finally {
    await srv.close();
  }
});

test("POST 字符串 body 原样到达，content-length 等于字节数", async () => {
  let seen = null;
  const srv = await startServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      seen = { method: req.method, body, headers: req.headers };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  try {
    const payload = '{"zh":"中文测试","n":1}';
    const fetchLong = createLongFetch();
    const resp = await fetchLong(`${srv.url}/post`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
    });
    assert.equal(resp.status, 200);
    await resp.text();
    assert.equal(seen.method, "POST");
    assert.equal(seen.body, payload);
    assert.equal(seen.headers["content-length"], String(Buffer.byteLength(payload)));
    // 不该让对端压缩，省得自己解压。
    assert.equal(seen.headers["accept-encoding"], "identity");
  } finally {
    await srv.close();
  }
});

test("默认不因空闲断开：静默 1500ms 后的第二块也必须收到", async () => {
  const QUIET_MS = 1500;
  const srv = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: first\n\n");
    setTimeout(() => {
      res.write("data: second\n\n");
      res.end();
    }, QUIET_MS);
  });
  try {
    const started = Date.now();
    const fetchLong = createLongFetch(); // 不传 idleTimeoutMs → 默认 0
    const resp = await fetchLong(`${srv.url}/sse`, { headers: { accept: "text/event-stream" } });
    assert.equal(resp.status, 200);

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    const elapsed = Date.now() - started;

    // 断言到「第二块内容真的收到了」，不是只断言不抛。
    assert.match(text, /data: first/);
    assert.match(text, /data: second/);
    assert.ok(elapsed >= 1400, `应至少跨过静默期，实际 ${elapsed}ms`);
  } finally {
    await srv.close();
  }
});

test("idleTimeoutMs 真的生效：静默超时后读流失败且错误含 idle timeout", async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: first\n\n");
    setTimeout(() => {
      // 大概率来不及走到这里；走到了也不会让断言变绿。
      res.write("data: second\n\n");
      res.end();
    }, 1500);
  });
  try {
    const fetchLong = createLongFetch({ idleTimeoutMs: 300 });
    const resp = await fetchLong(`${srv.url}/sse`);
    const reader = resp.body.getReader();
    let err = null;
    try {
      while (true) {
        const { done } = await reader.read();
        if (done) break;
      }
    } catch (e) {
      err = e;
    }
    assert.ok(err, "空闲超时必须让读流失败");
    assert.match(String(err.message), /idle timeout/i);
    // 读流已经废了，把底层连接收掉。
    try {
      await reader.cancel();
    } catch {
      /* 已经断了 */
    }
  } finally {
    await srv.close();
  }
});

test("abortSignal 能中止：发头后静默，abort 后读流必须失败且不挂住", async () => {
  const controller = new AbortController();
  const srv = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: first\n\n");
    // 之后再也不发东西，靠 abort 收场。
  });
  try {
    const fetchLong = createLongFetch();
    setTimeout(() => controller.abort(), 100);
    let err = null;
    try {
      const resp = await fetchLong(`${srv.url}/sse`, { signal: controller.signal });
      const reader = resp.body.getReader();
      while (true) {
        const { done } = await reader.read();
        if (done) break;
      }
    } catch (e) {
      err = e;
    }
    assert.ok(err, "abort 之后读流必须失败，不能挂住");
  } finally {
    if (!controller.signal.aborted) controller.abort();
    await srv.close();
  }
});

test("非字符串 body 转交 baseFetch", async () => {
  const calls = [];
  const fakeBaseFetch = async (input, init) => {
    calls.push({ input, init });
    return new Response("sd", { status: 200, headers: { "content-type": "text/plain" } });
  };
  const fetchLong = createLongFetch({ baseFetch: fakeBaseFetch });
  const form = new FormData();
  form.append("k", "v");
  // 用一个必定连不上的地址：只要它没被 baseFetch 接管，这条就会失败。
  const resp = await fetchLong("http://127.0.0.1:1/upload", { method: "POST", body: form });
  assert.equal(calls.length, 1, "baseFetch 应被调用一次");
  assert.equal(calls[0].init.body, form);
  assert.equal(await resp.text(), "sd");

  // 顺带覆盖另外两种「不接管」的情形：非 http(s) 协议、认不出的 input。
  await fetchLong("data:text/plain,hi");
  await fetchLong({ weird: true });
  assert.equal(calls.length, 3);
  // 等待一小段时间，确认没有残留的定时器 / socket 把进程挂住。
  await sleep(10);
});

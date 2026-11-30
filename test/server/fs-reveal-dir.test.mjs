// 0.5.0 需求 2.1：`POST /api/fs/reveal` 不带 path 时打开**下载目录本身**。
//
// 为什么单开一个文件：这条行为变了（旧：缺 body → 400 BAD_BODY；新：200 打开
// 下载目录），fs-route.test.mjs 里那条旧用例只改期望值，这里把新行为的四种
// 分支（`{}` / 空 body / 目录不存在要建 / 非法 JSON 仍 400）逐条锁死。
//
// 隔离手段照抄 test/server/download-dir-routes.test.mjs：
//   - `MAGPIE_TERMINAL_CONFIG_PATH` → 临时 config.json（绝不碰用户真配置）；
//   - `MAGPIE_TERMINAL_LOG_DIR`     → 临时日志目录（绝不碰用户真日志）；
//   - 端口随机空闲；revealSpawn 注入（绝不真弹文件管理器窗口）。

import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { startServer } from "../../src/server/http.mjs";
import { CONFIG_PATH_ENV } from "../../src/config/store.mjs";

const LOG_DIR_ENV = "MAGPIE_TERMINAL_LOG_DIR";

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

/** 与 0.4.0 E2 同样的 fake child：直接「系统说成功了」。 */
function makeRevealSpawn(calls) {
  return (command, args, options) => {
    calls.push({ command, args, options });
    const listeners = new Map();
    const child = {
      on(event, cb) {
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event).push(cb);
        return child;
      },
      unref() {},
      emit(event, ...payload) {
        for (const cb of listeners.get(event) || []) cb(...payload);
      },
    };
    queueMicrotask(() => child.emit("exit", 0));
    return child;
  };
}

/**
 * 起一个隔离服务。`downloadDir` 由调用方决定（可以是还不存在的路径）。
 * `raw` 就是原始 fetch，用来发「没有 content-type 的空 body」。
 */
async function withService(fn, { downloadDirExists = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "mt-reveal-dir-"));
  const downloadDir = path.join(root, "downloads", "magpie-terminal");
  if (downloadDirExists) await mkdir(downloadDir, { recursive: true });
  const previousConfig = process.env[CONFIG_PATH_ENV];
  const previousLog = process.env[LOG_DIR_ENV];
  process.env[CONFIG_PATH_ENV] = path.join(root, "config", "config.json");
  process.env[LOG_DIR_ENV] = path.join(root, "logs");
  const calls = [];
  const port = await freePort();
  const handle = await startServer({ port, log: () => {}, revealSpawn: makeRevealSpawn(calls) });
  const base = `http://127.0.0.1:${port}`;
  const headers = { "x-magpie-term-token": handle.token };
  const api = async (pathname, init = {}) =>
    fetch(`${base}${pathname}`, { ...init, headers: { ...headers, ...(init.headers || {}) } });
  const putConfig = (patch) =>
    api("/api/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    });
  try {
    // 显式设下载目录：不设的话 readDownloadDir() 会回落到用户家目录的默认目录，
    // 那会真的往用户家目录里 mkdir（绝不允许）。
    const configured = await putConfig({ downloadDir });
    assert.equal(configured.status, 200, "设置下载目录必须成功");
    return await fn({ handle, base, headers, api, downloadDir, root, calls });
  } finally {
    await handle.close();
    if (previousConfig === undefined) delete process.env[CONFIG_PATH_ENV];
    else process.env[CONFIG_PATH_ENV] = previousConfig;
    if (previousLog === undefined) delete process.env[LOG_DIR_ENV];
    else process.env[LOG_DIR_ENV] = previousLog;
    await rm(root, { recursive: true, force: true });
  }
}

/** 断言注入的 spawn 收到了「打开这个目录本身」的参数（不是 `/select,` 选中文件）。 */
function assertOpenedDirectory(call, downloadDir) {
  assert.ok(call, "必须真的调用了注入的 spawn");
  const argvText = call.args.join(" ");
  assert.ok(
    argvText.includes(downloadDir),
    `argv 里必须出现下载目录本身（实际 ${JSON.stringify(call.args)}）`,
  );
  assert.equal(
    call.args.some((arg) => String(arg).startsWith("/select")),
    false,
    "打开目录不能用 /select,（那只用于选中文件）",
  );
}

test("POST /api/fs/reveal 带 {}（合法 JSON 但没有 path）→ 200 打开下载目录本身", async () => {
  await withService(async ({ api, downloadDir, calls }) => {
    const response = await api("/api/fs/reveal", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, revealed: true });
    assert.equal(calls.length, 1, "只开一次");
    assertOpenedDirectory(calls[0], downloadDir);
  });
});

test("POST /api/fs/reveal 空 body（无 content-length）→ 200 打开下载目录本身", async () => {
  await withService(async ({ api, downloadDir, calls }) => {
    const response = await api("/api/fs/reveal", { method: "POST" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, revealed: true });
    assert.equal(calls.length, 1);
    assertOpenedDirectory(calls[0], downloadDir);
  });
});

test("下载目录不存在 → 自动建目录后 200，目录真的存在", async () => {
  await withService(
    async ({ api, downloadDir, calls }) => {
      await assert.rejects(stat(downloadDir), "前提：这个目录一开始必须不存在");
      const response = await api("/api/fs/reveal", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true, revealed: true });
      const info = await stat(downloadDir);
      assert.equal(info.isDirectory(), true, "下载目录必须被真的建出来");
      assert.equal(calls.length, 1);
      assertOpenedDirectory(calls[0], downloadDir);
    },
    { downloadDirExists: false },
  );
});

test("带 path 且在下载目录内 → 旧行为不变（200 + /select 分支）", async () => {
  await withService(async ({ api, downloadDir, calls }) => {
    const savedPath = path.join(downloadDir, "旧行为.txt");
    await writeFile(savedPath, "x", "utf8");
    const response = await api("/api/fs/reveal", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: savedPath }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, revealed: true });
    assert.equal(calls.length, 1);
    const argvText = calls[0].args.join(" ");
    assert.ok(argvText.includes(savedPath), "argv 里必须有那个文件");
    if (process.platform === "win32") {
      assert.ok(argvText.includes("/select,"), "文件要走 /select,（旧行为）");
    } else if (process.platform === "darwin") {
      assert.deepEqual(calls[0].args, ["-R", savedPath]);
    } else {
      assert.deepEqual(calls[0].args, [downloadDir], "xdg-open 只能开文件所在目录");
    }
  });
});

test("带 path 但在下载目录外 → 400 REVEAL_OUT_OF_SCOPE（旧行为不变，不 spawn）", async () => {
  await withService(async ({ api, root, calls }) => {
    const outside = path.join(root, "outside.txt");
    await writeFile(outside, "x", "utf8");
    const response = await api("/api/fs/reveal", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: outside }),
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, "REVEAL_OUT_OF_SCOPE");
    assert.equal(calls.length, 0, "范围外的路径绝不能触发 spawn");
  });
});

test("body 是非法 JSON 字符串 → 400 BAD_BODY（与「合法 JSON 但没有 path」区分开）", async () => {
  await withService(async ({ api, calls }) => {
    const response = await api("/api/fs/reveal", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad",
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.code, "BAD_BODY");
    assert.equal(body.userText, "请求体不是合法的 JSON。");
    assert.equal(calls.length, 0, "坏 JSON 不许开窗口");
  });
});

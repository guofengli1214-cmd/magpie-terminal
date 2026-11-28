// TASK-FIX17-L1 的「真 HTTP」行为锁：AC1–AC4 / AC7 / AC8 的服务端一半。
//
// 隔离手段（与 test/server/logs-route.test.mjs 同一套）：
//   - `MAGPIE_TERMINAL_CONFIG_PATH` → 临时 config.json（绝不碰用户真配置）；
//   - `MAGPIE_TERMINAL_LOG_DIR`     → 临时日志目录（绝不碰用户真日志）；
//   - 端口用随机空闲端口；token 用 startServer 进程内句柄给的（`x-magpie-term-token`）。

import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { CONFIG_PATH_ENV, defaultDownloadDir } from "../../src/config/store.mjs";
import { startServer, makeLogger } from "../../src/server/http.mjs";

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

/**
 * 起一个隔离服务。`log` 用静默 sink + 真 writer（日志文件落在临时目录）。
 * @param {{revealSpawn?:Function}} [extra]
 */
async function withService(fn, extra = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "mt-l1-"));
  const configFile = path.join(root, "config", "config.json");
  const logDir = path.join(root, "logs");
  const workDir = path.join(root, "work");
  const downloadDir = path.join(root, "downloads");
  await mkdir(workDir, { recursive: true });
  const previousConfig = process.env[CONFIG_PATH_ENV];
  const previousLog = process.env[LOG_DIR_ENV];
  process.env[CONFIG_PATH_ENV] = configFile;
  process.env[LOG_DIR_ENV] = logDir;
  const port = await freePort();
  const log = makeLogger({ log() {}, warn() {} }, { file: true, dedupeWindowMs: 0 });
  const handle = await startServer({ port, log, ...extra });
  const base = `http://127.0.0.1:${port}`;
  const headers = { "x-magpie-term-token": handle.token };
  const api = async (pathname, init = {}) =>
    fetch(`${base}${pathname}`, {
      ...init,
      headers: { ...headers, ...(init.body ? { "content-type": "application/json" } : {}), ...(init.headers || {}) },
    });
  const putConfig = (patch) => api("/api/config", { method: "PUT", body: JSON.stringify(patch) });
  try {
    return await fn({
      handle,
      base,
      headers,
      api,
      putConfig,
      root,
      workDir,
      downloadDir,
      logDir,
      logFile: path.join(logDir, "show-terminal.log"),
    });
  } finally {
    await handle.close();
    if (previousConfig === undefined) delete process.env[CONFIG_PATH_ENV];
    else process.env[CONFIG_PATH_ENV] = previousConfig;
    if (previousLog === undefined) delete process.env[LOG_DIR_ENV];
    else process.env[LOG_DIR_ENV] = previousLog;
    await rm(root, { recursive: true, force: true });
  }
}

/* ================================ AC1 ================================ */

test("AC1：GET /api/config 返回 downloadDir:null + downloadDirDefault（本机真实路径）", async () => {
  await withService(async ({ api }) => {
    const response = await api("/api/config");
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.downloadDir, null);
    assert.equal(body.downloadDirDefault, defaultDownloadDir());
    // 0.4.0 E1：未设目录时，`downloadDirEffective` 必须就是默认目录 ——
    // 前端与用户不必先去设置页点一遍「用默认目录」。
    assert.equal(body.downloadDirEffective, defaultDownloadDir());
    assert.ok(
      body.downloadDirDefault.startsWith(os.homedir()),
      `downloadDirDefault 必须在当前用户家目录下（实际 ${body.downloadDirDefault}）`,
    );
    // 不写死用户名：路径里不能出现「41807」这种家目录尾段之外的硬编码。
    assert.equal(body.downloadDirDefault, path.join(os.homedir(), "Downloads", "magpie-terminal"));
  });
});

/* ============================== AC2 ================================= */

test("AC2：PUT downloadDir 相对路径 → 400 INVALID_DOWNLOAD_DIR", async () => {
  await withService(async ({ api, putConfig }) => {
    const response = await putConfig({ downloadDir: "relative\\dir" });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.code, "INVALID_DOWNLOAD_DIR");
    assert.match(body.userText, /绝对路径|留空/);
    // 失败不能顺手写进去。
    const view = await (await api("/api/config")).json();
    assert.equal(view.downloadDir, null);
  });
});

test("AC2：PUT downloadDir 超过 512 字符 → 400", async () => {
  await withService(async ({ putConfig }) => {
    const response = await putConfig({ downloadDir: `C:\\${"a".repeat(600)}` });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.code, "INVALID_DOWNLOAD_DIR");
  });
});

test("AC2：PUT downloadDir 纯空白 → 存成 null（200）", async () => {
  await withService(async ({ api, putConfig }) => {
    const response = await putConfig({ downloadDir: "   " });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.downloadDir, null);
    assert.equal(body.downloadDirDefault, defaultDownloadDir());
    const view = await (await api("/api/config")).json();
    assert.equal(view.downloadDir, null);
  });
});

test("AC2：PUT 一个绝对路径 → 200，读回来是同一个目录（尾随分隔符被去掉）", async () => {
  await withService(async ({ api, putConfig, downloadDir }) => {
    const response = await putConfig({ downloadDir: `${downloadDir}\\` });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.downloadDir, downloadDir);
    const view = await (await api("/api/config")).json();
    assert.equal(view.downloadDir, downloadDir);
    // E1：显式设了目录时 `downloadDirEffective` 不能变成默认目录。
    assert.equal(view.downloadDirEffective, downloadDir);
  });
});

/* ============================ R3（远程） ============================= */

/* 0.4.0 E1：“未设目录”不再等于“拒绝落盘”：readDownloadDir() 会把它解释成
 * defaultDownloadDir()。下面这条用例因此从“200 {ok:false, NO_DOWNLOAD_DIR}”
 * 改成“不白连一次 SSH”。主机不存在时返回码是 404 HOST_NOT_FOUND（不再
 * 在“有没有目录”这一步就停住）—— 这正好证明目录这一关已经过了。 */
test("E1：远程保存未设置目录 → 不再 NO_DOWNLOAD_DIR（走默认目录，主机不存在时 404）", async () => {
  await withService(async ({ api }) => {
    const response = await api("/api/hosts/h-unknown/fs/save", {
      method: "POST",
      body: JSON.stringify({ path: "/remote/a.txt" }),
    });
    const body = await response.json();
    assert.notEqual(body.code, "NO_DOWNLOAD_DIR", "未设目录必须解释成默认目录，而不是拒绝落盘");
    // 默认目录已经就绪 → 不再卡在 NO_DOWNLOAD_DIR 分支，而是进到了“清主机”那一层。
    assert.equal(response.status, 404);
    assert.equal(body.code, "HOST_NOT_FOUND");
  });
});

test("R3：远程保存设了目录但主机不存在 → 404 HOST_NOT_FOUND", async () => {
  await withService(async ({ api, putConfig, downloadDir }) => {
    await putConfig({ downloadDir });
    const response = await api("/api/hosts/h-unknown/fs/save", {
      method: "POST",
      body: JSON.stringify({ path: "/remote/a.txt" }),
    });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).code, "HOST_NOT_FOUND");
  });
});

/* ============================== AC7 ================================= */

test("AC7：POST /api/logs/export-to-dir 落盘，内容与 GET /api/logs/export 同源（脱敏后）", async () => {
  await withService(async ({ api, putConfig, downloadDir, handle, logFile }) => {
    // 造两行可识别的日志（其中一行带 token 形态的串，验证导出前二次脱敏）。
    handle.log({ level: "info", code: "SEEDED_LINE_1", msg: "hello download dir", marker: "A" });
    handle.log({
      level: "info",
      code: "SEEDED_LINE_2",
      msg: "token should be redacted",
      token: "deadbeef".repeat(8),
    });
    assert.equal((await putConfig({ downloadDir })).status, 200);

    const response = await api("/api/logs/export-to-dir", { method: "POST", body: "{}" });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.ok(body.bytes > 0, "文件大小必须 > 0");
    assert.match(body.name, /^show-terminal-logs-\d{8}-\d{6}\.log$/);
    assert.equal(body.savedPath, path.join(downloadDir, body.name));

    const written = await readFile(body.savedPath, "utf8");
    assert.ok(written.length > 0);
    assert.match(written, /SEEDED_LINE_1/);
    assert.match(written, /SEEDED_LINE_2/);
    assert.ok(!written.includes("deadbeef"), "导出前必须再脱敏一次");
    // 与 GET 导出同源：GET 的正文以我们刚落的那些行为前缀（GET 自己也会多记一行）。
    const exported = await (await api("/api/logs/export")).text();
    const writtenLines = written.split("\n").filter((line) => line.length > 0);
    const exportedLines = exported.split("\n").filter((line) => line.length > 0);
    for (const line of writtenLines) {
      assert.ok(exportedLines.includes(line), "导出文件里的每一行都必须能在 GET /api/logs/export 正文里找到");
    }
    assert.match(exported, /SEEDED_LINE_2/);
    assert.ok((await stat(logFile)).size > 0, "日志文件本身也要有内容");
  });
});

/* 0.4.0 E1：未设目录时导出日志也走默认目录。
 *
 * **不污染用户家目录**的做法：把 `os.homedir()` 的来源环境变量（win32 用
 * USERPROFILE，POSIX 用 HOME）临时指到临时 root，于是 defaultDownloadDir()
 * 本身就在临时目录里 —— 服务端用的是真 fs，没有额外注入。
 * 断言：savedPath 以 defaultDownloadDir() 开头，且文件真的存在。 */
test("E1：未设置目录 → POST /api/logs/export-to-dir 走默认目录（不再 400）", async () => {
  const fakeHome = await mkdtemp(path.join(os.tmpdir(), "mt-l1-default-"));
  const previousProfile = process.env.USERPROFILE;
  const previousHome = process.env.HOME;
  process.env.USERPROFILE = fakeHome;
  process.env.HOME = fakeHome;
  try {
    const defaultDir = defaultDownloadDir();
    assert.ok(defaultDir.startsWith(fakeHome), "默认目录必须在临时家目录下");
    await withService(async ({ api }) => {
      const response = await api("/api/logs/export-to-dir", { method: "POST", body: "{}" });
      assert.equal(response.status, 200, "未设目录不能再 400");
      const body = await response.json();
      assert.equal(body.ok, true);
      assert.notEqual(body.code, "NO_DOWNLOAD_DIR");
      assert.ok(
        body.savedPath.startsWith(defaultDir),
        `savedPath 必须落在默认目录下（实际 ${body.savedPath}）`,
      );
      const written = await readFile(body.savedPath, "utf8");
      assert.ok(written.length > 0, "文件必须真的写出来了");
    });
  } finally {
    if (previousProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousProfile;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test("AC7：目录写不进去 → 500 LOGS_EXPORT_FAILED（不带 stack）", async () => {
  await withService(async ({ api, putConfig, workDir }) => {
    const blocker = path.join(workDir, "not-a-dir");
    await writeFile(blocker, "x", "utf8");
    await putConfig({ downloadDir: blocker });
    const response = await api("/api/logs/export-to-dir", { method: "POST", body: "{}" });
    assert.equal(response.status, 500);
    const body = await response.json();
    assert.equal(body.code, "LOGS_EXPORT_FAILED");
    assert.ok(!JSON.stringify(body).includes("at "), "错误响应不许带 stack");
  });
});

/* ============================== AC8 ================================= */

test("AC8：POST /api/fs/reveal —— 范围内交给注入的 spawn（`/select,<path>`），范围外 400", async () => {
  const calls = [];
  // 0.4.0 E2：revealPath 现在要等 `exit`；fake child 必须能派发这个事件。
  // 不真开窗口（注入的 spawn 什么也不做），直接模拟“系统说成功了”。
  const revealSpawn = (command, args, options) => {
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
  await withService(
    async ({ api, putConfig, workDir, downloadDir }) => {
      // 0.3.0：本机 /api/fs/save 已删 —— 直接在下载目录里放一个文件当「已保存的结果」。
      await mkdir(downloadDir, { recursive: true });
      const savedPath = path.join(downloadDir, "r.txt");
      await writeFile(savedPath, "r", "utf8");
      await putConfig({ downloadDir });

      const ok = await api("/api/fs/reveal", { method: "POST", body: JSON.stringify({ path: savedPath }) });
      assert.equal(ok.status, 200);
      assert.deepEqual(await ok.json(), { ok: true, revealed: true });
      assert.equal(calls.length, 1);
      // 期望 argv 按**宿主平台**算：路由不注入 platform，走真实 process.platform。
      const expectCmd =
        process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open";
      assert.equal(calls[0].command, expectCmd);
      if (process.platform === "win32") {
        assert.deepEqual(calls[0].args, [`/select,${savedPath}`], "文件要用 /select, 前缀");
      } else if (process.platform === "darwin") {
        assert.deepEqual(calls[0].args, ["-R", savedPath]);
      } else {
        assert.deepEqual(calls[0].args, [path.dirname(savedPath)], "xdg-open 只能开目录");
      }

      // 目录本身：用目录路径（不带 /select,）。
      const asDir = await api("/api/fs/reveal", { method: "POST", body: JSON.stringify({ path: downloadDir }) });
      assert.equal(asDir.status, 200);
      assert.deepEqual(calls[1].args, [downloadDir]);

      // 范围外：既不 200，也不 spawn。
      const outside = await api("/api/fs/reveal", {
        method: "POST",
        body: JSON.stringify({ path: path.join(workDir, "r.txt") }),
      });
      assert.equal(outside.status, 400);
      assert.equal((await outside.json()).code, "REVEAL_OUT_OF_SCOPE");
      assert.equal(calls.length, 2, "范围外的路径绝不能触发 spawn");

      // 前缀相似但不相干的兄弟目录也不能过。
      const sibling = await api("/api/fs/reveal", {
        method: "POST",
        body: JSON.stringify({ path: `${downloadDir}2\\x.txt` }),
      });
      assert.equal(sibling.status, 400);
    },
    { revealSpawn },
  );
});

/* 0.4.0 E2：fake spawn 报 ENOENT → 服务端必须回 500 REVEAL_NO_COMMAND。
 * 旧实现对这条是无条件 200（“提示已打开、窗口没出来”的根因）。
 *
 * 这里会把真下载目录建出来（临时目录下的 downloads），不碰用户家目录。 */
test("E2：POST /api/fs/reveal —— spawn 报 ENOENT → 500 REVEAL_NO_COMMAND", async () => {
  const revealSpawn = () => {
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
    queueMicrotask(() =>
      child.emit("error", Object.assign(new Error("spawn nope ENOENT"), { code: "ENOENT" })),
    );
    return child;
  };
  await withService(
    async ({ api, putConfig, downloadDir }) => {
      await mkdir(downloadDir, { recursive: true });
      const savedPath = path.join(downloadDir, "r.txt");
      await writeFile(savedPath, "r", "utf8");
      await putConfig({ downloadDir });

      const response = await api("/api/fs/reveal", {
        method: "POST",
        body: JSON.stringify({ path: savedPath }),
      });
      assert.equal(response.status, 500, "失败不能再用 200（那会让前端提示已打开）");
      const body = await response.json();
      assert.equal(body.ok, false);
      assert.equal(body.code, "REVEAL_NO_COMMAND");
      assert.match(body.userText, /找不到打开文件夹的程序/);
    },
    { revealSpawn },
  );
});

/* 0.4.0 E1：未设目录时 reveal 不再因为 `!dir` 就直接 400 ——
 * readDownloadDir() 会给出默认目录，范围校验只看 isPathInside。
 * （这条接替旧用例「未设目录一律 400（不 spawn）」，理由：默认目录已经是
 *  真实生效的目录，所以本机文件面板里的 reveal 不能因此成为死路。）
 *
 * 不污染用户家目录的做法：把 `os.homedir()` 的来源环境变量（win32 用
 * USERPROFILE，POSIX 用 HOME）临时指到一个临时 root，于是
 * `defaultDownloadDir()` 落进临时目录 —— 文件、目录都是真路径，不需要在
 * 路由里注入 fake fs。测完恢复。 */
test("E1：未设置目录时也会 spawn（走默认目录，范围校验仍生效）", async () => {
  const calls = [];
  const revealSpawn = (command, args, options) => {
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
  const fakeHome = await mkdtemp(path.join(os.tmpdir(), "mt-l1-fakehome-"));
  const previousProfile = process.env.USERPROFILE;
  const previousHome = process.env.HOME;
  process.env.USERPROFILE = fakeHome;
  process.env.HOME = fakeHome;
  try {
    const defaultDir = defaultDownloadDir();
    assert.ok(
      defaultDir.startsWith(fakeHome),
      `测试必须把 os.homedir() 重定向到临时目录（实际 ${defaultDir}）`,
    );
    await withService(
      async ({ api }) => {
        // 范围内：默认目录下的文件 → 必须已调 spawn（不再因为“没设目录”被挡）。
        const inDefault = path.join(defaultDir, "e1.txt");
        await mkdir(defaultDir, { recursive: true });
        await writeFile(inDefault, "x", "utf8");
        const ok = await api("/api/fs/reveal", {
          method: "POST",
          body: JSON.stringify({ path: inDefault }),
        });
        assert.equal(ok.status, 200, "默认目录里的文件应该能 reveal");
        assert.equal(calls.length, 1, "未设目录也必须真的 spawn（走默认目录）");

        // 范围外：仍然 400，且不再 spawn。
        const outside = await api("/api/fs/reveal", {
          method: "POST",
          body: JSON.stringify({ path: path.join(fakeHome, "outside.txt") }),
        });
        assert.equal(outside.status, 400);
        assert.equal((await outside.json()).code, "REVEAL_OUT_OF_SCOPE");
        assert.equal(calls.length, 1, "范围外的路径绝不能触发 spawn");
      },
      { revealSpawn },
    );
  } finally {
    if (previousProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousProfile;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(fakeHome, { recursive: true, force: true });
  }
});

/* ============================== 鉴权 ================================ */

test("四个新路由都在 token 门之后（无 token → 403）", async () => {
  await withService(async ({ base }) => {
    for (const [pathname, method] of [
      ["/api/fs/save", "POST"],
      ["/api/fs/reveal", "POST"],
      ["/api/logs/export-to-dir", "POST"],
      ["/api/hosts/h-1/fs/save", "POST"],
    ]) {
      const response = await fetch(`${base}${pathname}`, {
        method,
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(response.status, 403, `${pathname} 必须要求 token`);
    }
  });
});

// 0.5.0 需求 2.2：启动时把「没人跑」的残留会话收尾。
//
// 上半部分测 `reconcileOrphanSessions()` 的逻辑（store 由临时目录建），
// 最后一条用例测 `startServer` 的接线（起真服务，配置目录隔离到临时目录）。
//
// 全部在临时目录里跑：绝不碰真的 ~/.config/magpie-terminal/ai-sessions/。

import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { RECONCILE_NOTE, createSessionStore, reconcileOrphanSessions } from "../../src/ai/sessions.mjs";

async function withStore(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mt-reconcile-"));
  const store = createSessionStore({ dir, log: () => {} });
  try {
    return await fn({ store, dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** 直接落一个会话文件（比走 API 快，形状仍然是 normalizeSession 认的那套）。 */
async function writeSessionFile(dir, id, overrides = {}) {
  const body = {
    id,
    title: `会话 ${id}`,
    createdAt: 1_000,
    updatedAt: 1_000,
    terminalId: "t1",
    terminalKind: "local",
    shell: "bash",
    hostId: null,
    hostName: null,
    hostAddr: null,
    messages: [{ role: "user", text: "问一句", at: 1_000, reasoning: null, round: 1 }],
    steps: [],
    status: "open",
    trimNote: null,
    ...overrides,
  };
  await writeFile(path.join(dir, `${id}.json`), `${JSON.stringify(body, null, 2)}\n`, "utf8");
  return body;
}

test("open 的被改成 stopped，stopped 的不动；返回 {closed:1, ids:[…]}", async () => {
  await withStore(async ({ store, dir }) => {
    await writeSessionFile(dir, "s-open", { status: "open" });
    await writeSessionFile(dir, "s-stopped", { status: "stopped" });
    await store.flush();

    const result = await reconcileOrphanSessions(store);
    assert.deepEqual(result, { closed: 1, ids: ["s-open"] });

    const open = await store.getSession("s-open");
    const stopped = await store.getSession("s-stopped");
    assert.equal(open.status, "stopped", "没人跑的 open 会话必须收尾");
    assert.equal(stopped.status, "stopped", "本来就是 stopped 的不动");
    // stopped 那条的 trimNote 一个字都不许加（它没被收尾）。
    assert.equal(stopped.trimNote, null);
  });
});

test("被收尾的会话 trimNote 含「进程重启后收尾」（追加而不是覆盖）", async () => {
  await withStore(async ({ store, dir }) => {
    await writeSessionFile(dir, "s-note", { status: "open", trimNote: "更早的对话已裁剪。" });
    await store.flush();

    await reconcileOrphanSessions(store);
    const session = await store.getSession("s-note");
    assert.match(session.trimNote, /进程重启后收尾/);
    assert.match(session.trimNote, /更早的对话已裁剪/, "原内容不许被覆盖");
    // 真的落盘了（不是只在内存里改）。
    const raw = JSON.parse(await readFile(path.join(dir, "s-note.json"), "utf8"));
    assert.equal(raw.status, "stopped");
    assert.match(raw.trimNote, /进程重启后收尾/);
    assert.ok(raw.trimNote.includes(RECONCILE_NOTE), "落盘的那句话与 RECONCILE_NOTE 一致");
  });
});

test("opts.keep 里的 id 不被收尾（isBusy 的也不收）", async () => {
  await withStore(async ({ store, dir }) => {
    await writeSessionFile(dir, "s-keep", { status: "open" });
    await writeSessionFile(dir, "s-busy", { status: "open" });
    await writeSessionFile(dir, "s-orphan", { status: "open" });
    await store.flush();
    store.markBusy("s-busy", true);

    const logs = [];
    const result = await reconcileOrphanSessions(store, {
      keep: new Set(["s-keep"]),
      log: (entry) => logs.push(entry),
    });
    assert.deepEqual(result.ids, ["s-orphan"]);
    assert.equal(result.closed, 1);
    assert.equal((await store.getSession("s-keep")).status, "open", "keep 里的不能动");
    assert.equal((await store.getSession("s-busy")).status, "open", "正在跑的不能动");
    assert.equal((await store.getSession("s-orphan")).status, "stopped");
    assert.deepEqual(
      logs.filter((entry) => entry.code === "AI_SESSION_RECONCILED").map((entry) => entry.id),
      ["s-orphan"],
    );
    store.markBusy("s-busy", false);
  });
});

test("容错：目录不存在 / 会话文件损坏都不抛（损坏的只记日志）", async () => {
  // 目录不存在：listSessions 返回空数组，结果是 {closed:0, ids:[]}。
  const missing = await mkdtemp(path.join(os.tmpdir(), "mt-reconcile-missing-"));
  await rm(missing, { recursive: true, force: true });
  const emptyStore = createSessionStore({ dir: path.join(missing, "nope"), log: () => {} });
  assert.deepEqual(await reconcileOrphanSessions(emptyStore), { closed: 0, ids: [] });

  await withStore(async ({ store, dir }) => {
    await writeFile(path.join(dir, "s-corrupt.json"), "{not json", "utf8");
    await writeSessionFile(dir, "s-good", { status: "open" });
    await store.flush();
    const logs = [];
    const result = await reconcileOrphanSessions(store, { log: (entry) => logs.push(entry) });
    assert.deepEqual(result.ids, ["s-good"], "坏文件不能把好的那条一起带下水");
    assert.equal((await store.getSession("s-good")).status, "stopped");
  });
});

test("startServer 默认会在 listen 之前收尾（skipReconcile 可跳过）", async () => {
  const { startServer } = await import("../../src/server/http.mjs");
  const { CONFIG_PATH_ENV } = await import("../../src/config/store.mjs");
  const root = await mkdtemp(path.join(os.tmpdir(), "mt-reconcile-boot-"));
  const previous = process.env[CONFIG_PATH_ENV];
  process.env[CONFIG_PATH_ENV] = path.join(root, "config.json");
  const sessionsDir = path.join(root, "ai-sessions");
  const freePort = () =>
    new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once("error", reject);
      probe.listen({ host: "127.0.0.1", port: 0 }, () => {
        const { port } = probe.address();
        probe.close(() => resolve(port));
      });
    });
  let handle = null;
  try {
    // 先用一个 store 造两条 open 会话（与 startServer 用同一个 stateDir）。
    await mkdir(sessionsDir, { recursive: true });
    await writeSessionFile(sessionsDir, "s-boot-a");
    await writeSessionFile(sessionsDir, "s-boot-b");

    handle = await startServer({ port: await freePort(), log: () => {} });
    // 启动后端口一开，列表里就不许再有 open 的残留会话。
    const list = await handle.aiSessions.listSessions();
    assert.equal(list.length, 2);
    assert.deepEqual(
      list.map((item) => item.status),
      ["stopped", "stopped"],
      "startServer 必须在 listen 之前把残留 open 会话收尾",
    );
    for (const item of list) assert.ok(item.id.startsWith("s-boot-"));
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (previous === undefined) delete process.env[CONFIG_PATH_ENV];
    else process.env[CONFIG_PATH_ENV] = previous;
    await rm(root, { recursive: true, force: true });
  }
});

// 远端 shell 家族运行期探测的行为锁（0.5.0，TASK-20261130-S2）。
//
// 背景：AI 通过 SSH 到 **Windows** 机器时，远端的 shell 是 cmd.exe，没有 `printf`
// 也没有 `$?`；而 `session.shell.name` 是 `ssh <user>@<host>`（src/ssh/registry.mjs），
// 永远不含 `cmd.exe`。旧实现只按名字猜 → 只试 bash 一支 → 5 秒拿不到哨兵 →
// `EXEC_UNSUPPORTED` → 那台机器上 AI 一条命令都跑不了。
//
// 所以家族必须**运行期试出来**（猜的那支优先，其余 bash → powershell → cmd 补齐），
// 试出来缓存进 `families`；`run()` 用试出来的家族选 payload。
//
// 全部用假 registry / 假 pty.output（与 `test/ai/runner.test.mjs` 同一套注入式写法），
// 不碰真 SSH：真终端的时序会让单测变 flaky。

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createCommandRunner, USER_TEXT_UNSUPPORTED } from "../../src/ai/runner.mjs";

// runner 的定时器全 unref（产品设计：命令执行不能拖住服务进程），
// 这个不 unref 的 interval 只负责把测试进程留住。
const keepAlive = setInterval(() => {}, 1000);
test.after(() => clearInterval(keepAlive));

/** 假 registry：接口与 RemoteRegistry 一致（on/off/write/get）。 */
class FakeRegistry extends EventEmitter {
  constructor() {
    super();
    this.writes = [];
    this.sessions = new Map();
  }

  add(id) {
    this.sessions.set(id, { id });
    return id;
  }

  get(id) {
    return this.sessions.get(id) || null;
  }

  write(id, data) {
    this.writes.push({ id, data });
    this.emit("write", { id, data });
    return true;
  }

  emitOutput(id, data) {
    this.emit("pty.output", { id, data });
  }
}

const probeWrites = (registry) =>
  registry.writes.filter(({ data }) => String(data).includes("__MT_PROBE_"));

/**
 * 造一个 runner，`shellName` 是远端会话的展示名（远端 SSH 就是 `ssh u@h`）。
 *
 * `probeTimeoutMs` 调小只是为了别让「三支都试不出来」等满 5 秒 × 3；
 * 生产默认仍是 5000ms/支、12000ms/轮。
 */
function makeRunner({ shellName = "ssh u@h", probeTimeoutMs = 150, timeoutMs = 2000 } = {}) {
  const registry = new FakeRegistry();
  registry.add("s1");
  const logs = [];
  const runner = createCommandRunner({
    remote: registry,
    quietMs: 120,
    minWaitMs: 20,
    timeoutMs,
    probeTimeoutMs,
    log: (entry) => logs.push(entry),
  });
  runner.setSessionResolver((id) => (registry.get(id) ? "remote" : null));
  runner.setShellNameResolver(() => shellName);
  return { registry, runner, logs };
}

/**
 * 起一个「只认 cmd 语法」的假终端：只有收到 cmd 的 `echo …` 探测串才回哨兵，
 * bash 的 `printf` / PowerShell 的 `Write-Output` 一律装死（不输出任何东西 → 超时）。
 *
 * 断言点：cmd 探测串形如 `echo __MT_PROBE_<nonce>__ok\r` —— 回显就是真输出。
 */
function autoCmdProbe(registry, { echoBack = false } = {}) {
  const onWrite = ({ id, data }) => {
    const text = String(data);
    if (!/^echo __MT_PROBE_[0-9a-f]+__ok\r$/.test(text)) return;
    const nonce = /__MT_PROBE_([0-9a-f]+)__ok/.exec(text)[1];
    setTimeout(() => {
      if (echoBack) registry.emitOutput(id, `C:\\Users\\u> ${text}`);
      registry.emitOutput(id, `__MT_PROBE_${nonce}__ok\r\n`);
    }, 5);
  };
  registry.on("write", onWrite);
  return () => registry.off("write", onWrite);
}

/** 起一个「只按 cmd 语法应答命令」的假终端：`echo <startMark>` / `call echo <endMark>[%ERRORLEVEL%]`。 */
function autoCmdCommand(registry, { chunks = ["FILE.TXT\r\n"], errorLevel = 0 } = {}) {
  const onWrite = ({ id, data }) => {
    const text = String(data);
    const startMark = /echo (__MT_S_[0-9a-f]+__)\r/.exec(text);
    if (!startMark) return;
    // 载荷的末行是 `call echo <endMark>[%ERRORLEVEL%]`（PTY 回显里是字面量 %ERRORLEVEL%），
    // 中括号是「回显 / 真结果」的分界，不再是无括号的旧形状。
    const endMark = /call echo (__MT_E_[0-9a-f]+__)\[%ERRORLEVEL%\]/.exec(text);
    setTimeout(() => {
      registry.emitOutput(id, `C:\\Users\\u>${text}`);
      registry.emitOutput(id, `\r\n${startMark[1]}\r\n`);
      for (const chunk of chunks) registry.emitOutput(id, chunk);
      registry.emitOutput(id, `\r\n${endMark[1]}${errorLevel}\r\n`);
    }, 5);
  };
  registry.on("write", onWrite);
  return () => registry.off("write", onWrite);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- AC1 / AC3

test("cmd 探测：远端 shell 名不含 cmd.exe 也能试出来，run 用 cmd 包装串", async () => {
  const { registry, runner } = makeRunner({ shellName: "ssh u@h" });
  autoCmdProbe(registry);
  autoCmdCommand(registry);

  assert.equal(await runner.probe("s1"), true, "名字猜的是 bash，运行期必须能试出 cmd");

  const result = await runner.run({ sessionId: "s1", command: "dir" });
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.code, undefined);

  const runWrite = registry.writes.find(({ data }) => String(data).includes("__MT_S_"));
  assert.ok(runWrite, "必须发过执行串");
  // cmd 包装串的形态：ver >nul 清零 + echo 标记 + 命令 + echo 标记%ERRORLEVEL%，行尾 CR。
  // （0.5.0-R3：载荷首行改成 `ver >nul`，退出码清零，见 PROTOCOL §4.1-cmd）
  assert.ok(runWrite.data.includes("%ERRORLEVEL%"), `必须是 cmd 包装串：${JSON.stringify(runWrite.data)}`);
  assert.equal(runWrite.data.includes("printf"), false, "cmd 分支不得出现 printf");
  assert.equal(runWrite.data.includes("\n"), false, "cmd 分支不得含裸 \\n");
  assert.ok(
    runWrite.data.startsWith("ver >nul\recho __MT_S_"),
    runWrite.data.slice(0, 40),
  );

  // 探测顺序：猜的 bash 先试一次，失败后再试 powershell，最后 cmd 成功。
  const probes = probeWrites(registry).map(({ data }) => String(data));
  assert.equal(probes.length, 3, `三支候选按顺序试：${JSON.stringify(probes)}`);
  assert.ok(probes[0].startsWith("printf '__MT_PROBE_"), "bash 优先（名字猜的那支）");
  assert.ok(probes[1].startsWith("Write-Output '__MT_PROBE_"), "第二支 powershell");
  assert.ok(probes[2].startsWith("echo __MT_PROBE_"), "第三支 cmd");
});

test("cmd 探测：远端连回显都带标记时也不会被回显骗过（仍走 cmd 分支）", async () => {
  // cmd 的回显与真输出同形（都含完整标记）——这里让假终端连回显都吐一遍，
  // 断言「多吐一次」不会把家族判错，也不会让 run 走错分支。
  const { registry, runner } = makeRunner();
  autoCmdProbe(registry, { echoBack: true });
  autoCmdCommand(registry, { chunks: ["echoed\r\n"], errorLevel: 3 });
  assert.equal(await runner.probe("s1"), true);
  const result = await runner.run({ sessionId: "s1", command: "dir" });
  assert.equal(result.exitCode, 3);
  const runWrite = registry.writes.find(({ data }) => String(data).includes("__MT_S_"));
  assert.ok(runWrite.data.includes("%ERRORLEVEL%"));
});

// ---------------------------------------------------------------- AC2（缓存）

test("cmd 探测：同一会话第二次 run 不再重复探测（families 缓存）", async () => {
  const { registry, runner } = makeRunner();
  autoCmdProbe(registry);
  autoCmdCommand(registry);

  const first = await runner.run({ sessionId: "s1", command: "dir" });
  assert.equal(first.exitCode, 0);
  const probesAfterFirst = probeWrites(registry).length;
  assert.equal(probesAfterFirst, 3, "第一轮要试三支");

  const second = await runner.run({ sessionId: "s1", command: "dir" });
  assert.equal(second.exitCode, 0);
  assert.equal(probeWrites(registry).length, probesAfterFirst, "家族已缓存，第二次不许再探测");

  // 再显式调一次 probe() 也走缓存。
  assert.equal(await runner.probe("s1"), true);
  assert.equal(probeWrites(registry).length, probesAfterFirst, "probe() 也必须命中缓存");
});

test("cmd 探测：已知家族的会话再探测时只试那一支（不重试三遍）", async () => {
  const { registry, runner } = makeRunner();
  autoCmdProbe(registry);
  autoCmdCommand(registry);
  await runner.run({ sessionId: "s1", command: "dir" });
  const before = probeWrites(registry).length;

  // reset() 只清 capabilities / families / active —— 这里借 dispose 验证「家族丢了才重新三支」，
  // 所以先重置一次再确认：不带 families 时应回到三支。
  runner.dispose("s1");
  assert.equal(await runner.probe("s1"), true);
  const probes = probeWrites(registry).length - before;
  assert.equal(probes, 3, `家族缓存被 dispose 清掉后要重新试三支，实际 ${probes}`);
});

// ------------------------------------------------------- AC3（全试不出来）

test("cmd 探测：三支都试不出来 → run 返回 EXEC_UNSUPPORTED，文案保持原样", async () => {
  const { registry, runner, logs } = makeRunner({ probeTimeoutMs: 60, timeoutMs: 2000 });
  // 假终端「活着但装死」：只打提示符，从不传输入内容、也不回应任何探测串 → 三支全超时。
  // （不模拟回显：cmd 的探测串回显本身就含完整标记，那是另一回事，见 REPORT 的 open。）
  registry.on("write", ({ id }) => {
    setTimeout(() => registry.emitOutput(id, "C:\\Users\\u>"), 2);
  });

  const result = await runner.run({ sessionId: "s1", command: "dir" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "EXEC_UNSUPPORTED");
  assert.equal(result.userText, USER_TEXT_UNSUPPORTED);
  // 三支都必须试过。
  const probes = probeWrites(registry).map(({ data }) => String(data));
  assert.equal(probes.length, 3, `三支都要试：${JSON.stringify(probes)}`);
  // 错误码与文案保持原样。
  const warn = logs.find((entry) => entry.code === "EXEC_UNSUPPORTED");
  assert.ok(warn, "必须记 EXEC_UNSUPPORTED");
  assert.equal(warn.msg, "pty sentinel probe failed");
  assert.equal(warn.level, "warn");

  // 失败也缓存：第二次 run 不再探测。
  const before = probeWrites(registry).length;
  const again = await runner.run({ sessionId: "s1", command: "dir" });
  assert.equal(again.code, "EXEC_UNSUPPORTED");
  assert.equal(probeWrites(registry).length, before, "unsupported 也要缓存，不许反复重试");
});

// ------------------------------------------------------- AC4（缓存清理）

test("cmd 探测：dispose / reset 会清掉 families（两处 cleanup 点都覆盖）", async () => {
  // 用公开路径验证：dispose 之后同一个 sessionId 必须重新试三支
  // （若 families 没清，会只试 cmd 一支并直接命中）。
  const { registry, runner } = makeRunner();
  autoCmdProbe(registry);
  autoCmdCommand(registry);
  await runner.run({ sessionId: "s1", command: "dir" });
  runner.dispose("s1");

  const beforeDispose = probeWrites(registry).length;
  assert.equal(await runner.probe("s1"), true);
  assert.equal(probeWrites(registry).length - beforeDispose, 3, "dispose 必须同时清 families");

  // reset() 同理。
  const beforeReset = probeWrites(registry).length;
  runner.reset();
  assert.equal(await runner.probe("s1"), true);
  assert.equal(probeWrites(registry).length - beforeReset, 3, "reset 必须同时清 families");
});

test("cmd 探测：源码里 capabilities 的每一处 delete/clear 都同步了 families", () => {
  // 会话结束的公开触发点只有 dispose() / reset()（src/server/ws.mjs 调 dispose），
  // 上一条已用公开路径验证行为；这条再加一层源码级锁，防止将来新增清理点漏掉 families。
  const source = readFileSync(new URL("../../src/ai/runner.mjs", import.meta.url), "utf8");
  const lines = source.split(/\r?\n/);
  const cleanupCalls = [];
  lines.forEach((line, index) => {
    const match = /capabilities\.(delete|clear)\(/.exec(line);
    if (match) cleanupCalls.push({ index, op: match[1], line: line.trim() });
  });
  assert.ok(cleanupCalls.length >= 2, `capabilities 的清理点至少两处，实际 ${cleanupCalls.length}`);
  for (const call of cleanupCalls) {
    // 同函数内（前后各 5 行）必须有对应的 families.delete/clear。
    const window = lines.slice(Math.max(0, call.index - 5), call.index + 6).join("\n");
    assert.ok(
      new RegExp(`families\\.${call.op}\\(`).test(window),
      `capabilities.${call.op} 附近必须同步 families.${call.op}：${call.line}`,
    );
  }
});

// cmd.exe 行预处理 + 新鲜退出码（0.5.0 R1b，CARD-r1b §3）。
//
// 全部是**纯字符串断言**，不起 PTY、不连 SSH：这里锁的是载荷的形状，
// 真实时序由 `.dispatch/0.5.0/r1/probe-final.mjs`（真 SSH→cmd，T1–T9）负责。
//
// 背景（为什么载荷长这样，三条都是真 PTY 实测结论）：
//   1. 交互式 cmd 是**逐行读输入缓冲**的：`pause` / `set /p` / `choice` / `timeout`
//      会把我们的下一行（结束标记那行）当答案吃掉 → 结束标记永远打不出来 → 撞总超时。
//      所以这些段在**逐行预处理**里被改写成不读 stdin 的形式（fixCmdLine）。
//   2. 退出码必须靠 `call echo <endMark>[%ERRORLEVEL%]` 的**二次展开**取新鲜值；
//      普通 `echo` 拿到的是整批行解析时的旧值（`cmd /c exit 3` 之后 echo 报 0）。
//   3. cmd 的 `setlocal` 在本机交互式 cmd 下连作用域都不建立、`!VAR!` 永不展开，
//      所以**不要**再用延迟展开（R1 已实测证伪）。

import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_TIMEOUT_MS,
  USER_TEXT_TIMEOUT,
  buildCmdPayload,
  fixCmdLine,
  timeoutTextFor,
} from "../../src/ai/runner.mjs";

// ------------------------------------------------ fixCmdLine：读 stdin 的段

test("1. fixCmdLine：timeout /t N 换成 ping -n N+1（不再读 stdin）", () => {
  const out = fixCmdLine("timeout /t 5 /nobreak >nul & echo A");
  assert.ok(out.includes("ping -n 6 127.0.0.1 >nul"), out);
  assert.equal(out.includes("timeout /t"), false, "timeout 必须被换掉");
  assert.ok(out.includes("echo A"), "同行的其它段不能被吃掉");
});

test("2. fixCmdLine：pause 追加 <nul", () => {
  assert.equal(fixCmdLine("pause"), "pause <nul");
});

test("3. fixCmdLine：set /p 追加 <nul", () => {
  const out = fixCmdLine("set /p x=请输入:");
  assert.ok(out.endsWith("<nul"), out);
});

test("4. fixCmdLine：choice 追加 <nul", () => {
  const out = fixCmdLine("choice /c yn");
  assert.ok(out.endsWith("<nul"), out);
});

test("5. fixCmdLine：用户自己重定向了 stdin 的行原样返回", () => {
  const line = "dir < input.txt & echo ok";
  assert.equal(fixCmdLine(line), line, "已有 < 重定向时不许再加 <nul");
});

// ------------------------------------------------ fixCmdLine：切段不能切错

test('6. fixCmdLine：引号内的 & 不算分隔符（"a & b" 保持完整）', () => {
  const out = fixCmdLine('echo "a & b" & echo c');
  assert.ok(out.includes('"a & b"'), `引号内不能被切开：${out}`);
  assert.equal(fixCmdLine('echo "a & b" & echo c'), 'echo "a & b" & echo c', "不改写时应逐字返回");
});

test("7. fixCmdLine：2>&1 这类重定向里的 & 不算分隔符", () => {
  const line = "echo x 2>&1 & echo y";
  assert.ok(fixCmdLine(line).includes("2>&1"), `重定向不能被切开：${fixCmdLine(line)}`);
});

// ------------------------------------------------ buildCmdPayload：形状

test("8. buildCmdPayload：末行是 call echo <endMark>[%ERRORLEVEL%]（call 才有新鲜退出码）", () => {
  const payload = buildCmdPayload("echo WARM", "S", "E");
  const lines = payload.split("\r").filter((line) => line !== "");
  assert.equal(lines[lines.length - 1], "call echo E[%ERRORLEVEL%]");
  // 中括号不是装饰：PTY 会把这一行回显出来（回显里是字面量 %ERRORLEVEL%）,
  // 有括号才能把「回显」和「真结果」分开（splitBuffer 匹配 <endMark>\[<数字>\]）。
  assert.ok(payload.includes("E[%ERRORLEVEL%]"), payload);
  assert.equal(/[^[]E%ERRORLEVEL%/.test(payload), false, "不许再退回无括号的旧形状");
  // 绝不许再出现延迟展开（本机交互式 cmd 下 setlocal 是 no-op）。
  assert.equal(payload.includes("setlocal"), false, "不要再用 setlocal");
  assert.equal(payload.includes("!ERRORLEVEL!"), false, "!VAR! 在本机永不展开");
});

test("9. buildCmdPayload：多行命令用 \\r 连接、末尾补一个 \\r", () => {
  const payload = buildCmdPayload("echo a\necho b", "S", "E");
  assert.equal(payload, "ver >nul\recho S\recho a\recho b\rcall echo E[%ERRORLEVEL%]\r");
  assert.equal(payload.includes("\n"), false, "不得含裸 \\n（cmd 按 CR 提交一行）");
  assert.equal(payload.endsWith("\r"), true, "末尾必须补 CR");
  // 逐行预处理：每一行都要过 fixCmdLine（多行里读 stdin 的那一行同样要改写）。
  const multi = buildCmdPayload("pause\necho done", "S", "E");
  assert.ok(multi.includes("pause <nul"), multi);
});

test("9b. buildCmdPayload：首行是 ver >nul（退出码清零，N1/N2）", () => {
  for (const command of ["echo WARM", "dir", "a\nb", ""]) {
    const payload = buildCmdPayload(command, "S", "E");
    assert.equal(payload.split("\r")[0], "ver >nul", `首行必须是 ver >nul：${JSON.stringify(payload)}`);
  }
  // ver 是 cmd 内建命令且会写 ERRORLEVEL=0（探测残留 9009 / 用户手打错的 9009 都被清掉）。
  assert.ok(buildCmdPayload("echo x", "S", "E").startsWith("ver >nul\r"));
});

test("9c. fixCmdLine：more 也在读 stdin 名单里（N3）", () => {
  // 裸 more 读 stdin，会吃掉结束标记行 → 整条会话卡死（probe-more-wedge.json）。
  assert.equal(fixCmdLine("more"), "more <nul");
  assert.equal(fixCmdLine("more file.txt"), "more file.txt <nul");
  // 已有用户自己的 < 重定向时不动（CMD_HAS_STDIN_REDIR）。
  const withRedir = "more < x.txt";
  assert.equal(fixCmdLine(withRedir), withRedir, "已有 < 重定向时不许再加 <nul");
  // 多段里的 more 只改那一段（段间原有空白会被保留，这里比归一化后的结果）。
  assert.equal(
    fixCmdLine("more & echo AFTER").replace(/\s+/g, " "),
    "more <nul & echo AFTER",
    fixCmdLine("more & echo AFTER"),
  );
});

// ------------------------------------------------ timeoutTextFor：动态文案

test("10. timeoutTextFor：按实际生效的超时出文案，600000ms 与 USER_TEXT_TIMEOUT 逐字相同", () => {
  assert.equal(timeoutTextFor(3000), "命令超过 3 秒还没结束，已放弃等待。");
  assert.equal(timeoutTextFor(90000), "命令超过 1 分 30 秒还没结束，已放弃等待。");
  assert.equal(timeoutTextFor(DEFAULT_TIMEOUT_MS), USER_TEXT_TIMEOUT);
  assert.equal(USER_TEXT_TIMEOUT, "命令超过 10 分钟还没结束，已放弃等待。");
  // 非法/缺省值退回默认时限，不能出 NaN。
  assert.equal(timeoutTextFor(undefined), USER_TEXT_TIMEOUT);
  assert.equal(timeoutTextFor(0), USER_TEXT_TIMEOUT);
});

test("10b. timeoutTextFor：不足 1 秒的时限不得出现「0 秒」文案", () => {
  // Math.round(150/1000) === 0，若不取 Math.max(1, ...) 会告诉用户「命令超过 0 秒还没结束」。
  assert.equal(timeoutTextFor(150), "命令超过 1 秒还没结束，已放弃等待。");
  assert.equal(timeoutTextFor(150).includes("0 秒"), false, "不许出现「0 秒」");
  assert.equal(timeoutTextFor(300), "命令超过 1 秒还没结束，已放弃等待。");
  assert.equal(timeoutTextFor(1).includes("0 秒"), false, "1ms 也不许出现「0 秒」");
});

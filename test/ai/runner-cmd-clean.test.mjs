// cmd.exe 分支输出清洗（0.5.0-R3，N5 + §4.1-cmd）。
//
// 全部是**纯字符串断言**，不起 PTY、不连 SSH：这里锁的是 cleanCmdOutput 的三类清洗
// 与「不误删真实输出」。真实时序由 `.dispatch/0.5.0/r3/probe-final.mjs`
// （真 SSH→cmd，P1–P10）负责。
//
// 背景（为什么需要它，全部真 PTY 实测）：
//   1. cmd 会把提交的每一行原样回显（`ver >nul` / `echo __MT_S_…__` /
//      `call echo __MT_E_…__[%ERRORLEVEL%]`），不清掉就把 4000 字符预算花在回显上。
//   2. PTY 输出里混着 conhost 窗口标题的 OSC 噪声
//      `ESC ] 0 ; C:\Windows\system32\conhost.exe - <整段历史命令> BEL`：
//      同一会话连跑 15 条 `echo`，单条 output 从 214 字节涨到 917 字节、
//      最长一行 96→283 字符（verify2/artifacts/probe-conhost-noise.json）。
//   3. 起点 / 结束标记行自己也会被回显出来。
//
// 关键约束：真实输出一个字节都不能丢（`echo NOISE_SAMPLE` → `NOISE_SAMPLE`）。

import test from "node:test";
import assert from "node:assert/strict";

import { cleanCmdOutput, splitBuffer, stripCmdTerminalNoise, stripTerminalNoise } from "../../src/ai/runner.mjs";

const S = "__MT_S_a1b2c3d4e5f6__";
const E = "__MT_E_a1b2c3d4e5f6__";
const payloadLines = [
  "ver >nul",
  `echo ${S}`,
  "echo NOISE_SAMPLE",
  `call echo ${E}[%ERRORLEVEL%]`,
];

test("1. cleanCmdOutput：删掉 payload 里出现过的回显行（ver >nul / echo 标记 / call echo）", () => {
  const raw = [
    "ver >nul",
    `echo ${S}`,
    "echo NOISE_SAMPLE",
    "NOISE_SAMPLE",
    `call echo ${E}[%ERRORLEVEL%]`,
  ].join("\n");
  const out = cleanCmdOutput(raw, { echoLines: payloadLines });
  assert.equal(out, "NOISE_SAMPLE", `回显必须全删、真输出必须留：${JSON.stringify(out)}`);
  // 三行回显一行都不许剩。
  for (const line of ["ver >nul", `echo ${S}`, `call echo ${E}[%ERRORLEVEL%]`]) {
    assert.equal(out.includes(line), false, `回显行没删干净：${line}`);
  }
});

test("2. cleanCmdOutput：删掉「提示符 + 命令回显」形态的行", () => {
  const raw = [
    "user@host C:\\Users\\u> ver >nul",
    "24384@WIN-PC C:\\Windows\\system32>echo NOISE_SAMPLE",
    "NOISE_SAMPLE",
    "24384@WIN-PC C:\\Windows\\system32>",
  ].join("\r\n");
  const out = cleanCmdOutput(raw, { echoLines: payloadLines });
  assert.equal(out, "NOISE_SAMPLE", `提示符行必须删、真输出必须留：${JSON.stringify(out)}`);
});

test("3. cleanCmdOutput：删掉纯起点/结束标记行", () => {
  const raw = [`${S}`, "REAL_OUTPUT", `${E}[0]`, `${E}[-1]`].join("\n");
  const out = cleanCmdOutput(raw, { echoLines: [] });
  assert.equal(out, "REAL_OUTPUT", `标记行必须删：${JSON.stringify(out)}`);
});

test("4. cleanCmdOutput：保留真实多行输出（行数一致、内容逐字不变）", () => {
  const real = [
    " 驱动器 C 中的卷没有标签。",
    " 卷的序列号是 ABCD-1234",
    "",
    " C:\\Users\\u 的目录",
    "2026/12/01  10:00    <DIR>          .",
    "2026/12/01  10:00               123 file.txt",
    "               2 个文件            123 字节",
  ];
  const raw = [
    "ver >nul",
    `echo ${S}`,
    "dir",
    ...real,
    `call echo ${E}[%ERRORLEVEL%]`,
    `${E}[0]`,
  ].join("\r\n");
  const out = cleanCmdOutput(raw, {
    // `dir` 本身也是提交过的行，会原样回显 → 也要进 echoLines。
    echoLines: ["ver >nul", `echo ${S}`, "dir", `call echo ${E}[%ERRORLEVEL%]`],
  });
  const outLines = out.split("\n");
  // 真实输出的**每一行**逐字保留（含空行）、顺序不变。
  assert.equal(outLines.length, real.length, `行数必须一致：${JSON.stringify(out)}`);
  for (let i = 0; i < real.length; i += 1) {
    assert.equal(outLines[i], real[i], `第 ${i} 行真输出被改了`);
  }
});

test("5. cleanCmdOutput：空输入 / 非字符串返回空串", () => {
  assert.equal(cleanCmdOutput(""), "");
  assert.equal(cleanCmdOutput(undefined), "");
  assert.equal(cleanCmdOutput(null), "");
  assert.equal(cleanCmdOutput(123), "");
});

test("6. stripTerminalNoise：剥掉 conhost 窗口标题的 OSC 噪声（N5 的根因）", () => {
  // 真 PTY 实测形态：ESC ] 0 ; C:\Windows\system32\conhost.exe - <历史命令> BEL
  const noisy =
    "\u001b]0;C:\\Windows\\system32\\conhost.exe - echo A - echo B\u0007" +
    "NOISE_SAMPLE" +
    "\u001b]0;C:\\Windows\\system32\\conhost.exe - echo C\u0007";
  const stripped = stripTerminalNoise(noisy);
  assert.equal(stripped, "NOISE_SAMPLE", `OSC 必须剥干净：${JSON.stringify(stripped)}`);
  assert.equal(stripped.includes("conhost.exe"), false, "conhost 残留");
  assert.equal(stripped.includes("\u001b"), false, "ESC 残留");
  // cleanCmdOutput 再走一遍也不能把真输出吃掉。
  assert.equal(cleanCmdOutput(stripped, { echoLines: payloadLines }), "NOISE_SAMPLE");
});

test("7. cleanCmdOutput：不误删与回显「长得很像」的真实输出", () => {
  // 回显是 `echo PING_DONE`，真输出是 `PING_DONE` —— 后缀关系，绝不能当碎片删掉。
  const raw = ["echo PING_DONE", "PING_DONE", "echo PING_DONE_PART1"].join("\n");
  const out = cleanCmdOutput(raw, { echoLines: ["echo PING_DONE", "echo PING_DONE_PART1"] });
  assert.equal(out, "PING_DONE", `真输出被误删：${JSON.stringify(out)}`);
});

test("9. cleanCmdOutput：真 PTY 原始字节回归（P1 实测样本，字节级）", () => {
  // 这是 .dispatch/0.5.0/r3/probe-final.json 里 P1 的真实 rawTail（逐字照抄）：
  // cmd 每次重画提示符前发 CSI 光标定位（`ESC [9;1H`），stripTerminalNoise 剥掉后
  // 提示符就粘在上一行尾巴上；开头还带一个被切碎的提示符残片 `4>`。
  // 两条都曾让第一版实现输出 `ver >` 而不是 `FIRST`（本卡探针抓到的）。
  // 注意：`echo FIRST` 的回显就在提示符后面，就这么一行，没有额外一行。
  const raw =
    "4>echo __MT_S_a80f3253__\r\n__MT_S_a80f3253__\u001b[9;1H" +
    "24384@NING C:\\Users\\24384>echo FIRST\r\n" +
    "FIRST\u001b[12;1H24384@NING C:\\Users\\24384>call echo __MT_E_a80f3253__[%ERRORLEVEL%]\r\n" +
    "__MT_E_a80f3253__[0]\u001b[15;1H24384@NING C:\\Users\\24384>" +
    "\u001b]0;C:\\Windows\\system32\\conhost.exe - call  echo __MT_E_a80f3253__[0]\u0007" +
    "\u001b[?25h";
  const payload = [
    "ver >nul",
    "echo __MT_S_a80f3253__",
    "echo FIRST",
    "call echo __MT_E_a80f3253__[%ERRORLEVEL%]",
  ];
  const out = cleanCmdOutput(stripCmdTerminalNoise(raw), { echoLines: payload });
  assert.equal(out, "FIRST", `真 PTY 样本必须清成 FIRST：${JSON.stringify(out)}`);
  for (const noise of ["conhost.exe", "\u001b", "ver >nul", `call echo`]) {
    assert.equal(out.includes(noise), false, `噪声没剥干净：${noise}`);
  }
});

test("9b. stripCmdTerminalNoise：光标定位串换成换行（而不是像 PS 那样直接删）", () => {
  // 真 PTY 实测：cmd 每画一行前发 `ESC [12;1H`。直接删会把提示符粘到真输出后面
  // （`FIRST24384@WIN-PC C:\…>`），`FIRST` 就再也分不出来了。
  assert.equal(
    stripCmdTerminalNoise("FIRST\u001b[15;1H24384@WIN-PC C:\\Users"),
    "FIRST\n24384@WIN-PC C:\\Users",
  );
  // PowerShell 那个保持「直接删」（既有行为，既有测试锁定）。
  assert.equal(stripTerminalNoise("FIRST\u001b[15;1H24384@WIN-PC"), "FIRST24384@WIN-PC");
  // OSC（conhost 标题）两个都要剥干净。
  const osc = "A\u001b]0;C:\\conhost.exe - echo X\u0007B";
  assert.equal(stripCmdTerminalNoise(osc), "AB");
  assert.equal(stripTerminalNoise(osc), "AB");
  assert.equal(stripCmdTerminalNoise(undefined), "");
});

test("10. cleanCmdOutput：提示符残片只在后面跟回显/标记时才丢（不误删真输出）", () => {
  // `4>` 后面是回显/标记 → 整行都是包装串噪音（真 PTY P1 实测）。
  assert.equal(cleanCmdOutput("4>echo __MT_S_a1b2__", { echoLines: ["echo __MT_S_a1b2__"] }), "");
  // 后面是真输出 → 一个字节都不许丢。
  assert.equal(cleanCmdOutput("4>REAL_OUTPUT", { echoLines: [] }), "4>REAL_OUTPUT");
});

// ---------------------------------------------------------------------------
// R3D：PTY 会漏 BEL（`\x07`）与其他 C0 控制符（cmd 的标题/响铃、conhost 的刷屏）。
// 真 PTY 实测：`echo N1_THIRD` 的输出是 `"\x07\n\n\nN1_THIRD"` —— 内容对、但不是用户
// 想看到的那三行空行加一个响铃。C0 必须在 `cleanCmdOutput()` 里删干净（提示符处理之前），
// 而**中间的真空行必须保留**（那是真实输出的一部分）。
// ---------------------------------------------------------------------------

test("15. R3D：BEL（\\x07）等 C0 控制符全剥，头部空行也要削掉（逐字）", () => {
  assert.equal(cleanCmdOutput("\u0007\n\n\nN1_THIRD", {}), "N1_THIRD");
  assert.equal(cleanCmdOutput("\u0007\n\n\nN1_THIRD", {}).includes("\u0007"), false, "BEL 残留");
});

test("16. R3D：中间的空行必须保留（只削整段头尾）", () => {
  assert.equal(cleanCmdOutput("A\n\nB"), "A\n\nB");
  // 带空格 / 制表的「空白行」在中间也算真输出，不许丢。
  assert.equal(cleanCmdOutput("A\n  \n\t\nB"), "A\n  \n\t\nB");
});

test("17. R3D：\\x00 \\x01 \\x7f 这类 C0 / DEL 全剥，正文不动", () => {
  assert.equal(cleanCmdOutput("\u0000\u0001OUT\u007f"), "OUT");
  const out = cleanCmdOutput("\u0002A\u0003B\u0004C\u0005D\u0006E\u0007F\u000bG\u000cH\u000eI\u001fJ");
  assert.equal(out, "ABCDEFGHIJ", `C0 必须全剥：${JSON.stringify(out)}`);
  // `\t` 与 `\n` 是唯一允许留下的控制符。
  assert.equal(cleanCmdOutput("\tA\tB\nC"), "\tA\tB\nC");
});

test("18. R3D：尾部空行削掉、正文逐行不丢", () => {
  assert.equal(cleanCmdOutput("DIR\nfile1\nfile2\n", {}), "DIR\nfile1\nfile2");
  assert.equal(cleanCmdOutput("\n\nDIR\nfile1\nfile2\n\n\n", {}), "DIR\nfile1\nfile2");
  // 头部空行同样削（多行命令回显删掉后会在开头留下空白）。
  assert.equal(cleanCmdOutput("\n\n\nOUTPUT", {}), "OUTPUT");
});

// ---------------------------------------------------------------------------
// R3B：cmd 输出尾部漏 conhost 标题残片（被切断的半截 OSC）。
//
// 漏网路径（主审人真 PTY 复现）：cmd 把提交的命令写进**窗口标题**
//   `ESC ] 0 ; C:\Windows\system32\conhost.exe - call  echo __MT_E_x__[0] BEL`
// 这段标题里含着结束标记的完整文本 → `splitBuffer()` 取 endMark 的**最后一次**匹配时
// 正好落在 OSC 内部 → 输出从 OSC 中间被切断 → 半截 OSC 没有 BEL，完整-OSC 正则不匹配。
// 所以这里必须**先 split 再剥噪**（Bug 就藏在这个顺序里）。
// ---------------------------------------------------------------------------

// 主审人用真 PTY 抓的原始字节（.dispatch/0.5.0/verify3/probe-raw-osc.json 同源）。
const OSC_S = "__MT_S_aaaaaaaaaaaa__";
const OSC_E = "__MT_E_bbbbbbbbbbbb__";
const OSC_RAW =
  "\u001b[?25lver >nul\u001b[6;1H24384@NING C:\\Users\\24384>echo " + OSC_S + "\r\n" + OSC_S +
  "\u001b[9;1H24384@NING C:\\Users\\24384>echo RAW_ONE\r\nRAW_ONE" +
  "\u001b[12;1H24384@NING C:\\Users\\24384>call echo " + OSC_E + "[%ERRORLEVEL%]\r\n" + OSC_E + "[0]" +
  "\u001b[15;1H24384@NING C:\\Users\\24384>\u001b]0;C:\\Windows\\system32\\conhost.exe - call  echo " + OSC_E + "[0]\u0007\u001b[?25h";
const OSC_ECHO_LINES = [
  "ver >nul",
  "echo " + OSC_S,
  "echo RAW_ONE",
  "call echo " + OSC_E + "[%ERRORLEVEL%]",
];

test("11. R3B 回归：真 PTY 夹具先 splitBuffer 再剥噪，必须逐字等于 RAW_ONE", () => {
  const split = splitBuffer(OSC_RAW, OSC_S, OSC_E);
  assert.equal(split.finished, true, "夹具必须能切完");
  assert.equal(split.exitCode, 0, `退出码必须是 0：${split.exitCode}`);
  // 前提：切割点确实落在 OSC 内部（否则这条就不是 Bug 的回归了）。
  assert.equal(split.output.includes("conhost.exe"), true, "夹具必须复现「切在 OSC 标题内部」");
  const out = cleanCmdOutput(stripCmdTerminalNoise(split.output), { echoLines: OSC_ECHO_LINES });
  assert.equal(out, "RAW_ONE", `半截 OSC 残片必须剥干净：${JSON.stringify(out)}`);
});

test("12. stripCmdTerminalNoise：没有终止符的半截 OSC 从 ESC ] 一路删到末尾", () => {
  const out = stripCmdTerminalNoise("OUT\u001b]0;C:\\Windows\\system32\\conhost.exe - call  echo");
  assert.equal(out, "OUT", `半截 OSC 必须整段删掉：${JSON.stringify(out)}`);
  assert.equal(/conhost/i.test(out), false, "conhost 残留");
  assert.equal(out.includes("\u001b"), false, "ESC 残留");
});

test("13. stripCmdTerminalNoise：完整 OSC（带 BEL）不回归", () => {
  assert.equal(stripCmdTerminalNoise("OUT\u001b]0;title\u0007END"), "OUTEND");
  // 完整 OSC 后面还有内容 → 新增的「半截」正则不许把它一起吞掉。
  assert.equal(
    stripCmdTerminalNoise("A\u001b]0;C:\\conhost.exe - echo X\u0007B\u001b]0;tail-overflow"),
    "AB",
  );
});

test("14. R3B 端到端形态：cleanCommand 结果不含 conhost / ESC，且真输出还在", () => {
  const out = cleanCmdOutput(stripCmdTerminalNoise(splitBuffer(OSC_RAW, OSC_S, OSC_E).output), {
    echoLines: OSC_ECHO_LINES,
  });
  assert.equal(/conhost/i.test(out), false, `conhost 残片漏出来了：${JSON.stringify(out)}`);
  assert.equal(out.includes("RAW_ONE"), true, `真输出丢了：${JSON.stringify(out)}`);
  assert.equal(out.includes("\u001b"), false, `ESC 残留：${JSON.stringify(out)}`);
});

// ---------------------------------------------------------------------------
// 0.5.0-X2：长命令的回显被终端折成多行 → 整段漏进 output。
//
// 真 PTY 实测（verify4/artifacts/x7-echo-leak.json，cols=120）：命令长 40/90 干净，
// 130/200/400 全漏（echoLeak.from = 130）。折行形态逐字复算的结论：把折行链每一段
// **去空白**后顺序拼接，比命令去空白**多 1~3 个字符**；在**每个折行边界各去掉一个
// 与上一段末字符相同的字符**后，拼接结果与 echoLine 去空白**完全相等** —— PTY 折行
// 时把断点处那个字符重复吐了一次。cleanCmdOutput 因此改成「拼回整行再全等比较」。
//
// 下面的 foldEchoLines 就是这条实测形态的生成器：首段 94 字（提示符占位后的列宽），
// 之后每段 120 字，且段首重复上一段的末字符 —— 用它对 x7 的 130/200/400 三个样本能
// **逐字复现** artifacts 里测到的行（94|28、94|98、94|121|121|58）。
// ---------------------------------------------------------------------------

function foldEchoLines(command) {
  const lines = [command.slice(0, 94)];
  let pos = 94;
  while (pos < command.length) {
    const prev = lines[lines.length - 1];
    lines.push(prev[prev.length - 1] + command.slice(pos, pos + 120));
    pos += 120;
  }
  return lines;
}

/** 折行链 + 段间纯空行（实测形态）。 */
function withBlankBetween(folded) {
  const out = [];
  folded.forEach((line, i) => {
    if (i > 0) out.push("");
    out.push(line);
  });
  return out;
}

test("19. X2：130 的命令回显被折成 2 行 → 整链删掉，output 只剩真输出", () => {
  // 与 artifacts/x7-echo-leak.json 的 130 案例同一条命令（去空白 117 字）。
  const echoLine = `echo LEN130_OK & rem ${"x".repeat(100)}`;
  const folded = foldEchoLines(echoLine);
  assert.equal(folded.length, 2, `夹具必须是折 2 行：${JSON.stringify(folded.map((l) => l.length))}`);
  assert.equal(folded[0].length, 94, "首段必须是 94 字（实测）");
  assert.equal(folded[1].length, 28, "第二段必须是 28 字（实测）");
  // 前提：折行后的每一行都**不等于** echoLine —— 否则这条测不到折行链。
  for (const line of folded) assert.notEqual(line.replace(/\s+/g, ""), echoLine.replace(/\s+/g, ""));

  const raw = [...withBlankBetween(folded), "LEN130_OK"].join("\r\n");
  const out = cleanCmdOutput(raw, {
    echoLines: ["ver >nul", echoLine, "call echo __MT_E_x__[0]"],
  });
  assert.equal(out, "LEN130_OK", `折行回显必须整链删干净：${JSON.stringify(out)}`);
});

test("20. X2：400 的命令回显被折成 4 行（边界各重复 1 字）→ 只剩真输出那一行", () => {
  // 与 artifacts/x7-echo-leak.json 的 400 案例同一条命令（去空白 387 字）。
  const echoLine = `echo LEN400_OK & rem ${"x".repeat(370)}`;
  const folded = foldEchoLines(echoLine);
  assert.deepEqual(
    folded.map((line) => line.length),
    [94, 121, 121, 58],
    `夹具必须逐字复现实测折行：${JSON.stringify(folded.map((line) => line.length))}`,
  );
  // 每个边界都重复了上一段的末字符（这就是「多 1~3 个字符」的来源）。
  for (let i = 1; i < folded.length; i += 1) {
    assert.equal(folded[i][0], folded[i - 1][folded[i - 1].length - 1], `第 ${i} 个折行边界没有重复字符`);
  }
  const raw = [...withBlankBetween(folded), "LEN400_OK"].join("\r\n");
  const out = cleanCmdOutput(raw, {
    echoLines: ["ver >nul", echoLine, "call echo __MT_E_x__[0]"],
  });
  assert.equal(out, "LEN400_OK", `4 段折行回显必须整链删干净：${JSON.stringify(out)}`);
});

test("21. X2 负例：多行真输出（dir 风）不含回显 → 逐字不变", () => {
  // 与测试 4 同一份真输出，但这次**只**给真输出 + 折行链不该吃掉它。
  const real = [
    " 驱动器 C 中的卷没有标签。",
    " 卷的序列号是 ABCD-1234",
    "",
    " C:\\Users\\u 的目录",
    "2026/12/01  10:00    <DIR>          .",
    "2026/12/01  10:00               123 file.txt",
    "               2 个文件            123 字节",
  ];
  const echoLine = `echo LEN130_OK & rem ${"x".repeat(100)}`;
  const raw = [...withBlankBetween(foldEchoLines(echoLine)), ...real].join("\r\n");
  const out = cleanCmdOutput(raw, {
    echoLines: ["ver >nul", echoLine, "call echo __MT_E_x__[0]"],
  });
  assert.equal(out, real.join("\n"), `真输出必须逐字不变：${JSON.stringify(out)}`);
});

test("22. X2 负例：2 行拼起来是 echoLine 的真前缀（少 1 字）→ 两行都必须保留", () => {
  // 只差一个字符 → 不是全等，绝不能按「折行链」丢掉（碎片匹配会在这里误杀）。
  assert.equal(
    cleanCmdOutput("echo PREFIX_", { echoLines: ["echo PREFIX_GUARD_ABCD"] }),
    "echo PREFIX_",
  );
  const two = ["echo PREFIX_GUARD_AB", "C"];
  const out = cleanCmdOutput(two.join("\r\n"), { echoLines: ["echo PREFIX_GUARD_ABCD"] });
  assert.equal(out, "echo PREFIX_GUARD_AB\nC", `真前缀不许丢：${JSON.stringify(out)}`);
  // 边界字符恰好相同（去重拼法会吃掉一个字符）时，也只到「前缀」为止 → 仍不许丢。
  const dup = ["echo PREFFIX_GUARD_AB", "BC"];
  const outDup = cleanCmdOutput(dup.join("\r\n"), { echoLines: ["echo PREFFIX_GUARD_ABCDEF"] });
  assert.equal(outDup, "echo PREFFIX_GUARD_AB\nBC", `边界去重也不许误杀：${JSON.stringify(outDup)}`);
});

test("23. X2：命令带 BEL 且标记行回显被折行 → C0 不进结果，真输出还在", () => {
  const markEcho = "call echo __MT_E_a1b2c3d4e5f6__[%ERRORLEVEL%] & rem " + "y".repeat(80);
  const folded = foldEchoLines(markEcho);
  assert.equal(folded.length, 2, `标记回显夹具必须折 2 行：${JSON.stringify(folded.map((l) => l.length))}`);
  // 真 PTY 实测：BEL 会落在行首 / 独占一行（0.5.0-R3D）。
  const raw = [
    "\u0007" + folded[0],
    "\u0007",
    "\u0007" + folded[1],
    "__MT_E_a1b2c3d4e5f6__[0]",
    "REAL_MARK_OUT",
  ].join("\r\n");
  const out = cleanCmdOutput(raw, {
    echoLines: ["ver >nul", markEcho, "call echo __MT_E_a1b2c3d4e5f6__[%ERRORLEVEL%]"],
  });
  assert.equal(out, "REAL_MARK_OUT", `BEL + 折行标记回显必须清干净：${JSON.stringify(out)}`);
  assert.equal(out.includes("\u0007"), false, "BEL 残留");
  assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(out), false, "C0 残留");
});

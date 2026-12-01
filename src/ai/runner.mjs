// PTY 命令执行通道（PROTOCOL-AGENT.md §4）。
//
// 在用户真实 PTY 里执行，这样命令跟随用户 shell 的当前目录，用户也能在终端里看见。
//
// 三个必须做对的点（PROTOCOL §6.7）：
//   1. lastIndexOf(startMark) —— 终端的回显里也会出现 startMark。
//   2. 静默判定必须在「该命令自己的」输出 buffer 上算，不能被别的命令的输出刷新。
//   3. 输出截断到 4000 字符（头部 1000 + 尾部 3000），中间插省略标记。
//
// 铁律（PROTOCOL §4.5）：
//   - 日志里绝不出现完整命令（只打 commandLength + 前 40 字符）
//   - 绝不把 PTY 原始字节塞给模型（先 stripAnsi 再截断）
//   - 执行期间不改终端尺寸、不发 pty.resize

import crypto from "node:crypto";

import { redact } from "../server/log-redact.mjs";

/** 输出上限：头部 1000 + 尾部 3000 = 4000 字符（PROTOCOL §3.2）。 */
export const OUTPUT_HEAD_CHARS = 1000;
export const OUTPUT_TAIL_CHARS = 3000;
export const OUTPUT_MAX_CHARS = OUTPUT_HEAD_CHARS + OUTPUT_TAIL_CHARS;

/** 结束判定默认值（PROTOCOL §4.3）。 */
export const DEFAULT_QUIET_MS = 1000;
export const DEFAULT_MIN_WAIT_MS = 300;
export const DEFAULT_TIMEOUT_MS = 600000;

/**
 * 静默阈值的放缩倍数（TASK-V3-D-FIX1 修复 1）。
 *
 * 第一次静默判定的阈值 = quietMs * DEFAULT_QUIET_FACTOR（默认 1000 × 3 = 3000ms）。
 * 为什么要把原来的 1000ms 放大到 3000ms：
 *   - 命令启动后要第一条输出很慢（`node --test`、`npm install`、编译、`sleep 2; echo`），
 *     1 秒静默会把它们误判成「进入了交互模式」，直接切断输出、exitCode=null。
 *   - 输出中途停顿 1 秒也很常见（测试框架/包管理器的进度打印都有 1–2 秒空窗）。
 * 总超时（DEFAULT_TIMEOUT_MS = 10 分钟）不放宽，它是兜底。
 * 注意（0.5.0）：这两个倍数只在 quietPolicy === "settle" 的兼容分支里生效；默认策略不按静默判死。
 */
export const DEFAULT_QUIET_FACTOR = 3;

/**
 * 静默阈值的天花板倍数（TASK-V3-D-FIX1 修复 1）。
 *
 * 3000ms 只是**第一次**静默判定点。到点但还没看到结束标记时，不立刻判死，
 * 而是把阈值升一档（×2）再等一轮，直到 `DEFAULT_QUIET_MS * DEFAULT_QUIET_MAX_FACTOR
 * = 16000ms` 才真的判 EXEC_QUIET。
 *
 * 为什么必须再加这一层（两个都来自真 PTY 实测，不是拍脑袋）：
 *   - 「还没收到任何输出」也会超 3000ms：`sleep 5; echo late` 的第一条输出在 5 秒。
 *   - 「已有输出但空窗」也会超 3000ms：本仓库跑 `node --test` 时，真 PTY 实测
 *     最长一次输出间隔 9031ms（某个用例整整跑了 9 秒才打下一行）。
 * 两种情形都按 3000ms 判死，就是核验报告里的 M1；只靠一个平坦的 3000ms 修不好。
 *
 * 卡住 / 等输入的命令仍然会很快给结论（默认配置下：3s → 6s → 12s → 16s 封顶），
 * 且总超时 10 分钟是硬兜底——静默上限远小于总超时，不会被静默放宽掩盖。
 * 注意（0.5.0）：这两个倍数只在 quietPolicy === "settle" 的兼容分支里生效；默认策略不按静默判死。
 */
export const DEFAULT_QUIET_MAX_FACTOR = 16;

/**
 * 「看到结束标记后再等一小段」的宽限（TASK-V3-D-FIX1 修复 3）。
 *
 * 修复 3 要求 endMark 取**最后一个**——但输出是一条条流进来的：若命令自己输出的
 * `__MT_E_<nonce>__99` 先进一个 chunk、真实的 `__MT_E_<nonce>__0` 晚一个 chunk 到，
 * 「最后一个匹配」当场还是 99。所以看到结束标记后不立刻 resolve，先等这一小段；
 * 期间有新输出（包含真实结束标记）就重取最后一个匹配。
 *
 * 代价：每条命令多等 120ms（真 PTY 实测 `echo hi` 仍在 1.5s 内）。
 */
export const DEFAULT_TAIL_GRACE_MS = 120;

/**
 * 能力探测的每支家族超时上限（0.5.0）。
 *
 * 远端 shell 家族改成「运行期逐支试」后，一个会话可能要试三支，所以每支都不能等太久。
 * 总预算见 DEFAULT_PROBE_BUDGET_MS。
 */
export const DEFAULT_PROBE_TIMEOUT_MS = 5000;

/** 能力探测一轮（所有候选家族加起来）的总预算上限（0.5.0）。 */
export const DEFAULT_PROBE_BUDGET_MS = 12000;

/** 静默超时 / 总超时的中文说明（逐字来自 PROTOCOL §4.3）。 */
export const USER_TEXT_QUIET =
  "命令没有按预期结束，可能进入了交互模式（比如等待输入）。";
export const USER_TEXT_TIMEOUT = "命令超过 10 分钟还没结束，已放弃等待。";

/**
 * 把「本次实际生效的超时毫秒数」变成给用户看的一句话（0.5.0 D7）。
 *
 * 为什么需要：文案原来写死「10 分钟」，但 AI 可以传 `timeoutMs: 3000`，
 * 那时 3 秒就放弃了，却告诉用户「超过 10 分钟」——用户会以为终端卡住。
 *
 * 取整规则（秒数至少为 1，不能出现「0 秒」）：
 *   - < 60 秒 → 只说秒（`1 秒` / `3 秒`）；
 *   - ≥ 60 秒且整分 → 只说分钟（`10 分钟`）；
 *   - 否则分钟 + 秒（`1 分 30 秒`）。
 *
 * `timeoutTextFor(DEFAULT_TIMEOUT_MS)` 与 `USER_TEXT_TIMEOUT` 逐字相同
 * （见 `test/ai/runner.test.mjs:171` 的断言，那条不许红）。
 *
 * @param {number} limitMs
 * @returns {string}
 */
export function timeoutTextFor(limitMs) {
  const ms = Number.isFinite(limitMs) && limitMs > 0 ? limitMs : DEFAULT_TIMEOUT_MS;
  // 至少 1 秒：`timeoutMs: 150` 若按 Math.round(150/1000) 会得到「命令超过 0 秒还没结束」，
  // 那是对用户无意义的文案（0 秒听起来像没等过）。
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  if (totalSeconds < 60) return `命令超过 ${totalSeconds} 秒还没结束，已放弃等待。`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (seconds === 0) return `命令超过 ${minutes} 分钟还没结束，已放弃等待。`;
  return `命令超过 ${minutes} 分 ${seconds} 秒还没结束，已放弃等待。`;
}
export const USER_TEXT_UNSUPPORTED =
  "这个终端不支持自动执行（可能是 Windows 的 cmd.exe），我把命令列给你，你复制到终端里运行。";

/** PROTOCOL §4.2 指定的 stripAnsi 正则。 */
const ANSI_RE =
  /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

/**
 * 去 ANSI 控制序列。
 * @param {string} text
 * @returns {string}
 */
export function stripAnsi(text) {
  if (typeof text !== "string") return "";
  return text.replace(ANSI_RE, "");
}

/**
 * 截断到 4000 字符：头部 1000 + 尾部 3000，中间插省略标记。
 * @param {string} text
 * @returns {{output: string, truncated: boolean}}
 */
export function truncateOutput(text) {
  const value = typeof text === "string" ? text : "";
  if (value.length <= OUTPUT_MAX_CHARS) return { output: value, truncated: false };
  const head = value.slice(0, OUTPUT_HEAD_CHARS);
  const tail = value.slice(value.length - OUTPUT_TAIL_CHARS);
  const omitted = value.length - OUTPUT_MAX_CHARS;
  return {
    output: `${head}\n…（中间省略 ${omitted} 字符）…\n${tail}`,
    truncated: true,
  };
}

/** 生成一次执行用的标记对。 */
export function makeMarks(nonce) {
  const value = nonce || crypto.randomBytes(6).toString("hex");
  return {
    nonce: value,
    startMark: `__MT_S_${value}__`,
    endMark: `__MT_E_${value}__`,
  };
}

/**
 * bash 分支的包装串（PROTOCOL §4.1-bash）。
 *
 * TASK-FIX17-A（问题 2 的另一半）：起首的 `printf '\\n%s\\n'` 改成 `printf '%s\\n'`。
 * 原来那个前导 `\n` 会让 AI 每执行一条命令就在用户终端上先多打一个空行
 * （命令回显上一行凭空空一行），而它对解析毫无用处：`splitBuffer()` 取的是
 * startMark 与 endMark 之间的内容，两个标记各占一行就够。
 * 其余字节（`( cmd\n ) 2>&1`、结尾的 `$?` 与提交用换行）保持不变。
 *
 * 冻结口径：`docs/PROTOCOL-AGENT.md` §4.1-bash 是本函数的唯一规格，
 * 改这里必须同步改文档（本卡不改文档，已在 REPORT 的「已知风险」里登记）。
 */
export function buildPayload(command, startMark, endMark) {
  return `printf '%s\\n' '${startMark}'; ( ${command}\n ) 2>&1; printf '${endMark}%s\\n' "$?"\n`;
}

/**
 * 这个会话该用哪种包装串（TASK-FIX-PS-SHELL §6.1，0.5.0 加 cmd 家族）。
 *
 * 认三个家族：
 *   - `PowerShell 7` / `PowerShell 5` / `pwsh` 这类展示名 → `"powershell"`
 *   - `cmd` / `C:\Windows\system32\cmd.exe` 这类名字 → `"cmd"`
 *   - 其它一切（`bash`、`ssh user@host`、`null`、`undefined`）→ `"bash"`
 *
 * 名字只是**猜测**：远程会话的 `session.shell.name` 是 `ssh <user>@<host>`
 * （src/ssh/registry.mjs），永远不含 `cmd.exe`，所以远端到底跑的是哪种 shell
 * 只能在运行期用探测串试出来（`probe()` + `families` 缓存）。这里给出的
 * 只是「先试哪一支」的顺序。
 *
 * cmd 的判据只认路径末尾（`^` 或 `/`\ 分隔）的 `cmd` / `cmd.exe`：
 * 放在 powershell 判断之后，且不匹配 `cmdlet` 之类含 cmd 前缀的名字。
 *
 * @param {string|null|undefined} shellName
 * @returns {"bash"|"powershell"|"cmd"}
 */
export function shellFamilyOf(shellName) {
  if (typeof shellName === "string" && /powershell|pwsh/i.test(shellName)) return "powershell";
  if (typeof shellName === "string" && /(^|[/\\])cmd(\.exe)?$/i.test(shellName.trim())) return "cmd";
  return "bash";
}

/**
 * PowerShell 分支的包装串（PROTOCOL §4.1，TASK-FIX-PS-SHELL §6.2）。
 *
 * 三处与 bash 根本不同，全是真 PTY 实测出来的：
 *   1. 片段之间用 **CR**（`\r`）提交。用 `\n` 会被 PSReadLine 当成续行，
 *      永远停在 `>> ` 提示符上不执行。
 *   2. 命令本体的换行先归一成 `\n` 再全换成 `\r`（逐行提交；块语句靠在
 *      `>> ` 续行里自己闭合）。
 *   3. 退出码不能靠 `$?`——它是**布尔**。这里用 `$?` + `$Error.Count` 增量
 *      + `$LASTEXITCODE` 变化三条一起判定，判完立刻输出 `<endMark>0/1`，
 *      格式与 bash 分支一致，`splitBuffer()` 不用改。
 *
 * `$__mtBad` 那一行必须紧跟在命令本体之后：`$?` 只反映紧邻的上一条语句。
 *
 * @param {string} command
 * @param {string} startMark
 * @param {string} endMark
 * @returns {string}
 */
export function buildPowerShellPayload(command, startMark, endMark) {
  const body = String(command).replace(/\r\n/g, "\n").replace(/\n/g, "\r");
  return [
    `Write-Output '${startMark}'`,
    `$__mtErr0 = $Error.Count; $__mtLx0 = $LASTEXITCODE`,
    `${body} 2>&1`,
    `$__mtBad = (-not $?) -or ($Error.Count -gt $__mtErr0) -or ($LASTEXITCODE -ne $__mtLx0 -and $LASTEXITCODE -ne 0)`,
    `Write-Output ('${endMark}' + $(if ($__mtBad) { 1 } else { 0 }))`,
  ].join("\r") + "\r";
}

/**
 * 按顶层 `&` 切段（cmd 的命令分隔符）。
 *
 * 三种 `&` **不是**分隔符，必须原样保留：
 *   1. `&&`（条件执行）——前一个或后一个字符是 `&`；
 *   2. 双引号内的 `&`（`echo "a & b"` 是**一个**参数）；
 *   3. 重定向 `>&` / `2>&1` —— 前一个字符是 `>`，`&` 属于重定向语法。
 *
 * 为什么要切：`fixCmdLine()` 只能按**段**判断「这一段会不会读 stdin」，
 * 整行判断会让 `timeout /t 5 & echo A` 里的 `echo A` 被一起改写。
 *
 * @param {string} line
 * @returns {string[]} 段（保留原样的空白，交给调用方 trim/拼回）
 */
function splitCmdSegments(line) {
  const segments = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    if (!inQuotes && ch === "&") {
      const prev = line[i - 1];
      const next = line[i + 1];
      if (next === "&" || prev === "&" || prev === ">") {
        current += ch;
        continue;
      }
      segments.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments;
}

/** `timeout /t N …`（cmd 的等待命令，会读控制台输入）。 */
const CMD_TIMEOUT_RE = /^\s*timeout\s+\/t\s+(\d+)\b([^&|]*)$/i;

/**
 * 会读 stdin 的 cmd 段（这些段后面要追加 `<nul`，否则它们会吃掉后续行）。
 *
 * `more` 是 D1 原始清单点名的第 5 个（0.5.0-R3 补漏）：裸 `more` 无参数读 stdin，
 * 会吃掉后面的结束标记行 → endMark 永不出现 → 撞总超时；**更糟的是之后同一会话的
 * 每条命令都超时**（真 PTY 实测 `verify2/artifacts/probe-more-wedge.json`：
 * afterMore_1 / afterMore_2 / 恢复 `q` 后 / 单次 Ctrl+C 后全是 EXEC_TIMEOUT，
 * 只有第二次 Ctrl+C 才救回来）。加上 `<nul` 后实测 `more <nul & echo A_AFTER`
 * exit 0 / 193ms，连测 6 轮 12/12 无卡死（`.dispatch/0.5.0/r3/probe-more4.json`）。
 * `more` 带文件名时不读 stdin，加 `<nul` 也无害（实测 exit 0 / 62ms）——
 * 不为它写特例判断，保持规则简单。
 */
const CMD_STDIN_READERS = [
  /^\s*pause\b/i,
  /^\s*set\s+\/p\s/i,
  /^\s*choice\b/i,
  /^\s*more\b/i,
];

/** 已经有 stdin 重定向（`< file`）的段：用户自己决定了输入，不要动。 */
const CMD_HAS_STDIN_REDIR = /<\s*(?!&)/;

/**
 * 把一行 cmd 命令里「会读 stdin 的段」改写成不会读 stdin 的等价形式。
 *
 * 为什么必须做（0.5.0 D1，真 PTY 实测）：交互式 cmd 是**逐行读输入缓冲**的。
 * `pause` / `set /p` / `choice` / `timeout` 一旦读到我们的下一行（结束标记那行），
 * 就会把它当**答案吃掉**——结束标记永远打不出来，命令撞总超时被判失败。
 * 实测原始输出里能直接看到 `your input:echo __MT_E_xxxx__%ERRORLEVEL%`。
 *
 * 三条改写规则：
 *   1. `timeout /t N …` → `ping -n N+1 127.0.0.1 >nul`。
 *      为什么不用 `<nul`：给 `timeout` 加 `<nul` 它会**立刻报错退出**（exit 1，不等待），
 *      语义就错了；`ping` 静默等 N 秒、不读 stdin、退出码干净。
 *   2. `pause` / `set /p` / `choice` → 追加 `<nul`（从 NUL 设备读 → 立刻得到 EOF）。
 *   3. 段里已经有 `<`（用户自己重定向了 stdin）→ 原样不动。
 *
 * 只有真的改了某一段时才重新拼行；一段都不用改时**逐字返回原行**
 * （不改写就不该动用户的空格/引号）。
 *
 * @param {string} line 一行 cmd 命令（不含行尾换行）
 * @returns {string}
 */
export function fixCmdLine(line) {
  const source = String(line);
  const segments = splitCmdSegments(source);
  let changed = false;
  const fixed = segments.map((seg) => {
    const raw = seg.trim();
    if (raw === "") return seg;
    const tm = CMD_TIMEOUT_RE.exec(raw);
    if (tm) {
      // timeout /t N 读 stdin 的坑：改成等价的 ping 等待（不读 stdin，时长一致）。
      changed = true;
      return `ping -n ${Number(tm[1]) + 1} 127.0.0.1 >nul`;
    }
    if (CMD_HAS_STDIN_REDIR.test(raw)) return seg; // 用户自己重定向了 stdin，不动
    if (CMD_STDIN_READERS.some((re) => re.test(raw))) {
      changed = true;
      return `${seg} <nul`;
    }
    return seg;
  });
  return changed ? fixed.join(" & ") : source;
}

/**
 * cmd.exe 分支的包装串（0.5.0，SSH 到 Windows 的 `cmd.exe`）。
 *
 * 交互式 cmd 是**逐行读、逐行执行**（没有 `( … )` 子 shell 分组，也没有 `printf` /
 * `$?`），所以按行发，和用户手打完全一样：
 *   1. `echo <startMark>` 打起点标记；
 *   2. 命令本体（多行命令**逐行**提交，每行先过 `fixCmdLine()`）——
 *      读 stdin 的命令在这里被改写成不读 stdin 的形式，否则它会吃掉下一行；
 *   3. `call echo <endMark>[%ERRORLEVEL%]` —— 结束标记与退出码。
 *
 * 第 0 行 `ver >nul` 是**退出码清零**（0.5.0-R3，两条残留缺陷共用这一个修复）：
 * cmd 的**内建命令**（`echo` / `dir` / `set` / `cd`）不会回写 ERRORLEVEL，
 * 只有真的执行到一条会写退出码的命令才会变。所以下面两条都会让后面的命令继承旧码：
 *   - **N1**：会话刚建好时 `probe()` 依次试 bash 的 `printf` / PowerShell 的
 *     `Write-Output`（cmd 下都报「不是内部或外部命令」→ ERRORLEVEL=9009），
 *     最后 cmd 的 `echo __MT_PROBE_…__ok` 成功但**不归零** → 第一条 AI 命令误报 9009；
 *   - **N2**：用户在终端里手打错一个字（9009），下一条成功的 `echo` 继承 9009。
 * `ver` 是内建命令且**会写 ERRORLEVEL=0**：真 PTY 实测（`.dispatch/0.5.0/r3/
 * probe-premise.json`）先制造 9009 → `call echo BEFORE=[%ERRORLEVEL%]` 得 `[9009]`
 * → `ver >nul` → `call echo AFTER_VER=[%ERRORLEVEL%]` 得 `[0]`。
 * `cmd /c exit 0` 同样有效，但 `ver >nul` 更轻（不起子进程、不回显任何东西）。
 *
 * 第 3 行三个细节都不能改（全是真 PTY 实测结论，PROTOCOL §4.1-cmd）：
 *   - **必须 `call echo`**：`call` 让 `%ERRORLEVEL%` 做**二次展开**，拿到上一条命令
 *     刚写入的**新鲜**退出码。普通 `echo` 拿到的是整批行被解析时的旧值
 *     （实测 `cmd /c exit 3` 之后 `echo` 报 0、`call echo` 报 3）。
 *   - **标记后面必须是 `[数字]`**：PTY 会把这行回显出来（回显里是字面量
 *     `%ERRORLEVEL%`），加中括号才能把「回显」和「真结果」分开（§4.2）。
 *   - 行尾一律用 **CR**（cmd 控制台按 CR 提交一行）。
 *
 * 为什么不能用 `setlocal enabledelayedexpansion` + `!VAR!`：本机交互式 cmd 忽略
 * `setlocal` 的开关参数（连作用域都不建立），`!VAR!` 永远原样输出（R1 实测证伪）。
 *
 * @param {string} command
 * @param {string} startMark
 * @param {string} endMark
 * @returns {string}
 */
export function buildCmdPayload(command, startMark, endMark) {
  const body = String(command)
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map(fixCmdLine)
    .join("\r");
  return [
    "ver >nul", // 退出码清零（N1/N2）：内建命令不回写 ERRORLEVEL，这里先写一个 0
    `echo ${startMark}`,
    body,
    `call echo ${endMark}[%ERRORLEVEL%]`,
  ].join("\r") + "\r";
}

/** 退出码判定行的特征（`-not $?` 只在 `$__mtBad = …` 那一行出现）。 */
const EXIT_ECHO_RE = /\$__mtBad = \(-not \$\?\)/;

/**
 * PowerShell 分支的输出清洗（PROTOCOL §4.1-PS，TASK-FIX-PS-SHELL §6.4）。
 *
 * 逐行 CR 提交时 PowerShell 会把提示符、命令回显和续行提示符 `>> ` 一起吐回来。
 * 这些是 shell 噪音，不是命令输出；不清掉会把 4000 字符预算全花在回显上。
 *
 * 关键在于**只切掉回显那一段，不丢掉整行**：真 PTY 实测里见过
 * `1027511XPS C:\Users\…> $__mtBad = …` 这种「真输出 + 提示符重绘」粘在一行，
 * 整行丢弃就把真输出（`1027511`）丢了。所以规则是：
 *
 *   1. CR / CRLF 统一成 LF；
 *   2. 把**嵌在行中的**提示符（`PS C:\…> `）换成换行：它之前是真输出，之后是回显；
 *   3. 丢掉换行后以 `>> `（续行提示符）开头的行：那整行都是我们写进去的续行回显；
 *   4. 在每行的第一个标记（`__MT_S_` / `__MT_E_`）或 `$__mt` 处截断：前缀是真输出，
 *      后缀是回显或竞态残留；
 *   5. **遇到退出码判定行的回显（含 `-not $?` 的那一行）就整体截断**：命令已经跑完，
 *      它后面的全部是包装串回显。这一条是折行残片的根治手段——终端宽度窄时
 *      PSReadLine 会把那一行折成好几段（真 PTY 实测：120 列 + 长提示符下会折出
 *      单独一行 `0` 和 ` -and $LASTEXITCODE -ne 0)`），靠逐行识别永远有漏网的；
 *   6. 丢掉「payload 回显的折行残片」：第 5 条没盖住的（命令回显那一行的折行），
 *      用「整行是某个 `echoLines` 元素的前缀/后缀/全等且长度 ≥ 8」做兑底。
 *
 * 为什么不用「子串」判据：`in-block` 是 `Write-Output 'in-block'` 的子串，但它是
 * 真输出（真 PTY 实测过的误杀）。
 *
 * 第 5 条为什么必须有：真 PTY 实测（`.dispatch/fix-ps/repro8.mjs`）在 **120 列**
 * + 长提示符下把 `$__mtBad = …` 那一行折成 `…$__mtLx0` / `0` / ` -and … -ne 0)`
 * 三段，孤立的 `0` 会混进最终输出（live.txt 里真见过）。靠逐行识别永远有漏网的，
 * 直接截断到这一行最干净。代价：命令的**异步**后置输出（后台作业往终端打东西）
 * 会丢——但 runner 本来就以 endMark 为结束依据，那部分输出原本也领不到。
 *
 * 代价：若命令自己的输出恰好是 payload 某个片段的**前缀或后缀**或全等（长度 ≥ 8），
 * 会被当作回显丢掉。已写入 PROTOCOL §4.6。
 *
 * **只对 PowerShell 分支调用**，bash 分支的输出一个字节都不许变。
 *
 * @param {string} text
 * @param {{echoLines?: string[]}} [opts] echoLines：本次写进 PTY 的 payload 按 CR 拆开
 * @returns {string}
 */
export function cleanPowerShellOutput(text, opts = {}) {
  if (typeof text !== "string" || text.length === 0) return "";
  const echoLines = Array.isArray(opts && opts.echoLines)
    ? opts.echoLines.map((line) => String(line).trim()).filter((line) => line.length >= 8)
    : [];

  // 2. 行中夹的提示符 = 换行（它后面的都是回显）。
  const normalized = text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/PS [A-Za-z]:[^>\n]*> ?/g, "\n");

  const kept = [];
  for (const rawLine of normalized.split("\n")) {
    // 5. 退出码判定行的回显 = 命令已经跑完，后面全是包装串回显 → 整体截断。
    if (EXIT_ECHO_RE.test(rawLine)) break;
    // 3. 整行都是续行回显。
    if (/^>> /.test(rawLine)) continue;
    // 4. 在第一个标记 / 包装串变量处截断，保留前缀（真输出可能在前面）。
    let line = rawLine;
    const cutAt = line.search(/__MT_[SE]_|\$__mt/);
    if (cutAt >= 0) line = line.slice(0, cutAt);
    line = line.replace(/^>> /, "").replace(/\s+$/, "");
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    // 6. 回显的折行残片 / 整行回显 / 截断后剩下的回显前缀。
    //    一般的折行残片至少 8 字符；但 ` 2>&1` 这种尾巴可能折出 `&1` 这类 2 字符
    //    短残片，它们一定含重定向/管道字符，这类也当回显丢。
    const isFragmentOf = (echo) => echo === trimmed || echo.startsWith(trimmed) || echo.endsWith(trimmed);
    const fragment =
      (trimmed.length >= 8 && echoLines.some(isFragmentOf)) ||
      (trimmed.length >= 2 && /[&|>]/.test(trimmed) && echoLines.some(isFragmentOf));
    if (fragment) continue;
    kept.push(line);
  }
  return kept.join("\n").trim();
}

/**
 * cmd.exe 分支的输出清洗（0.5.0-R3，PROTOCOL §4.1-cmd）。
 *
 * 与 PowerShell 分支一样，逐行 CR 提交会让 cmd 把提示符、命令回显和标记行一起吐回来；
 * 不清掉会把 4000 字符输出预算全花在噪音上。每条规则都是真 PTY 实测出来的：
 *   - 回显行：cmd 把提交的**每一行**原样回显（包括 `ver >nul`、`echo __MT_S_…__`、
 *     `call echo __MT_E_…__[%ERRORLEVEL%]`）。
 *   - conhost 标题的 OSC 噪声：PTY 里混着 `ESC ] 0 ; C:\Windows\system32\conhost.exe
 *     - <整段历史命令> BEL`。真 PTY 实测（`verify2/artifacts/probe-conhost-noise.json`）：
 *     同一会话连跑 15 条 `echo`，单条 output 从 **214 字节涨到 917 字节**、最长一行
 *     96→283 字符。`stripTerminalNoise()` 能剥掉它，但 settle() 之前只对 PowerShell
 *     分支调（本函数的前置步骤已改成三个家族都剥，bash 除外）。
 *   - 标记行：起点 / 结束标记自己也会被回显出来。
 *
 * 三条规则：
 *   1. 删掉 `echoLines` 里出现过的行（**逐字匹配，去空白后比较**）。
 *      用「全等」不用「前缀/后缀」是硬性要求：`echo PING_DONE` 的回显与真输出
 *      `PING_DONE` 是后缀关系，用 PowerShell 那套碎片判定会把真输出误删。
 *   2. 删掉**行首**的提示符（`user@host C:\path>`）。cmd 每次重画提示符前会发光标定位串
 *      `ESC [12;1H`，`stripCmdTerminalNoise()` 把它**换成换行**（不是直接删），所以
 *      提示符总是回到行首。为什么不做「行中提示符」：真输出粘上提示符时，
 *      `FIRST24384` 这种前缀无法从正则上区分「真输出 `FIRST`」与「用户名 `24384`」——
 *      那样做会把 `FIRST` 当用户名删掉（真 PTY 实测，真输出一个字节都不能丢）。
 *   3. 删掉纯标记行：`__MT_E_<hex>__[<±数字>]` 与 `__MT_S_<hex>__`。
 *   4. 删掉「提示符残片 + 回显」形态的行（`4>echo __MT_S_x__`）：cmd 先把提示符的前半截
 *      刷出来、再发一次光标定位重画整条，所以我们可能只接到尾巴 `4>`。只在 `>` 后面
 *      紧接的整段正好是回显/标记行时丢（否则保留，它可能是真输出）。
 *
 * 关键约束：命令的**真实输出一个字节都不能丢**（判定标准：`echo NOISE_SAMPLE`
 * 清洗后必须是 `NOISE_SAMPLE`；`dir` 的行数与原文一致，除了上面三类 ——
 * 连真实输出的**空行都保留**，只削掉整段头尾的空行）。
 *
 * **只对 cmd 分支调用**，bash 分支的输出一个字节都不许变。
 *
 * @param {string} text
 * @param {{echoLines?: string[]}} [opts] echoLines：本次写进 PTY 的 payload 按 CR 拆开
 * @returns {string}
 */
export function cleanCmdOutput(text, opts = {}) {
  // 0.5.0-X2（折行回显链）要解决的问题：终端宽度 120 列时，`cmd` 会把超宽的命令回显折成
  // 多行，每行都不等于任何 echoLine → 整段回显漏进 AI 读到的 output（verify4 实测：
  // 命令长 40/90 干净，130/200/400 全漏，echoLeak.from = 130）。
  // 实测结论（对 130/200/400 三个样本逐字复算）：把折行链的每一段**去掉全部空白**后顺序拼接，
  // 比命令去空白**多 1~3 个字符**；在**每个折行边界各去掉一个与上一段末字符相同的字符**后，
  // 拼接结果与 echoLine 去空白**完全相等**（130/200/400 全中）—— PTY 折行时把断点处那个
  // 字符重复吐了一次（`…xxx` | `xxx…`）。修法只能是「把连续若干行拼回一条完整回显，
  // 再与 echoLine 全等比较」；**不许用前缀/后缀碎片匹配**：`echo PING_DONE` 的回显与真输出
  // `PING_DONE` 是后缀关系，碎片判据会把真输出误杀（见下面规则 1 的注释与测试 7）。
  if (typeof text !== "string" || text.length === 0) return "";
  const squash = (s) => s.trim().replace(/\s+/g, " ");
  const echoLines = Array.isArray(opts && opts.echoLines)
    ? opts.echoLines.map((line) => squash(String(line))).filter((line) => line.length > 0)
    : [];

  // cmd 的 PTY 输出是 CRLF；统一成 LF 后再逐行处理。
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

  // 0.5.0-R3D：PTY 会漏 BEL（`\x07`）这类 C0 控制符（cmd 的标题/响铃、conhost 的刷屏）。
  // 只保留 `\n` 与 `\t`，其余 C0（`\x00`-`\x08`、`\x0b`、`\x0c`、`\x0e`-`\x1f`、`\x7f`）全删 ——
  // 真实命令输出不需要它们，留着会让输出变成 `"\x07\n\n\nN1_THIRD"`。
  // 必须在提示符处理**之前**做：否则 `\x07` 会把行首断言、回显逐字比较全部带偏。
  const deControlled = normalized.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");

  // 2. 提示符（`user@host C:\path>`）。
  //    **必须两种位置都处理**，因为 cmd 每次重绘提示符前会发 CSI 光标定位
  //    （`ESC [9;1H`）；`stripTerminalNoise()` 把 CSI 剥掉后提示符就**粘在上一行尾巴上**
  //    （真 PTY P1 实测：`__MT_S_x__24384@NING C:\…>echo FIRST`）。只认行首会整行漏掉。
  //      a) 行中的提示符 → 换成换行：它前面是上一行尾巴（真输出/回显），后面是新一行；
  //      b) 行首的提示符 → 直接删掉（后面如果是真输出就留住）。
  //    路径部分限在 `[^\n>]` 内：不能跨行贪吃，否则会把真输出当路径吃掉。
  //    行中那个**不要加左断言**：「前一个字符不是字母」的断言会把
  //    `FIRST24384@WIN-PC C:\…>` 这种**真输出粘提示符**挡掉。正则扫描本来就是最左优先，
  //    `user@host` 不会被从 `ser@host` 开始匹配，不需要左断言。
  const PROMPT_SRC = String.raw`[A-Za-z0-9_.\-]+@[A-Za-z0-9_.\-]+\s+[A-Za-z]:\\[^\n>]*>`;
  const inlinePrompt = new RegExp(PROMPT_SRC + " ?", "g");
  const lineStartPrompt = new RegExp(`^[ \t]*${PROMPT_SRC} ?`, "g");
  const dePrompted = deControlled.replace(inlinePrompt, "\n").replace(lineStartPrompt, "");

  // 1. 回显行：逐字（去空白）全等比较。
  const isEchoLine = (line) => {
    const key = squash(line);
    return key.length > 0 && echoLines.includes(key);
  };
  // 3. 纯标记行。
  const isMarkLine = (line) =>
    /^__MT_E_[0-9a-f]+__\[-?\d+\]$/.test(line.trim()) ||
    /^__MT_S_[0-9a-f]+__$/.test(line.trim());
  // 4. 被 CSI 光标定位切碎的提示符尾巴 + 回显（真 PTY 实测 P1：`4>echo __MT_S_x__`）。
  //    cmd 重画提示符时前半截可能落在上一段输出里，我们只接到尾巴 `4>`。这种行
  //    后面紧接的整段正好是回显/标记行 → 整行都是包装串噪音。
  //    前缀限得很窄（**不充许含空格、`:` 与 `\\`**）：真输出里带 `>` 很常见，
  //    只有「短且不像路径」的残片才允许被整行丢弃。
  const PARTIAL_PROMPT_RE = /^[^\s>:\\]{1,16}>[ \t]*/;

  // 5. 折行回显链（0.5.0-X2）。
  //    PTY 宽度 120 列时 `cmd` 会把超宽的回显折成多行，每行都不等于任何 echoLine →
  //    整段回显漏进 output（verify4 实测，cols=120：命令 40/90 干净，130/200/400 全漏）。
  //
  //    实测结论（对 130/200/400 三个样本逐字复算）：把折行链的每一段**去掉全部空白**后
  //    顺序拼接，比命令去空白**多 1~3 个字符**；在**每个折行边界各去掉一个与上一段末字符
  //    相同的字符**后，拼接结果与 echoLine 去空白**完全相等**（130/200/400 全中）。
  //    即 PTY 折行时把断点处那个字符重复吐了一次（`…xxx` | `xxx…`）。
  //    所以这里必须「把连续若干行拼回一条完整回显，再与 echoLine 全等比较」。
  //
  //    **不许改成前缀/后缀碎片匹配**：`echo PING_DONE` 的回显与真输出 `PING_DONE` 是
  //    后缀关系，碎片判据会把真输出误杀（见本文件规则 1 的注释与测试 7）。前缀判定
  //    只用于「提前放弃这条链」的剪枝，绝不用于「决定丢行」。
  const echoFlat = echoLines.map((line) => line.replace(/\s+/g, "")).filter((line) => line.length > 0);
  // 链长上限：超过就放弃（保守，宁可漏一点回显也不丢真输出）。
  const WRAP_CHAIN_MAX = 40;

  /**
   * 从第 `start` 行起尝试把折行回显拼回一条整行。
   *
   * 规则：
   *   - 空行不参与拼接（PTY 折到行尾时会多吐一个换行，实测 130/200/400 的链里都夹着
   *     纯空行），但要算进 consumed —— 跳行按**物理行数**算；
   *   - 纯标记行是包装串的终点，遇到就放弃；
   *   - 每拼一段可用两种拼法：直接拼、或（当段首字符与上一段末字符相同时）去掉一个再拼；
   *   - 只接受与某条 echoLine 去空白后**完全相等**；≥2 段的重新拼接才生效
   *     （单行整行回显仍由 `isEchoLine` 处理，行为不变）；
   *   - 剪枝：拼法必须是某条 echoFlat 的前缀，否则丢掉（只影响性能与链长，不影响判定）。
   *
   * @returns {{consumed: number, flat: string}|null} consumed = 要跳过的物理行数
   */
  const consumeWrappedEcho = (lines, start) => {
    if (echoFlat.length === 0) return null;
    // 链头必须是**非空行**：真输出前面那些真空行（剥 C0 / 删标记留下的）不属于任何回显，
    // 不能让链从空行起跳把它们一起吃掉。
    if (lines[start].replace(/\s+/g, "").length === 0) return null;
    const isFlatPrefix = (s) => echoFlat.some((e) => e.startsWith(s));
    let accs = [""];
    let segments = 0;
    let used = 0;
    for (let j = start; j < lines.length && used < WRAP_CHAIN_MAX; j += 1) {
      const line = lines[j];
      if (isMarkLine(line)) return null;
      const flat = line.replace(/\s+/g, "");
      used += 1;
      if (flat.length === 0) continue; // 折行链里夹的空行：不参与拼接，只计入物理行数
      segments += 1;
      const next = [];
      for (const acc of accs) {
        next.push(acc + flat);
        // 折行边界重复字符：上一段末字符 === 本段首字符 → 去掉本段首字符再拼。
        if (acc.length > 0 && flat[0] === acc[acc.length - 1]) next.push(acc + flat.slice(1));
      }
      accs = [...new Set(next)].filter(isFlatPrefix);
      if (accs.length === 0) return null; // 再拼也不可能等于任何回显 → 这条不是折行链
      if (segments < 2) continue; // 单行情形交给 isEchoLine
      const hit = accs.find((acc) => echoFlat.includes(acc));
      if (hit !== undefined) return { consumed: used, flat: hit };
    }
    return null;
  };

  const lines = dePrompted.split("\n");
  const kept = [];
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    if (isMarkLine(rawLine) || isEchoLine(rawLine)) continue;
    // 先判单行整行回显：一条**完整**的回显行永远不会成为折行链的链头，
    // 否则它会顺着链把后面的真输出一起吞掉。
    const wrapped = consumeWrappedEcho(lines, i);
    if (wrapped) {
      i += wrapped.consumed - 1;
      continue;
    }
    const pp = PARTIAL_PROMPT_RE.exec(rawLine);
    if (pp) {
      const rest = rawLine.slice(pp[0].length);
      if (rest !== "" && (isEchoLine(rest) || isMarkLine(rest))) continue;
    }
    // 真实输出的**空行也保留**（`dir` 的分段空行是输出的一部分，丢行就是丢字节）；
    // 其余空白一律不动（行尾 CR 已在归一化里处理过）。
    kept.push(rawLine);
  }
  // 只削掉整体头尾的空行（标记行删掉后会在两端留下空白，C0 剥掉后也会留下纯空行），
  // 中间的一行不动（`dir` 的分段空行是真实输出的一部分）。
  // 与旧实现的差别（0.5.0-R3D）：旧实现只削纯 `\n`，行里带空格/制表的「空白行」也会留在头尾。
  return kept
    .join("\n")
    .replace(/^(?:[ \t]*\n)+/, "")
    .replace(/(?:\n[ \t]*)+$/, "");
}

/**
 * 剥掉 OSC 序列（`ESC ] … BEL` / `ESC ] … ESC \\`）与 stripAnsi 漏掉的其余 CSI。
 *
 * 为什么必须单独剥：
 *   1. 本仓库给每个会话注入了 OSC 7（当前目录），它夹在命令输出里。`stripAnsi()`
 *      的正则（PROTOCOL §4.2 逐字规定，不能改）吃 OSC 时只吃掉前半截，会留下
 *      `ile://NING/C:/…` 这种残渣（真 PTY 实测）。
 *   2. 同一个正则不认 `ESC [57X` 这类以 `X` / `@` 结尾的 CSI，PSReadLine 重绘
 *      经常发，不剥会在输出里留随机字母。
 * **不对 bash 分支用**：bash 分支的输出必须逐字节不变（那是既有测试锁定的
 * 行为，与本卡无关）。PowerShell 与 cmd 两个分支都要用 —— cmd 会话的 PTY 输出里
 * 混着 `ESC ] 0 ; C:\Windows\system32\conhost.exe - <整段历史命令> BEL`
 * （0.5.0-R3 N5：同一会话连跑 15 条 `echo`，单条 output 从 214 字节涨到 917 字节）。
 *
 * @param {string} text
 * @returns {string}
 */
export function stripTerminalNoise(text) {
  if (typeof text !== "string" || text.length === 0) return "";
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

/**
 * cmd.exe 分支专用的终端噪声剥离（0.5.0-R3）。
 *
 * 与 `stripTerminalNoise()` 的**唯一**差别：**光标定位串（`ESC [<row>;<col>H`）换成
 * 换行**，而不是直接删掉。
 *
 * 为什么必须分开（真 PTY 实测，本卡探针 P1/P2/P10）：cmd 每画一条新行前会先发
 * `ESC [12;1H` 把光标移到第 12 行第 1 列。`stripTerminalNoise()` 把它删掉后，
 * **新画的提示符就绪粘在上一行尾巴上**：
 *
 *   `...__MT_E_x__[0]\u001b[12;1H24384@WIN-PC C:\…>` → `...__MT_E_x__[0]24384@WIN-PC C:\…>`
 *   `FIRST\u001b[15;1H24384@WIN-PC C:\…>`  → `FIRST24384@WIN-PC C:\…>`
 *
 * 后半例的左半是真输出（`FIRST`），删成一行后**无法再从正则区分**「真输出 FIRST」与
 * 「用户名 24384」—— 无论怎么调提示符正则，要么漏清洗、要么把真输出吃掉。换成换行后
 * 行边界与光标移动语义一致：提示符回到行首（`cleanCmdOutput()` 第 2 条能删），
 * 光标之上的旧内容（如 `FIRST`）也留在自己那一行。
 *
 * `stripTerminalNoise()` 本身**不能改**（PowerShell 分支与既有测试都锁定了它的行为）。
 *
 * R3 的漏网情形（0.5.0-R3B）：cmd 会把提交的命令写进**窗口标题**
 * `ESC ] 0 ; C:\Windows\system32\conhost.exe - call  echo __MT_E_x__[0] BEL`，
 * 这段标题里含着结束标记的完整文本 → `splitBuffer()` 取 endMark 的**最后一次**匹配时
 * 正好落在 OSC 标题内部 → `afterStart.slice(0, match.index)` 把 OSC **从中间切断**。
 * 切出来的半截 OSC 没有 BEL/ST，上面那条「完整 OSC」正则要求有终止符 → 不匹配 →
 * 残片原样留下（`stripAnsi()` 也不吃它）。所以必须先删完整 OSC、再删尾部半截 OSC；
 * 顺序不能反（反了完整 OSC 的 BEL 之前那段也会被 `[\s\S]*$` 一起吞掉）。
 *
 * @param {string} text
 * @returns {string}
 */
export function stripCmdTerminalNoise(text) {
  if (typeof text !== "string" || text.length === 0) return "";
  return text
    .replace(/\u001b\](?:[^\u0007\u001b]*)(?:\u0007|\u001b\\)/g, "")
    // 被切断的半截 OSC：切点在 afterStart 里，它后面已经没有内容 → 只可能是尾部。
    .replace(/\u001b\][\s\S]*$/g, "")
    // 光标定位（H / f）→ 换行：它语义上就是「跳到另一行」的开头。
    .replace(/\u001b\[\d+;\d*[Hf]/g, "\n")
    // 其余 CSI（含 `ESC [57X`、`ESC [?25h` 这类 stripAnsi 不认的）照旧删。
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

/**
 * PROTOCOL §4.4 的能力探测串。
 *
 * 协议原文只给了这一行命令、没写行尾；写进 PTY 时必须补一个 `\n` 才会被 shell
 * 提交执行（不补的话那行一直停在提示行上，探测永远等不到回显）。与 §4.1 的
 * buildPayload 末尾带换行是同一个理由。
 */
export function buildProbePayload(nonce) {
  return `printf '__MT_PROBE_${nonce}__%s\\n' "ok"\n`;
}

/**
 * PowerShell 分支的探测串（PROTOCOL §4.4，TASK-FIX-PS-SHELL §6.3）。
 *
 * 与 bash 分支的唯一差别是行尾：必须用 **CR** 提交，用 `\n` 会停在 `>> ` 上
 * 不执行（探测永远等不到标记）。`_ok` 直接拼在标记后面，回显与真输出同形。
 *
 * @param {string} nonce
 * @returns {string}
 */
export function buildPowerShellProbePayload(nonce) {
  return `Write-Output '__MT_PROBE_${nonce}__ok'\r`;
}

/**
 * cmd.exe 分支的探测串（0.5.0）。
 *
 * cmd 只有内建 `echo`（没有 `printf`，也没有 `Write-Output`），行尾必须 CR。
 * 回显与真输出同形（都含完整标记）——`probeMarkerSeen()` 的 cmd 分支与 bash 同语义
 * （`includes`）：cmd 若真能执行，标记一定出现；回显先到只说明终端活着，
 * 随后执行输出的那一行会再补一次。
 *
 * @param {string} nonce
 * @returns {string}
 */
export function buildCmdProbePayload(nonce) {
  return `echo __MT_PROBE_${nonce}__ok\r`;
}

/**
 * 探测标记是否真的被「执行」过（PROTOCOL §4.4）。
 *
 * bash 分支的探测串是 `printf '__MT_PROBE_<nonce>__%s\n' "ok"`，回显里只出现
 * `__MT_PROBE_<nonce>__%s`，所以 `includes(marker)` 不会被回显骗过。
 *
 * PowerShell 分支不同：探测串是 `Write-Output '__MT_PROBE_<nonce>__ok'`，**回显本身**
 * 就含完整标记（真 PTY 实测）。所以不能只 `includes`，要排掉 `Write-Output` 的回显行，
 * 否则「终端能回显」就会被当成「终端能执行」。
 *
 * @param {string} text 已 stripAnsi 的累积输出
 * @param {string} marker `__MT_PROBE_<nonce>__ok`
 * @param {"bash"|"powershell"|"cmd"} family
 * @returns {boolean}
 */
export function probeMarkerSeen(text, marker, family) {
  if (typeof text !== "string" || text.length === 0) return false;
  if (typeof marker !== "string" || marker.length === 0) return false;
  if (family !== "powershell") return text.includes(marker);
  return text
    .split(/\r\n|\r|\n/)
    .some((line) => line.includes(marker) && !line.includes("Write-Output"));
}

/**
 * 从（已 stripAnsi 的）buffer 里切出最后一次命令的输出。
 *
 * @param {string} buffer
 * @param {string} startMark
 * @param {string} endMark
 * @returns {{found:boolean, finished:boolean, exitCode:number|null, output:string}}
 */
export function splitBuffer(buffer, startMark, endMark) {
  const text = typeof buffer === "string" ? buffer : "";
  // 回显里也会出现 startMark（它就写在 printf 的参数里）→ 必须取最后一次。
  const startAt = text.lastIndexOf(startMark);
  if (startAt < 0) return { found: false, finished: false, exitCode: null, output: "" };
  const afterStart = text.slice(startAt + startMark.length);

  // endMark 也必须取**最后一次**（与 startMark 的 lastIndexOf 同思路）。
  // 命令输出里可能本身就含本命令的 endMark + 数字（`set -x`、`bash -x`、`history`、
  // `cat` 了自己的脚本），取第一个会把输出截空、还会拿到伪造的 exitCode。
  //
  // 两套格式都要认（0.5.0）：bash / PowerShell 分支是 `<endMark><数字>`，
  // cmd 分支是 `<endMark>[<数字>]`（中括号用来区分 PTY 回显里的字面量 `%ERRORLEVEL%`）。
  const endRe = new RegExp(`${escapeRegExp(endMark)}(?:\\[(\\d+)\\]|(\\d+))`, "g");
  let match = null;
  for (let found = endRe.exec(afterStart); found !== null; found = endRe.exec(afterStart)) {
    match = found;
  }
  if (!match) {
    return { found: true, finished: false, exitCode: null, output: afterStart.trim() };
  }
  const output = afterStart.slice(0, match.index).trim();
  const exitCode = Number.parseInt(match[1] ?? match[2], 10);
  return {
    found: true,
    finished: true,
    exitCode: Number.isFinite(exitCode) ? exitCode : null,
    output,
  };
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 创建命令执行器。
 *
 * @param {object} opts
 * @param {object} [opts.remote] 远程 RemoteRegistry（提供 on/off/write/get；唯一的会话来源）
 * @param {(entry:object)=>void} [opts.log]
 * @param {number} [opts.quietMs] 基础静默阈值（实际阈值 = quietMs * quietFactor）
 * @param {number} [opts.minWaitMs]
 * @param {number} [opts.timeoutMs] 总超时（兜底，不随静默阈值放宽；默认 10 分钟）
 * @param {number} [opts.quietFactor] 静默阈值倍数，默认 DEFAULT_QUIET_FACTOR
 *        （环境变量 MAGPIE_TERMINAL_QUIET_FACTOR 可覆盖，仅用于本机实测/排障）
 * @param {number} [opts.maxQuietMs] 静默阈值的上限（宽限后的天花板），
 *        默认 quietMs × DEFAULT_QUIET_MAX_FACTOR（即 1000 × 16 = 16000ms）；
 *        `run()` 显式传 timeoutMs 时改用 min(timeoutMs / 4, 120000)（TASK-0.4.0-F1）
 * @param {number} [opts.tailGraceMs] 看到结束标记后再等多久才 resolve（默认 120ms），
 *        用于「输出里的伪造 endMark 先到、真实结束标记后到」的情形
 * @param {number} [opts.probeTimeoutMs] 探测**每一支候选家族**的超时上限（默认 5000ms，
 *        且不超过 timeoutMs）；仅供单测/排障降低等待，生产用默认值
 */
export function createCommandRunner(opts = {}) {
  const remote = opts.remote;
  const log = typeof opts.log === "function" ? opts.log : () => {};
  const envFactor = Number.parseFloat(process.env.MAGPIE_TERMINAL_QUIET_FACTOR || "");
  const factorInput = Number.isFinite(opts.quietFactor) ? opts.quietFactor : envFactor;
  const quietFactor = Number.isFinite(factorInput) && factorInput > 0 ? factorInput : DEFAULT_QUIET_FACTOR;
  const defaultQuietMs = Number.isFinite(opts.quietMs) ? opts.quietMs : DEFAULT_QUIET_MS;
  const defaultTimeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const defaultMinWaitMs = Number.isFinite(opts.minWaitMs) ? opts.minWaitMs : DEFAULT_MIN_WAIT_MS;
  const defaultMaxQuietMs = Number.isFinite(opts.maxQuietMs) ? opts.maxQuietMs : null;
  const defaultTailGraceMs = Number.isFinite(opts.tailGraceMs) ? opts.tailGraceMs : DEFAULT_TAIL_GRACE_MS;
  // 0.5.0 需求 6 第三根因：静默到底要不要判「命令已经结束」。
  //
  //   "wait"（默认）：不判。命令没输出就继续等，直到它自己打出结束标记，
  //                   或者撞上总超时（默认 10 分钟，模型可申请到 30 分钟）。
  //                   为什么默认改成这个：AI 跑 `ping -n 40`（40 秒零输出）时，
  //                   静默上限（timeoutMs/4 = 30 秒）先到，命令被 settle 成
  //                   exitCode=null + EXEC_QUIET，agent 记成 failed，模型于是
  //                   换写法重试 —— 用户看到的就是「长任务半路断了」。
  //   "settle"（兼容开关）：旧行为，静默爬到天花板就判 EXEC_QUIET。
  //                   只有单测和排障显式传它；生产调用点（ws.mjs）不传 → "wait"。
  const quietPolicy = opts.quietPolicy === "settle" ? "settle" : "wait";
  const defaultProbeTimeoutMs = Number.isFinite(opts.probeTimeoutMs) ? opts.probeTimeoutMs : DEFAULT_PROBE_TIMEOUT_MS;

  /** sessionId -> "local" | "remote" | null（由 ws.mjs 注入） */
  let sessionResolver = () => null;

  /**
   * sessionId -> shell 展示名（如 `PowerShell 7` / `bash` / `ssh u@h`），由 ws.mjs 注入。
   * 独立于 sessionResolver：现有测试依赖后者的返回值形状（"local" | "remote" | null）。
   */
  let shellNameResolver = () => null;

  /** sessionId -> "ok" | "unsupported"（能力探测缓存，PROTOCOL §4.4） */
  const capabilities = new Map();

  /**
   * sessionId -> "bash" | "powershell" | "cmd"（0.5.0：运行期试出来的 shell 家族）。
   *
   * 为什么不能只靠 `shellNameResolver`：远程会话的 `shell.name` 是 `ssh u@h`
   * （src/ssh/registry.mjs），永远不含 `cmd.exe` —— 远端到底跑的是哪种 shell
   * 只能靠探测串试出来，试出来就缓存在这里，`run()` 直接复用。
   */
  const families = new Map();

  /** sessionId -> 正在执行的那条命令的上下文（排障用：命令、开始时刻、是否 reserved） */
  const active = new Map();

  /** sessionId -> Promise：同一条终端的命令排队执行，一条跑完才跑下一条。 */
  const lanes = new Map();

  /** 把 fn 排到该会话的队尾；返回 fn 的结果。队尾清空时删掉这个 lane。 */
  function enqueue(sessionId, fn) {
    const prev = lanes.get(sessionId) || Promise.resolve();
    // 用 .then(fn, fn)：前一条失败也不许把后面的整条队堵死。
    const next = prev.then(fn, fn);
    // lane 里存的是「不带结果的尾巴」，避免 Unhandled rejection 且不让结果被串下去。
    const tail = next.then(() => {}, () => {});
    lanes.set(sessionId, tail);
    tail.finally(() => { if (lanes.get(sessionId) === tail) lanes.delete(sessionId); });
    return next;
  }

  function setSessionResolver(fn) {
    sessionResolver = typeof fn === "function" ? fn : () => null;
  }

  /** 注入「这个会话用的是哪个 shell」（TASK-FIX-PS-SHELL §6.5）。 */
  function setShellNameResolver(fn) {
    shellNameResolver = typeof fn === "function" ? fn : () => null;
  }

  /** 这个会话的 shell 展示名（解析器抛错时返回 null，不让执行带崩）。 */
  function shellNameOf(sessionId) {
    try {
      return shellNameResolver(sessionId);
    } catch {
      // 解析器自己抛错也不能把命令执行带崩：退化为 bash 分支。
      return null;
    }
  }

  /** 这个会话该走哪个 payload 分支（`"bash" | "powershell" | "cmd"`）。 */
  function familyOf(sessionId) {
    return shellFamilyOf(shellNameOf(sessionId));
  }

  /**
   * 探测时依次试的候选家族（0.5.0）：猜的那支优先，其余按固定顺序补齐。
   *
   * 比如 `ssh u@h` 猜的是 bash → `["bash", "powershell", "cmd"]`；
   * 一个叫 `cmd.exe` 的会话 → `["cmd", "bash", "powershell"]`。
   *
   * @param {string|null|undefined} shellName
   * @returns {("bash"|"powershell"|"cmd")[]}
   */
  function familyCandidates(shellName) {
    const guess = shellFamilyOf(shellName);
    const list = [guess];
    for (const family of ["bash", "powershell", "cmd"]) {
      if (family !== guess) list.push(family);
    }
    return list;
  }

  function registryFor(sessionId) {
    const kind = sessionResolver(sessionId);
    if (kind === "remote" && remote) return remote;
    // resolver 没给答案时退化为「谁有这个会话就用谁」。
    if (remote && typeof remote.get === "function" && remote.get(sessionId)) return remote;
    return null;
  }

  function attach(sessionId, onOutput) {
    const registry = registryFor(sessionId);
    if (!registry || typeof registry.on !== "function") return null;
    registry.on("pty.output", onOutput);
    return () => {
      if (typeof registry.off === "function") registry.off("pty.output", onOutput);
    };
  }

  /** 把命令写进 PTY：远程 remote.write（PROTOCOL §4.1）。 */
  function writeTo(sessionId, payload) {
    const registry = registryFor(sessionId);
    if (!registry || typeof registry.write !== "function") return false;
    registry.write(sessionId, payload);
    return true;
  }

  /**
   * 试**一支**家族：发该家族的探测串，看能否读到 `__MT_PROBE_<nonce>__ok`。
   * @param {string} sessionId
   * @param {"bash"|"powershell"|"cmd"} family
   * @param {number} timeoutMs 这一支的超时上限
   * @returns {Promise<boolean>}
   */
  async function probeFamily(sessionId, family, timeoutMs) {
    const nonce = crypto.randomBytes(6).toString("hex");
    const marker = `__MT_PROBE_${nonce}__ok`;
    const payload =
      family === "powershell"
        ? buildPowerShellProbePayload(nonce)
        : family === "cmd"
          ? buildCmdProbePayload(nonce)
          : buildProbePayload(nonce);

    return await new Promise((resolve) => {
      let buffer = "";
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (detach) detach();
        resolve(value);
      };
      const onOutput = (info) => {
        if (!info || info.id !== sessionId) return;
        buffer += typeof info.data === "string" ? info.data : "";
        if (probeMarkerSeen(stripAnsi(buffer), marker, family)) finish(true);
      };
      const detach = attach(sessionId, onOutput);
      const timer = setTimeout(() => finish(false), timeoutMs);
      if (timer && typeof timer.unref === "function") timer.unref();
      if (!writeTo(sessionId, payload)) finish(false);
    });
  }

  /**
   * 能力探测：每个会话一次，结果按 sessionId 缓存。
   *
   * 0.5.0：家族不再靠名字猜定，而是**运行期依次试**（sh 猜的那支优先，
   * 其余按 bash → powershell → cmd 补齐）：远端是 Windows 的 cmd.exe 时
   * `printf` / `$?` 都不存在，早先只试 bash 一支 → 5 秒拿不到哨兵 →
   * 整台机器上 AI 一条命令都跑不了。
   *
   * 预算：每支不超过 `defaultProbeTimeoutMs`（默认 5000ms，且不超过 timeoutMs），
   * 整轮不超过 `min(timeoutMs, DEFAULT_PROBE_BUDGET_MS = 12000)`。
   * 已试出家族的会话只试那一支，不再重试三支。
   *
   * @param {string} sessionId
   * @returns {Promise<boolean>}
   */
  async function probe(sessionId) {
    const cached = capabilities.get(sessionId);
    if (cached === "ok") return true;
    if (cached === "unsupported") return false;

    const known = families.get(sessionId);
    const candidates = known ? [known] : familyCandidates(shellNameOf(sessionId));
    const perProbeMs = Math.min(defaultProbeTimeoutMs, defaultTimeoutMs);
    const deadline = Date.now() + Math.min(defaultTimeoutMs, DEFAULT_PROBE_BUDGET_MS);

    let supported = false;
    for (const family of candidates) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const ok = await probeFamily(sessionId, family, Math.min(perProbeMs, remaining));
      if (ok) {
        supported = true;
        families.set(sessionId, family);
        break;
      }
    }

    capabilities.set(sessionId, supported ? "ok" : "unsupported");
    if (!supported) {
      log({
        level: "warn",
        code: "EXEC_UNSUPPORTED",
        msg: "pty sentinel probe failed",
        sessionId,
      });
    }
    return supported;
  }

  /**
   * 执行一条命令（对外入口）：参数校验后按会话**排队**，轮到自己才真正执行。
   *
   * 队列语义（0.5.0-R3D）：**同一条终端上，命令按到达顺序一条一条执行；不会并发写 PTY；
   * 也不会丢弃任何一条。**
   *
   * 为什么必须排队、而不是像 R3C 那样直接回 BUSY_SESSION 拒绝：AI SDK 在**一个 step 里
   * 可以返回多个 tool call 并默认并发执行**（`tools: { run_command, edit_file }` 两处接线在
   * src/ai/agent.mjs），模型一步发三条命令是完全正常的行为。拒绝会让后两条被 agent 记成
   * `status:"failed"` / `exitCode:null` / `output:""`，用户看到两个「失败」步骤再等模型重试 ——
   * 违反「AI 全部执行完，中间不要断」。排队则一条不丢、也不会并发写同一个 PTY 串台。
   *
   * @param {{sessionId: string, command: string, quietMs?: number, timeoutMs?: number,
   *          minWaitMs?: number}} input
   * @returns {Promise<{ok: boolean, exitCode: number|null, output: string,
   *          truncated: boolean, userText?: string, code?: string}>}
   */
  async function run(input = {}) {
    // 参数校验留在外层：不合法就快失败，不必排到队尾。
    if (typeof input.sessionId !== "string" || input.sessionId.length === 0) {
      return { ok: false, code: "SESSION_GONE", exitCode: null, output: "", truncated: false, userText: "会话已经结束。" };
    }
    if (typeof input.command !== "string" || input.command.trim().length === 0) {
      return { ok: false, code: "EMPTY_COMMAND", exitCode: null, output: "", truncated: false, userText: "没有要执行的命令。" };
    }
    return await enqueue(input.sessionId, () => runNow(input));
  }

  /**
   * 真正执行一条命令（内部实现，只由 `run()` 在排到队首时调用）。
   *
   * 能走到这里就说明这条会话的上一条命令已经跑完（`enqueue` 保证），所以这里**不再需要**
   * 「忙了就直接拒绝」的检查：同一会话同一时刻只有一条命令在写 PTY。
   */
  async function runNow({ sessionId, command, quietMs, timeoutMs, minWaitMs } = {}) {
    // 这里的 startedAt 只是「探测开始」的时刻，仅用于排障 / active Map；
    // durationMs 用下面真正写载荷时那个局部 startedAt，两者不许混成一个变量。
    active.set(sessionId, { command, startedAt: Date.now(), reserved: true });

    const registry = registryFor(sessionId);
    if (!registry || (typeof registry.get === "function" && !registry.get(sessionId))) {
      active.delete(sessionId);
      return {
        ok: false,
        code: "SESSION_GONE",
        exitCode: null,
        output: "",
        truncated: false,
        userText: "这个终端的会话已经结束。",
      };
    }

    let supported = false;
    try {
      supported = await probe(sessionId);
    } catch (err) {
      // 探测自己抛错也是一条退出路径：不释放会把这个会话的活跃记录留脏。
      active.delete(sessionId);
      throw err;
    }
    if (!supported) {
      // 探测失败也必须释放，否则这个会话的活跃记录留脏。
      active.delete(sessionId);
      return {
        ok: false,
        code: "EXEC_UNSUPPORTED",
        exitCode: null,
        output: "",
        truncated: false,
        userText: USER_TEXT_UNSUPPORTED,
      };
    }

    // 静默阈值：基础值 × 倍数（默认 1000 × 3 = 3000ms）作为**第一次**判定点；
    // 到点但没结束标记就逐次 ×2 宽限，直到 quietCap（默认 1000 × 16 = 16000ms）。
    // 总超时（默认 10 分钟）不随静默阈值放宽，始终是最后的硬兜底。
    //
    // TASK-0.4.0-F1：调用方显式声明「这条要跑很久」（Number.isFinite(timeoutMs)）时，
    // 静默天花板放宽到 min(timeoutMs / 4, 120000)——最多 2 分钟静默，仍远小于总超时。
    // 为什么需要：16 秒静默会把真实的长构建 / 长测试误杀（编译、npm install 的空窗常超 16 秒）。
    // 不传 timeoutMs 时行为与之前完全一致：构造参数的 maxQuietMs 覆盖优先。
    const baseQuiet = (Number.isFinite(quietMs) ? quietMs : defaultQuietMs) * quietFactor;
    const quiet = baseQuiet;
    const declaredLong = Number.isFinite(timeoutMs);
    const quietCap = declaredLong
      ? Math.max(baseQuiet, Math.min(Math.floor(timeoutMs / 4), 120000))
      : (defaultMaxQuietMs !== null
          ? Math.max(baseQuiet, defaultMaxQuietMs)
          : Math.max(baseQuiet, (Number.isFinite(quietMs) ? quietMs : defaultQuietMs) * DEFAULT_QUIET_MAX_FACTOR));
    const limit = Number.isFinite(timeoutMs) ? timeoutMs : defaultTimeoutMs;
    const minWait = Number.isFinite(minWaitMs) ? minWaitMs : defaultMinWaitMs;

    // 家族优先用探测试出来的（families），没试出来才按名字猜。
    const family = families.get(sessionId) || familyOf(sessionId);
    const { startMark, endMark } = makeMarks();
    const payload =
      family === "powershell"
        ? buildPowerShellPayload(command, startMark, endMark)
        : family === "cmd"
          ? buildCmdPayload(command, startMark, endMark)
          : buildPayload(command, startMark, endMark);
    // 日志里绝不出现完整命令（PROTOCOL §4.5）。
    // TASK-FIX17-E R3：前 40 字符也要过 `redact()`。
    //   为什么：这 40 字符是**用户原话切片**，里面可能带 `-p密码`、`--token=…`
    //   或 `C:\Users\<name>\…` 这类绝对路径。logger 那边虽然也会再过一次，
    //   但这里有两条独立理由不能省略：
    //   ① `createCommandRunner({ log })` 的调用方可以传自己的 sink（单测、探针、
    //      将来的日志转发），那份 sink 不一定过 `formatLogLine`；
    //   ② 上游少一次泄漏面总比下游多一次补救划算（security-model §4「单点过滤
    //      漏一次就够出事」）。
    log({
      level: "info",
      code: "COMMAND_RUN_START",
      msg: "running command in pty",
      sessionId,
      family,
      commandLength: command.length,
      commandHead: redact(command.slice(0, 40)),
    });

    const startedAt = Date.now();
    let buffer = "";
    let lastDataAt = startedAt;
    let finished = false;

    return await new Promise((resolve) => {
      let quietTimer = null;
      let totalTimer = null;

      const cleanup = () => {
        finished = true;
        active.delete(sessionId);
        if (quietTimer) clearTimeout(quietTimer);
        if (totalTimer) clearTimeout(totalTimer);
        if (tailTimer) clearTimeout(tailTimer);
        quietTimer = null;
        totalTimer = null;
        tailTimer = null;
        if (detach) detach();
      };

      const settle = (rawOutput, exitCode, extra) => {
        if (finished) return;
        cleanup();
        const stripped = stripAnsi(
          family === "bash"
            ? rawOutput
            : family === "cmd"
              ? stripCmdTerminalNoise(rawOutput)
              : stripTerminalNoise(rawOutput),
        );
        // PowerShell / cmd 分支各多一步清洗（§4.1-PS §4.1-cmd）：bash 分支的输出一个
        // 字节都不许变，所以只有 bash 走原样。
        const cleaned =
          family === "powershell"
            ? cleanPowerShellOutput(stripped, { echoLines: payload.split("\r") })
            : family === "cmd"
              ? cleanCmdOutput(stripped, { echoLines: payload.split("\r") })
              : stripped;
        const { output, truncated } = truncateOutput(cleaned);
        const durationMs = Date.now() - startedAt;
        log({
          level: "info",
          code: "COMMAND_RUN_END",
          msg: "command finished",
          sessionId,
          exitCode,
          durationMs,
          outputLength: output.length,
          truncated,
        });
        resolve({
          ok: true,
          exitCode,
          output,
          truncated,
          durationMs,
          ...(extra || {}),
        });
      };

      // 当前生效的静默阈值：从 quiet（默认 3000ms）开始，每次「到点但仍无结束标记」
      // 就升一档（×2）直到 quietCap（默认 16000ms），到天花板才真的判 EXEC_QUIET。
      // 这样既不切断慢启动命令（`sleep 5; echo late` 第一条输出在 5s），也不切断
      // 长空窗命令（真 PTY 实测 `node --test` 的输出间隔最长 9031ms），
      // 而真正卡住 / 等输入的命令按默认配置 16 秒内给结论，总超时 10 分钟仍是硬兜底。
      //
      // 注意（0.5.0 需求 6）：上面这套「静默到天花板判死」只属于 quietPolicy === "settle"
      // 的兼容分支；默认策略（"wait"）下 quietThreshold 只用来算「多久看一次」，
      // 静默本身不再判死，命令一直等到结束标记或总超时。
      let quietThreshold = quiet;
      // 看到结束标记后的小宽限（修复 3）：让真实结束标记有机会追上伪造的那一条。
      let tailTimer = null;

      const settleFromLastMark = () => {
        const split = splitBuffer(buffer, startMark, endMark);
        if (!split.finished) return;
        settle(split.output, split.exitCode, {});
      };

      // 静默观察（0.5.0 需求 6 第三根因）。
      //
      // 默认策略下这里**不结束命令**，只做两件事：
      //   ① 每 30 秒记一条 COMMAND_IDLE_LONG 日志（排障时能看出「它还在跑，只是没输出」）；
      //   ② 重新挂一个粗粒度定时器继续观察。
      // 真正结束只有两条路：看到 endMark(exitCode)，或总超时（EXEC_TIMEOUT）。
      //
      // 为什么要顺手修掉「热循环」：旧实现里 `split.found === false`（连 startMark 都没出现）
      // 时，重挂间隔算成 `Math.max(20, quietThreshold - idle)` = 20ms，会一直 20ms 空转；
      // 旧的 16 秒天花板把这个空转盖住了，改成不限静默之后它会一直转到总超时。
      let idleLoggedAt = 0;

      const checkQuiet = () => {
        if (finished) return;
        const elapsed = Date.now() - startedAt;
        const idle = Date.now() - lastDataAt;
        // 静默判定只在本命令自己的 buffer/时间戳上算（PROTOCOL §6.7 第 2 点）。
        // elapsed 是「从写完命令到现在」，idle 是「距上次输出」。两者都过阈值才判静默，
        // 且必须有 startMark（否则连通都没通，交给总超时兜底）。
        const split = splitBuffer(buffer, startMark, endMark);
        if (elapsed >= minWait && idle >= quietThreshold && split.found) {
          if (quietPolicy === "settle") {
            if (quietThreshold < quietCap) {
              // 到点但没看到结束标记：升一档再等，不立刻判死（修复 1）。
              quietThreshold = Math.min(quietCap, quietThreshold * 2);
              quietTimer = setTimeout(checkQuiet, Math.max(20, quietThreshold - idle));
              if (quietTimer && typeof quietTimer.unref === "function") quietTimer.unref();
              return;
            }
            settle(split.output, null, { userText: USER_TEXT_QUIET, code: "EXEC_QUIET" });
            return;
          }
          if (idleLoggedAt === 0 || idle - idleLoggedAt >= 30000) {
            idleLoggedAt = idle;
            log({
              level: "info",
              code: "COMMAND_IDLE_LONG",
              msg: "command still running without output",
              sessionId,
              idleMs: idle,
              durationMs: elapsed,
            });
          }
          quietTimer = setTimeout(checkQuiet, 30000);
          if (quietTimer && typeof quietTimer.unref === "function") quietTimer.unref();
          return;
        }
        if (!finished) {
          // startMark 还没出现时用粗粒度重挂，别 20ms 空转。
          const next = split.found ? Math.max(20, quietThreshold - idle) : Math.max(200, Math.min(quietThreshold, 1000));
          quietTimer = setTimeout(checkQuiet, next);
          if (quietTimer && typeof quietTimer.unref === "function") quietTimer.unref();
        }
      };

      const onOutput = (info) => {
        if (!info || info.id !== sessionId) return;
        const chunk = typeof info.data === "string" ? info.data : "";
        if (chunk.length === 0) return;
        buffer += chunk;
        lastDataAt = Date.now();
        const split = splitBuffer(buffer, startMark, endMark);
        if (split.finished && !tailTimer) {
          // 先不 resolve：等 tailGraceMs 后再取一次最后一个 endMark（修复 3）。
          tailTimer = setTimeout(settleFromLastMark, defaultTailGraceMs);
          if (tailTimer && typeof tailTimer.unref === "function") tailTimer.unref();
        }
      };

      // 活跃记录已经在 runNow() 开头 set 过（0.5.0-R3C）；
      // 这里只挂监听，不再重复占位。释放由 cleanup() 里的 active.delete 负责。
      const detach = attach(sessionId, onOutput);

      totalTimer = setTimeout(() => {
        if (finished) return;
        const split = splitBuffer(buffer, startMark, endMark);
        settle(split.output, null, { userText: timeoutTextFor(limit), code: "EXEC_TIMEOUT" });
      }, limit);
      if (totalTimer && typeof totalTimer.unref === "function") totalTimer.unref();

      quietTimer = setTimeout(checkQuiet, Math.max(minWait, quietThreshold));
      if (quietTimer && typeof quietTimer.unref === "function") quietTimer.unref();

      if (!writeTo(sessionId, payload)) {
        settle("", null, { userText: "这个终端的会话已经结束。", code: "SESSION_GONE" });
      }
    });
  }

  /**
   * 会话关闭时清缓存（PROTOCOL §6.7）。家族缓存必须一起清（会话结束别留脏缓存）。
   *
   * 队列尾巴一起删，但**不试图取消正在跑的那条**：它自己会跑到结束标记 / 总超时。
   * 删尾巴仅仅是别再让新命令排进一个已经死掉的会话；会话真回来了会重新建 lane。
   */
  function dispose(sessionId) {
    capabilities.delete(sessionId);
    families.delete(sessionId);
    active.delete(sessionId);
    lanes.delete(sessionId);
  }

  /** 仅供测试：清空全部缓存。 */
  function reset() {
    capabilities.clear();
    families.clear();
    active.clear();
    lanes.clear();
  }

  return { setSessionResolver, setShellNameResolver, run, probe, dispose, reset };
}

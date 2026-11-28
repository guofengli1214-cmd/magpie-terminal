// 「打开所在文件夹」的落地（TASK-FIX17-L1 R6）。
//
// 为什么 spawn 必须可注入：这条路径会真的弹出资源管理器窗口。单测如果直接
// `spawn("explorer.exe", …)`，一次 `node --test` 会弹出几十个窗口，还会在 CI
// （无桌面会话）上留下僵尸进程。所以 `revealPath()` 只做「算 argv + 调注入的
// spawn」，参数对不对是纯函数的断言对象。
//
// Windows 的 `explorer.exe /select,<path>` 有三个坑（都在这里处理）：
//   ① 参数是**一个**整体（`/select,` 与路径不能拆成两个 argv）；
//   ② 路径里有逗号时 explorer 会按「下一段」理解 —— 我们只传一条参数，
//      末尾的逗号不会造成分裂（explorer 只按第一个逗号切分）；
//   ③ 目录不能用 `/select,`（会打开父目录），目录本身就够了。

import { spawn as nodeSpawn } from "node:child_process";
import path from "node:path";

/**
 * `target` 是否落在 `dir` 之内（含 dir 本身）。
 *
 * 用 `path.posix/win32.relative` 而不是字符串前缀：`C:\a\downloads2` 以 `C:\a\downloads`
 * 为前缀，但不是子路径 —— 前缀判断会把它放进来。
 * 默认按宿主语义（`path` / `path.win32` / `path.posix` 里的宿主那个）；单测注入
 * `platform` 才能验证另一平台的路径语义（与 `revealArgv` 的 platform 参数对齐）。
 *
 * @param {string} dir 已归一的绝对目录
 * @param {string} target 用户给的路径（相对路径视为不合法）
 * @param {{platform?: string}} [opts]
 * @returns {boolean}
 */
export function isPathInside(dir, target, opts = {}) {
  if (typeof dir !== "string" || dir.length === 0) return false;
  if (typeof target !== "string" || target.length === 0) return false;
  // 默认宿主语义（真跑时 dir/target 都是本机真实路径）；单测注入 platform 才能验另一平台的语义。
  const p = (opts.platform || process.platform) === "win32" ? path.win32 : path.posix;
  if (!p.isAbsolute(target)) return false;
  const base = p.resolve(dir);
  const resolved = p.resolve(target);
  const rel = p.relative(base, resolved);
  if (rel === "") return true;
  if (rel.startsWith("..")) return false;
  return !p.isAbsolute(rel);
}

/**
 * 算「打开所在文件夹」的命令与参数（纯函数，单测的主断言对象）。
 *
 * @param {string} target 已经确认落在下载目录内的绝对路径
 * @param {{platform?:string, isDirectory?:boolean}} [opts]
 * @returns {{command:string, args:string[]}}
 */
export function revealArgv(target, opts = {}) {
  const platform = opts.platform || process.platform;
  const isDirectory = opts.isDirectory === true;
  // 按**目标平台**的路径语义 resolve：在 Windows 上用 path.resolve 会把
  // `/home/x/dl/a.txt` 变成 `C:\\home\\x\\dl\\a.txt`，单测就无法验证 POSIX 分支。
  const paths = platform === "win32" ? path.win32 : path.posix;
  const resolved = paths.resolve(String(target || ""));
  if (platform === "win32") {
    return {
      command: "explorer.exe",
      // 文件 → `/select,<path>`（在资源管理器里选中它）；目录 → 目录本身。
      args: [isDirectory ? resolved : `/select,${resolved}`],
    };
  }
  if (platform === "darwin") {
    return { command: "open", args: isDirectory ? [resolved] : ["-R", resolved] };
  }
  // Linux / 其它：xdg-open 只能开目录，文件就先开它所在目录。
  return { command: "xdg-open", args: [isDirectory ? resolved : paths.dirname(resolved)] };
}

/**
 * 等 exit 的上限（毫秒）。
 *
 * `explorer.exe` 有时会一直不退出（它把请求转交给已经在跑的资源管理器后自己挂着），
 * 所以不能无限等：到点就按成功算，否则「打开所在文件夹」会挂在请求里。
 */
export const REVEAL_WAIT_MS = 1500;

/**
 * 打开 `target` 所在文件夹，并**如实**回报结果（0.4.0 E2）。
 *
 * `spawnImpl` 可注入（单测断言 argv、不真开窗口）。返回的句柄已经 `unref()`
 * 并 `detached`，所以文件管理器窗口不会把服务进程拖住。
 *
 * 为什么必须等事件：`spawn()` 本身是同步返回的 —— 命令不存在（`ENOENT`）也是
 * 之后以 `'error'` 事件异步告诉我们的。旧实现直接 `return {ok:true}`，于是
 * 「提示已打开、窗口没出来」成了默认结局（还会因为没人监听 `'error'` 把
 * ENOENT 抛到进程级）。这里挂上 `'error'` / `'exit'`，把真实结果带回去。
 *
 * @param {string} target
 * @param {{spawnImpl?:Function, platform?:string, isDirectory?:boolean, waitMs?:number}} [opts]
 * @returns {Promise<{ok:boolean, code?:string, userText?:string, command:string, args:string[], exitCode?:number|null, waited?:boolean}>}
 */
export function revealPath(target, opts = {}) {
  const spawnImpl = typeof opts.spawnImpl === "function" ? opts.spawnImpl : nodeSpawn;
  const platform = opts.platform || process.platform;
  const { command, args } = revealArgv(target, opts);
  const waitMs = Number.isFinite(Number(opts.waitMs)) && Number(opts.waitMs) >= 0
    ? Number(opts.waitMs)
    : REVEAL_WAIT_MS;
  let child;
  try {
    child = spawnImpl(command, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
  } catch (err) {
    // 少数注入实现（以及被 EBADF 之类打中的 spawn）会同步抛。
    return Promise.resolve({
      ok: false,
      code: err && err.code === "ENOENT" ? "REVEAL_NO_COMMAND" : "REVEAL_FAILED",
      userText:
        err && err.code === "ENOENT"
          ? `这台电脑上找不到打开文件夹的程序（${command}）。`
          : `打开文件夹失败：${err && err.message ? err.message : "未知错误"}`,
      command,
      args,
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // 无论成败都 unref：文件管理器窗口不能拦住进程退出。
      if (child && typeof child.unref === "function") child.unref();
      resolve({ command, args, ...result });
    };

    // 超时保护：explorer.exe 可能长时间不退出（见 REVEAL_WAIT_MS 的注释）。
    const timer = setTimeout(() => settle({ ok: true, waited: true }), waitMs);
    if (timer && typeof timer.unref === "function") timer.unref();

    if (child && typeof child.on === "function") {
      child.on("error", (err) => {
        if (err && err.code === "ENOENT") {
          settle({
            ok: false,
            code: "REVEAL_NO_COMMAND",
            userText: `这台电脑上找不到打开文件夹的程序（${command}）。`,
          });
          return;
        }
        settle({
          ok: false,
          code: "REVEAL_FAILED",
          userText: `打开文件夹失败：${err && err.message ? err.message : "未知错误"}`,
        });
      });
      child.on("exit", (code) => {
        const exitCode = Number.isFinite(Number(code)) ? Number(code) : null;
        /* Windows explorer.exe 的退出码不可靠：即使窗口开出来了，它也可能以 1
         * 退出（尤其是把请求转交给已有实例时）。所以 win32 + explorer.exe 下
         * 0 与 1 都按成功处理；其它平台的 0 才算成功。 */
        const explorerOk = platform === "win32" && command === "explorer.exe";
        if (exitCode === null || exitCode === 0 || (explorerOk && exitCode === 1)) {
          settle({ ok: true, exitCode });
          return;
        }
        settle({
          ok: false,
          code: "REVEAL_EXIT",
          userText: `打开文件夹时系统返回了错误（退出码 ${exitCode}）。`,
          exitCode,
        });
      });
    } else {
      // 注入的空壳句柄（没有 on）：没有任何可等的事件，按「交给系统了」处理。
      settle({ ok: true, waited: true });
    }
  });
}

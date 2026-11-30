// 唯一入口：只做编排。解析 query → 建 store → 建 WS → 建视图 → 启动。

import constants from "./core/constants.js";
import createSessionStore from "./core/session-store.js";
import createWsClient from "./core/ws-client.js";
import api from "./core/api.js";
import createTabBar, { shellShortName } from "./ui/tab-bar.js";
import createTerminalView from "./ui/terminal-view.js";
import createStatusBar from "./ui/status-bar.js";
import createAgentStore from "./core/agent-store.js";
import createAiDrawer from "./ui/ai-drawer.js";
import createToastStack from "./ui/toast.js";
import createSettingsPanel from "./ui/settings-panel.js";
import createRail from "./ui/rail.js";
import createHostsPanel from "./ui/hosts-panel.js";
import createFilePanel from "./ui/file-panel.js";
import createCommandOrb from "./ui/command-orb.js";
import createAgentBubbles from "./ui/agent-bubbles.js";

const root = document.querySelector('[data-role="app"]');
const railHost = document.querySelector('[data-role="rail"]');
const tabbarHost = document.querySelector('[data-role="tabbar"]');
const mainHost = document.querySelector('[data-role="main"]');
const terminalHost = document.querySelector('[data-role="terminal-host"]');
const aiDrawerHost = document.querySelector('[data-role="ai-drawer"]');
const aiHandle = document.querySelector('[data-role="ai-handle"]');
const aiHandleBadge = document.querySelector('[data-role="ai-handle-badge"]');
const toastHost = document.querySelector('[data-role="toast-stack"]');
const settingsHost = document.querySelector('[data-role="settings-host"]');
const statusHost = document.querySelector('[data-role="statusbar"]');
const filePanelHost = document.querySelector('[data-role="file-panel-host"]');
const terminalEmptyHost = document.querySelector('[data-role="terminal-empty"]');

const store = createSessionStore();
// Agent 状态独立成 store（PROTOCOL-AGENT.md §7），视图订阅它而不是污染会话 store。
const agentStore = createAgentStore();

// TASK-FIX17-B：没有骨架时（node --test 直接 import 本文件的纯函数）不做
// 任何 DOM 副作用。页面里没有 `[data-role="app"]` 时下面的 init() 本来就跑不成，
// 所以这层守卫不是为了容错而存在，是为了让纯函数可单测。
const banner = document.createElement("div");
banner.setAttribute("data-role", "banner");
banner.setAttribute("role", "status");
banner.hidden = true;
// 提示条放进主区顶部（骨架里 root 是网格容器，往里塞第五个格子会破布局）。
if (mainHost) mainHost.insertBefore(banner, mainHost.firstChild);

let health = null;
let lastAttachedId = null;
// 重连时已发过 pty.attach、还在等 session.resumed / SESSION_GONE 的 id。
const resumePendingIds = new Set();
// 重连时已发过 agent.attach、还在等 agent.state 的 AI 会话 id（0.4.0 需求 6：
// AI 任务与 socket 解耦，重连后要把在跑任务的输出流接管回来，别重复发）。
const resumePendingAgentAttach = new Set();
// 0.5.0 F3：刚发出去的 attach 还没被回应（服务端的 TASK_NOT_FOUND 帧不带 aiSessionId，
// 只能按 FIFO 认领）。每个 id 一个超时定时器，超时按 "gone" 收尾。
const pendingAttachIds = new Set();
const aiAttachWait = new Map();
// 0.5.0 F3：最近一次已落盘的 AI 会话 id。整页刷新后 store 是空的，
// currentServerSessionId() 一定是 null —— 续接只能靠这个记在 localStorage 里的 id。
const AI_LAST_SESSION_KEY = "magpie.term.aiLastSession";
// 0.5.0 D2：整页刷新后要把终端标签接回来。
// 刷新后 store 是空的，open 分支遍历 snapshot.sessions 零次迭代，一个 pty.attach
// 都不发 → 服务端 10 秒回收 PTY → 在跑的 AI 命令必挂（EXEC_UNSUPPORTED）。
// 所以把「上一页还开着的终端 id + 当时选中的那个」记在 localStorage 里，open 时补发。
const TERM_LAST_KEY = "magpie.term.lastTerminals";
// 首次 open 处理完之前不许写盘：刷新瞬间 store 是空的，subscribe 会先跑一遍，
// 那时写等于把记录清空，记录一没就再也接不回来了。
let terminalsRecallDone = false;
// 刷新前选中的终端 id（只在 store 为空即「真刷新」时用，重连走 store 自己的 activeId）。
let lastActiveTerminalId = null;
// 等 attach 回应的最长时间：超过就按「服务端没有这个任务」收尾（服务端 attach 是同步的，
// 6 秒还没回应只能说明它掉线了 / 根本没收到）。
const AI_ATTACH_WAIT_MS = 6000;
let aiDrawer = null;
let toastStack = null;
let settingsPanel = null;
let rail = null;
let tabBar = null;
let statusBar = null;
let terminalView = null;
let wsClient = null;
let hostsPanel = null;
let filePanel = null;
let commandOrb = null;
// 0.4.0：未开抽屉时的气泡列（与抽屉读同一份 agentStore 快照）。
let agentBubbles = null;
// 远程会话建连中的 hostId → 等 session.created 时补上的元数据（用于建标签后同步面板）。
let pendingRemoteHost = null;

function showBanner(text) {
  banner.textContent = text;
  banner.hidden = false;
}

function hideBanner() {
  banner.textContent = "";
  banner.hidden = true;
}

function parseQuery() {
  const params = new URLSearchParams(location.search);
  const theme = params.get("theme");
  // `theme-dark` / `theme-light` 是 A 批的类名，B 批的正式名字是 `is-dark` /
  // `is-light`（AC6 要求「类有对应 CSS 规则」，且 classes 在 tokens.css 里
  // 必须有真实声明）。这里两个都留：`theme-*` 兼容旧页面的外部引用，
  // `is-*` 由 applyTheme() 按**实际生效的背景色**写，不在这里猜。
  if (theme === "dark" || theme === "light") {
    document.documentElement.style.colorScheme = theme;
    if (theme === "dark") document.documentElement.classList.add("theme-dark");
    else document.documentElement.classList.add("theme-light");
  }
  // 页面由自己的服务发出，端口以 location 为准（兼容 magpie.options.port 改动）。
  const portFromLocation = Number(location.port);
  return {
    theme,
    lang: params.get("lang") || "zh-CN",
    port: Number.isFinite(portFromLocation) && portFromLocation > 0 ? portFromLocation : constants.DEFAULT_PORT,
  };
}

// TASK-FIX17-B：同样的守卫。没有 `location` 时（node --test 直接 import 本文件）
// 用一份空选项，不抛错。
const options = typeof location === "undefined" ? { theme: null, lang: null, port: constants.DEFAULT_PORT } : parseQuery();
if (options.lang && typeof document !== "undefined") document.documentElement.lang = options.lang;

/* ======================================================================
 * 主主题链路（TASK-FIX17-B R1 / R2 / R3 / AC3 / AC6 / AC7）
 *
 * 数据流：
 *   GET /api/theme ──▶ applyTheme(payload)
 *                       ├─ 写 --magpie-* 到 <html>（变量变成真的）
 *                       ├─ 算亮度 → is-dark / is-light（AC6）
 *                       ├─ 写 --mt-font-scale + 根字号（AC7）
 *                       └─ terminalView.refreshTheme()（所有实例，AC5）
 *
 * 为什么是**轮询**而不是事件：magpie 改主题时，插件页面已经不在带路页了，
 * `window.magpie` 在这个 origin 是 undefined（page/index.html:29 →
 * boot.js:98），bridge 的 onTheme 收不到。magpie 也没有其它持久通道。
 * 服务端现读 `~/.config/magpie/settings.json`（带 mtime 缓存）是唯一可靠来源，
 * 轮询是让它「实时」的最小代价：一次 200 字节的 loopback GET。
 *
 * 可测性（卡里的约束）：纯计算部分（亮度、字号、差异比较）导出成纯函数，
 * 轮询用可注入的 `setTimer` / `clearTimer`，所以 AC3 能用假定时器推。
 * ====================================================================== */

/** 轮询间隔（毫秒）。magpie 改设置是人工动作，1 秒足够快且能忽略不计。 */
const THEME_POLL_MS = 1000;

/**
 * 解析 CSS 色值成 `[r,g,b]`。
 * 支持 `#rgb` / `#rgba` / `#rrggbb` / `#rrggbbaa` / `rgb()` / `rgba()`。
 * 解析不了返回 null（调用方据此保留上一次的判定，不默认成深色）。
 *
 * @param {unknown} value
 * @returns {[number,number,number]|null}
 */
export function parseCssColor(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  const hex = /^#([0-9a-fA-F]{3,8})$/.exec(text);
  if (hex) {
    const body = hex[1];
    const expand = (s) => Number.parseInt(s.length === 1 ? s + s : s, 16);
    if (body.length === 3 || body.length === 4) {
      return [expand(body[0]), expand(body[1]), expand(body[2])];
    }
    if (body.length === 6 || body.length === 8) {
      return [
        Number.parseInt(body.slice(0, 2), 16),
        Number.parseInt(body.slice(2, 4), 16),
        Number.parseInt(body.slice(4, 6), 16),
      ];
    }
    return null;
  }
  const fn = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(text);
  if (fn) {
    return [
      Math.min(255, Math.max(0, Math.round(Number(fn[1])))),
      Math.min(255, Math.max(0, Math.round(Number(fn[2])))),
      Math.min(255, Math.max(0, Math.round(Number(fn[3])))),
    ];
  }
  return null;
}

/**
 * sRGB 相对亮度（WCAG 定义，gamma 展开后再加权）。
 * @param {[number,number,number]} rgb
 * @returns {number} 0（黑）… 1（白）
 */
export function relativeLuminance(rgb) {
  if (!Array.isArray(rgb) || rgb.length < 3) return 0;
  const channel = (v) => {
    const c = Math.min(255, Math.max(0, Number(v))) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
}

/** 亮度阈值：与研究卡 design.md 一致。 */
export const DARK_LUMINANCE_THRESHOLD = 0.45;

/**
 * 由背景色判定深浅色。
 * 服务端已经算过一遍（它知道 magpie 的 `theme` 设置），这里是**第二道保险**：
 * 万一注入的颜色与设置不符（用户自定义主题、`color-mix()` 解析差异），
 * 以「实际渲染出来的背景色」为准，避免页面变成「半套深色半套浅色」。
 *
 * @param {unknown} bg
 * @returns {"dark"|"light"|null} 解析不了返回 null（调用方保留旧判定）
 */
export function schemeForBackground(bg) {
  const rgb = parseCssColor(bg);
  if (!rgb) return null;
  return relativeLuminance(rgb) < DARK_LUMINANCE_THRESHOLD ? "dark" : "light";
}

/**
 * magpie 的 `textSize`（百分比）转成根字号（px）。
 * 夹在 80…160%：magpie 的设置面板自己也只给这个区间，超出不是「更大的字」而是
 * 「布局碎掉」，所以宁可夹住。
 *
 * @param {unknown} percent
 * @returns {number} px
 */
export function fontPxForTextSize(percent) {
  const value = Number(percent);
  const clamped = Number.isFinite(value) ? Math.min(160, Math.max(80, value)) : 100;
  return Math.round(13 * (clamped / 100) * 100) / 100;
}

/** 上一套主题的指纹：key 变才动手，避免每秒重写 CSS 变量、每秒重画 xterm。 */
let lastThemeKey = null;

/**
 * 把一份 `/api/theme` 响应应用到页面。**纯 DOM 操作**，不取网络。
 *
 * @param {{tokens?:Record<string,string>, scheme?:string, textSize?:number, lang?:string}} payload
 * @param {object} [deps]
 * @param {{documentElement?:object}|object} [deps.doc] 传入 Document 或直接传 `<html>` 元素
 * @param {(info:{scheme:string,first:boolean,fontPx:number}) => void} [deps.onChanged]
 * @returns {{changed:boolean, scheme:"dark"|"light", key:string}}
 */
export function applyThemePayload(payload, deps = {}) {
  const doc = deps.doc || document;
  // 接受 Document（有 documentElement）或直接给 `<html>` 元素：两种调用方式都支持，
  // 单测可以只搭一个极简 `<html>` 桩，不必造整份 Document。
  const root = doc.documentElement || doc;
  const tokens = payload && typeof payload.tokens === "object" && payload.tokens ? payload.tokens : {};
  const onChanged = typeof deps.onChanged === "function" ? deps.onChanged : null;

  const scheme =
    payload && (payload.scheme === "dark" || payload.scheme === "light")
      ? payload.scheme
      : schemeForBackground(tokens["--magpie-bg"]) || "light";
  const fontPx = fontPxForTextSize(payload ? payload.textSize : 100);

  const key = JSON.stringify({ t: tokens, s: scheme, f: fontPx });
  if (key === lastThemeKey) return { changed: false, scheme, key };
  const first = lastThemeKey === null;
  lastThemeKey = key;

  // ① 变量：服务端已经过白名单，这里原样写。
  for (const [name, value] of Object.entries(tokens)) {
    if (!/^--[a-z0-9-]+$/.test(name)) continue;
    if (typeof value !== "string" || !value) continue;
    try {
      root.style.setProperty(name, value);
    } catch {
      // 非法值：跳过这一个，不影响其余变量。
    }
  }

  // ② 深浅色类（AC6）。两个类互斥，永远只留一个。
  root.classList.toggle("is-dark", scheme === "dark");
  root.classList.toggle("is-light", scheme !== "dark");
  // color-scheme 让滚动条 / 原生控件也跟着走（UA 绘制的部件只认它）。
  root.style.colorScheme = scheme;
  // 标记「服务端已给过主题」：tokens.css 里那条兜底底色只在**没有**这个标记时生效。
  root.setAttribute("data-mt-served", "1");

  // ③ 字号（AC7）：magpie 的 textSize 映射到根字号与终端的 --term-font-size。
  root.style.fontSize = `${fontPx}px`;
  root.style.setProperty("--mt-font-scale", String(Math.round((fontPx / 13) * 1000) / 1000));

  // ④ 通知终端。**所有**实例都要重上色（AC5）：xterm 的 theme 是构造时的
  //    JS 对象，改 CSS 变量不会自动生效（theme-tokens.md §4）。
  if (onChanged) onChanged({ scheme, first, fontPx });
  return { changed: true, scheme, key };
}

/** 只给测试用：清掉指纹缓存，让下一发 applyThemePayload 一定生效。 */
export function resetThemeFingerprint() {
  lastThemeKey = null;
}

/**
 * 建一个远程标签（TASK-V2-B §2.6）。终端只有这一种（本机 PTY 已删）。
 * 帧带 hostId，服务端建连成功后才回 session.created（kind=remote）。
 */
function createRemoteTab(host) {
  if (!host || typeof host.id !== "string") return;
  if (store.getSnapshot().sessions.length >= constants.TAB_LIMIT) {
    showBanner(`标签数量已达上限（${constants.TAB_LIMIT}）。关掉一个再新建。`);
    setTimeout(hideBanner, 5000);
    return;
  }
  const sent = wsClient.send({ type: "pty.create", hostId: host.id });
  if (!sent) {
    showBanner("连接还没就绪，远程标签没发出去。点状态栏「重连」后重试。");
    setTimeout(hideBanner, 5000);
    return;
  }
  pendingRemoteHost = host;
  if (statusBar) statusBar.setNotice(`正在连接 ${host.name}…`, "info");
}

function sendResize(id, cols, rows) {
  wsClient.send({ type: "pty.resize", id, cols, rows });
  // PTY 尺寸是服务端权威，把它同步进 store，状态栏 / 调试出口才看得到真值。
  store.patchSession(id, { cols, rows });
}

/**
 * 标签上的 shell 文案：远程会话的 shell 名（`ssh u@h`），没有就给 `ssh`。
 * 本机 PTY 已删，不再有 sentinel 降级分支。
 */
function shellSummary(info) {
  const name = info && info.shell && info.shell.name ? info.shell.name : "";
  return name || "ssh";
}

/** 远程会话的展示地址 `host:port`（端口是 22 就不写，卡片 D5：两行徒标不超过 120px）。 */
function remoteAddrOf(frame) {
  const host = frame && typeof frame.host === "string" ? frame.host : "";
  if (!host) return null;
  const port = Number(frame.port);
  return Number.isFinite(port) && port > 0 && port !== 22 ? `${host}:${port}` : host;
}

function handleFrame(frame) {
  const handled = dispatchFrame(frame);
  // 每个 `agent.*` 帧处理**末尾**刷新气泡列。放在这里而不是每个 case
  // 里，是为了让「以后新加一个 agent.* 分支忘了刷」这种漏没法再发生。
  if (frame && typeof frame.type === "string" && frame.type.startsWith("agent.")) {
    refreshAgentBubbles();
  }
  return handled;
}

function dispatchFrame(frame) {
  switch (frame.type) {
    case "session.created": {
      const id = frame.id;
      // 会话只有远程一种（本机 PTY 已删）。
      store.addSession({
        id,
        shell: shellSummary(frame),
        cwd: frame.cwd || "",
        status: "running",
        exitCode: null,
        cols: frame.cols || 80,
        rows: frame.rows || 24,
        kind: "remote",
        hostId: frame.hostId || null,
        hostName: frame.hostName || frame.host || "远程主机",
        hostAddr: remoteAddrOf(frame),
      });
      terminalView.ensure(id);
      store.patchSession(id, {
        cols: frame.cols || 80,
        rows: frame.rows || 24,
      });
      if (!store.getSnapshot().activeId || store.getSnapshot().activeId === id) {
        store.setActive(id);
      }
      // 用户点主机就是为了用这条远程会话：建好后把焦点切过去。
      if (pendingRemoteHost && pendingRemoteHost.id === (frame.hostId || null)) {
        store.setActive(id);
      }
      pendingRemoteHost = null;
      if (hostsPanel) hostsPanel.sync();
      // 新会话：服务端已经在 pty.create 时按正确尺寸建好，不需要 attach 去换尺寸，
      // 更没有 recentOutput 需要 replay。
      if (store.getSnapshot().activeId === id) terminalView.attach(id);
      else attachActive();
      return;
    }
    case "session.resumed": {
      // 重连后服务端确认这个会话还活着：刷新元数据并重建滚动缓冲。
      const id = frame.id;
      const existing = store.getSession(id);
      if (!existing) {
        // 理论上不该发生（只有已知 id 才 attach），保守起见按新会话处理。
        store.addSession({
          id,
          shell: shellSummary(frame),
          cwd: frame.cwd || "",
          status: "running",
          exitCode: null,
          cols: frame.cols || 80,
          rows: frame.rows || 24,
          kind: "remote",
          hostId: frame.hostId || null,
          hostName: frame.hostName || frame.host || "远程主机",
          hostAddr: remoteAddrOf(frame),
        });
      } else {
        store.patchSession(id, {
          shell: shellSummary(frame),
          cwd: frame.cwd || existing.cwd,
          status: "running",
          exitCode: null,
          cols: frame.cols || existing.cols,
          rows: frame.rows || existing.rows,
          kind: "remote",
          hostId: frame.hostId || existing.hostId || null,
          hostName: frame.hostName || existing.hostName || null,
          hostAddr: remoteAddrOf(frame) || existing.hostAddr || null,
        });
      }
      terminalView.ensure(id);
      terminalView.replay(id, frame.recentOutput || "");
      // 0.5.0 D2：刷新后要回到刷新前选中的那个标签，而不是「谁先回来算谁」。
      if (lastActiveTerminalId && lastActiveTerminalId === id) {
        store.setActive(id);
        lastActiveTerminalId = null;
      }
      if (!store.getSnapshot().activeId || store.getSnapshot().activeId === id) {
        store.setActive(id);
      }
      attachActive();
      resumePendingIds.delete(id);
      return;
    }
    case "pty.output": {
      terminalView.write(frame.id, frame.data);
      return;
    }
    case "session.cwd": {
      // TASK-V4-G §5.1：服务端从 OSC 7 解出来的当前目录。
      // 先写进 store（状态栏 / AI 上下文都读它），再交给文件面板决定要不要跳。
      if (frame.id && store.getSession(frame.id) && typeof frame.cwd === "string") {
        store.patchSession(frame.id, { cwd: frame.cwd });
      }
      if (filePanel) filePanel.onSessionCwd(frame.id, frame.cwd);
      return;
    }
    case "pty.exit": {
      const session = store.getSession(frame.id);
      resumePendingIds.delete(frame.id);
      if (!session) {
        terminalView.dispose(frame.id);
        return;
      }
      store.patchSession(frame.id, { status: "exited", exitCode: frame.exitCode });
      if (frame.exitCode !== null && frame.exitCode !== undefined) {
        terminalView.writeln(
          frame.id,
          `\r\n[进程已退出，退出码 ${frame.exitCode}] 点左上角「+」新建一个标签。\r`,
        );
      } else {
        terminalView.writeln(frame.id, "\r\n[会话已关闭] 点左上角「+」新建一个标签。\r");
      }
      return;
    }
    case "pty.error": {
      // 内核未就绪的显式信号（TASK-V3-C §6.7）：agent.run 被服务端判成坏帧。
      // 只有在「刚发了 agent.run、还没收到任何 agent.* 帧」时才这么解读，
      // 避免把普通 pty 错误误报成内核缺失。
      if (
        frame.code === "BAD_FRAME" &&
        pendingAgentRequestId &&
        agentStore &&
        agentStore.getSnapshot().status === "running" &&
        // 只有「这个 BAD_FRAME 针对的就是当前活动任务」时才当成内核未就绪：
        // 别的任务还在跑时，新请求被拒不能把老任务的界面清掉（修复 B/C 的配套）。
        agentStore.getSnapshot().requestId === pendingAgentRequestId &&
        aiDrawer
      ) {
        const wasPending = pendingAgentRequestId;
        pendingAgentRequestId = null;
        aiDrawer.handleBadFrame();
        logInternal(`agent.run 被服务端拒为 BAD_FRAME（requestId=${wasPending}）`);
        return;
      }
      // SESSION_GONE：重连后服务端说这个会话已经结束 —— 移除标签，不要永久转圈。
      if (frame.code === "SESSION_GONE") {
        resumePendingIds.delete(frame.id);
        if (frame.id && store.getSession(frame.id)) {
          store.removeSession(frame.id);
          terminalView.dispose(frame.id);
          // 本机 PTY 已删：没有会话就停在这里，由空态提示用户去连主机。
          showBanner("这个标签的会话已经结束，已移除该标签。");
          setTimeout(hideBanner, 6000);
          if (store.getSnapshot().sessions.length > 0) attachActive();
          return;
        }
        showBanner("服务端没有这个会话了。");
        setTimeout(hideBanner, 6000);
        return;
      }
      if (frame.id && store.getSession(frame.id)) {
        store.patchSession(frame.id, { status: "error" });
        terminalView.writeln(frame.id, `\r\n[错误] ${frame.userText || frame.code}\r\n`);
        if (hostsPanel) hostsPanel.sync();
      } else {
        showBanner(`${frame.userText || "终端发生错误。"}（${frame.code}）`);
        setTimeout(hideBanner, 6000);
        statusBar.setHealth(health);
      }
      if (pendingRemoteHost && (frame.code === "UNKNOWN_HOST_KEY" || frame.code === "HOST_KEY_MISMATCH")) {
        pendingRemoteHost = null;
      }
      return;
    }
    case "ai.reply": {
      // 旧的单命令路径（保留）：降级渲染进抽屉，确认卡也在抽屉里。
      if (aiDrawer) aiDrawer.onLegacyReply(frame);
      arriveAiResult();
      return;
    }
    case "ai.error": {
      if (aiDrawer) aiDrawer.onLegacyError(frame);
      arriveAiResult();
      return;
    }
    case "agent.state": {
      // 0.4.0 需求 6：重连后服务端回的接管快照（F2 卡 §3.1 agent.state）。
      // 它不是新一轮任务，只是「手上这个任务还在跑」的事实，所以走 store 的续接方法，
      // 不许当成 agent.start（那会凭空开一轮）。
      if (aiDrawer) aiDrawer.notifyAgentFrame();
      // 0.5.0 F3：这帧现在可能带 sessionId（带 round 的那一版），用它对 attach 的 key。
      const aiSessionId =
        frame && typeof frame.sessionId === "string" && frame.sessionId
          ? frame.sessionId
          : frame && typeof frame.aiSessionId === "string"
            ? frame.aiSessionId
            : "";
      if (aiSessionId) {
        // 服务端确认「这个任务还活着」→ 三处登记一起清（重发会把同一个任务接两次）。
        settleAgentAttach(aiSessionId);
        rememberAiSession(aiSessionId);
      }
      if (typeof frame.requestId === "string" && frame.requestId) clearPendingAgentRequest(frame);
      agentStore.onState(frame);
      refreshAgentBubbles();
      return;
    }
    case "agent.start": {
      if (aiDrawer) aiDrawer.notifyAgentFrame();
      clearPendingAgentRequest(frame);
      agentStore.onStart(frame);
      // 0.5.0 F3：会话真正落盘了（拿到真实 id）→ 记住它，刷新后靠它补发 attach。
      if (frame && typeof frame.sessionId === "string" && frame.sessionId) rememberAiSession(frame.sessionId);
      // 新一轮拿到真实 service 会话 id 后，刷新会话列表（标题/条数）。
      void refreshAiSessions();
      return;
    }
    case "agent.step": {
      if (aiDrawer) aiDrawer.notifyAgentFrame();
      clearPendingAgentRequest(frame);
      agentStore.onStep(frame);
      return;
    }
    case "agent.review": {
      // TASK-FIX17-J R5：审阅中（start）/ 审阅完（done）。只改 store 里的一个状态，
      // 没有任何业务分支 —— 抽屉靠它画「正在审阅这条命令…（最多 60 秒）」。
      if (aiDrawer) aiDrawer.notifyAgentFrame();
      agentStore.onReview(frame);
      return;
    }
    case "agent.text": {
      // AC13：流式文本增量（工具与审批仍然走 agent.step / agent.approval）。
      if (aiDrawer) aiDrawer.notifyAgentFrame();
      clearPendingAgentRequest(frame);
      agentStore.onText(frame);
      return;
    }
    case "agent.reasoning": {
      if (aiDrawer) aiDrawer.notifyAgentFrame();
      clearPendingAgentRequest(frame);
      agentStore.onReasoning(frame);
      return;
    }
    case "agent.approval": {
      if (aiDrawer) aiDrawer.notifyAgentFrame();
      clearPendingAgentRequest(frame);
      agentStore.onApproval(frame);
      return;
    }
    case "agent.done": {
      if (aiDrawer) aiDrawer.notifyAgentFrame();
      clearPendingAgentRequest(frame);
      // 0.5.0 F3：done 帧也可能带 sessionId（0.5.0 起四帧都带 round，sessionId 随之带上）。
      // 落盘过了，记下来供下次刷新补发 attach。
      if (frame && typeof frame.sessionId === "string" && frame.sessionId) rememberAiSession(frame.sessionId);
      agentStore.onDone(frame);
      void refreshAiSessions();
      return;
    }
    case "agent.error": {
      // 0.4.0 需求 6：agent.attach 撞上「任务已经跑完了」是正常情况（重连与收尾的赛跑），
      // 服务端用 requestId:"" 标记它不是任何一个 agent.run 的失败 —— 静默丢弃。
      if (frame && frame.code === "TASK_NOT_FOUND" && !frame.requestId) {
        // 0.5.0 F3：但服务端的 TASK_NOT_FOUND 帧**不带 aiSessionId**（ws.mjs 只带
        // requestId:""、taskId:""），所以只能按 FIFO 认领一条刚发出去的 attach：
        // 有就把它当「服务端没有在跑的任务」收尾成 done，然后静默 return；
        // 没发过 attach（集合空）就维持旧行为。
        const [claimed] = pendingAttachIds;
        if (claimed) {
          settleAgentAttach(claimed);
          agentStore.applyAttachResult(claimed, "gone");
          refreshAgentBubbles();
        }
        return;
      }
      if (aiDrawer) aiDrawer.notifyAgentFrame();
      clearPendingAgentRequest(frame);
      const result = agentStore.onError(frame);
      // 被作用域挡下的错误（例如另一个 requestId 的 BUSY）：不动当前状态，只给一句轻提示。
      if (result && result.applied === false) {
        if (frame && frame.code === "BUSY" && statusBar) {
          statusBar.setNotice(
            frame.userText || "上一个任务还在跑，等它结束或点停止。",
            "warn",
          );
        }
        logInternal(
          `丢弃不属于当前任务的 agent.error（code=${frame && frame.code} requestId=${frame && frame.requestId}）`,
        );
      }
      return;
    }
    default:
      return;
  }
}

function attachActive() {
  const snapshot = store.getSnapshot();
  if (!snapshot.activeId) return;
  lastAttachedId = snapshot.activeId;
  // TASK-FIX17-A R4：attach 之前先把配色与 CSS 变量对齐。
  // 首帧渲染与令牌注入都在 attach 之前，不在这里同步就会「页面浅色、终端一片黑」。
  if (terminalView) terminalView.refreshTheme();
  // 只做 attach：fit 由 terminal-view 在下一帧按容器真实尺寸算，
  // 这里绝不能在 fit 之前用终端初始 80×24 去 sendResize（那会多一次 SIGWINCH 重画提示符）。
  terminalView.attach(snapshot.activeId);
}

function handleWsStatus(status) {
  if (status.state === "open") {
    store.setConnection("open");
    if (health) statusBar.setHealth(health);

    const snapshot = store.getSnapshot();
    // 0.5.0 D2：刷新过（store 为空）时，上一页的终端 id 只能从 localStorage 读回来。
    const recalled = recallTerminals();
    // 只有真刷新（store 空）才需要靠记录恢复焦点；重连走 store 自己的 activeId。
    lastActiveTerminalId = snapshot.sessions.length === 0 ? recalled.activeId : null;
    // 0.3.0：打开页面**不再自动建标签**（终端只能连远程主机）。store 为空就维持
    // 空态，由用户去「主机」里连一台。
    //
    // 重连：store 里还留着 id，说明是短暂断线（而不是刷新）。逐个认领，
    // 让服务端取消孤儿回收定时器。
    // 0.5.0 D2：这里与下面的补发都是同一件事，统一走 sendPtyAttach。
    for (const session of snapshot.sessions) {
      if (session.status === "exited" || session.status === "error") continue;
      sendPtyAttach(session.id);
    }
    // 0.5.0 D2：刷新前还开着的终端，逐个补发 attach。服务端找不到会回
    // pty.error{SESSION_GONE}，case 分支会提示一句并收尾，不会卡住。
    // （依然走 sendPtyAttach：与上面同一套去重与失败回滚。）
    for (const id of recalled.ids) {
      if (store.getSession(id)) continue; // 上面已经发过了
      sendPtyAttach(id);
    }
    // 到这里记录已经读出来并派发完了，之后才允许回写（见 rememberTerminals 的注释）。
    terminalsRecallDone = true;

    // 0.4.0 需求 6：AI 任务与 socket 解耦（服务端 F2），重连后要把输出流接管回来。
    // 0.5.0 F3：候选集从一个变成两个 —— 当前会话的已落盘 id，加上「上次落盘的会话 id」
    // （整页刷新后 store 是空的，前者必为 null，只靠它永远接不回来）。
    // 草稿（draft:）服务端不认识，由 sendAgentAttach 里过滤。
    for (const candidate of [agentStore.currentServerSessionId(), recallAiSession()]) {
      if (candidate) sendAgentAttach(candidate);
    }
    return;
  }
  if (status.state === "connecting") {
    store.setConnection("connecting");
    return;
  }
  // TASK-FIX-RECONNECT O2：口令已作废（自动刷新过一次仍连不上）→ 状态栏提示手动刷新。
  if (status.staleToken === true) store.setStaleToken(true);
  // 断线：清掉 pending 标记，下次 open 时重新 attach。
  resumePendingIds.clear();
  resumePendingAgentAttach.clear();
  pendingAttachIds.clear();
  for (const timeoutId of aiAttachWait.values()) clearTimeout(timeoutId);
  aiAttachWait.clear();
  store.setConnection("closed");
}

function setupKeyboard() {
  window.addEventListener("keydown", (event) => {
    if (!event.ctrlKey || !event.shiftKey) return;
    if (event.key === "T" || event.key === "t") {
      // 不再自动建本地标签：让用户先去「主机」里选一台。
      event.preventDefault();
      if (hostsPanel) hostsPanel.open();
      return;
    }
    if (event.key === "W" || event.key === "w") {
      event.preventDefault();
      const snapshot = store.getSnapshot();
      if (snapshot.activeId) {
        store.removeSession(snapshot.activeId);
        wsClient.send({ type: "pty.close", id: snapshot.activeId });
        terminalView.dispose(snapshot.activeId);
        attachActive();
      }
      return;
    }
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      const snapshot = store.getSnapshot();
      if (snapshot.sessions.length < 2) return;
      event.preventDefault();
      const index = snapshot.sessions.findIndex((s) => s.id === snapshot.activeId);
      const delta = event.key === "ArrowRight" ? 1 : -1;
      const next = (index + delta + snapshot.sessions.length) % snapshot.sessions.length;
      store.setActive(snapshot.sessions[next].id);
      attachActive();
    }
  });

  window.addEventListener("beforeunload", (event) => {
    const snapshot = store.getSnapshot();
    if (snapshot.sessions.some((s) => s.status === "running")) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
}

/* ------------------------------------------------------------------ *
 * AI 抽屉（TASK-V4-E）：默认收起，主区右缘把手点一次开、再点收起。
 * 抽屉是覆盖层，开合只动 #root[data-ai-open]；绝不触发终端 fit / pty.resize。
 * ------------------------------------------------------------------ */

let pendingAgentRequestId = null;
// V4-H：上一次已切过 AI 会话的终端 id（避免 store 每帧变更都重算会话）。
let lastFocusedTerminalId = null;
/* ------------------------------------------------------------------ *
 * V4-H：AI 会话列表 / 终端归属 / 会话切换
 * ------------------------------------------------------------------ */

/** 从本地会话 store 算该标签的归属（会话列表分组 + 徒标靠它）。 */
function terminalMetaOf(session) {
  if (!session) return null;
  const remote = session.kind === "remote";
  return {
    id: session.id,
    kind: remote ? "remote" : "local",
    shell: session.shell || "shell",
    hostId: remote ? session.hostId || null : null,
    hostName: remote ? session.hostName || null : null,
    hostAddr: remote ? session.hostAddr || null : null,
    cwd: session.cwd || "",
    label: shortLabelOf(session),
  };
}

/** 标签短名：bash: 41807 / PS7: 1234 / 主机名（与 tab-bar 同口径，直接复用 titleFor 的 shell 段）。 */
function shortLabelOf(session) {
  if (!session) return "本机";
  if (session.kind === "remote") return session.hostName || "远程主机";
  const shell = shellShortName(session.shell);
  const cwd = String(session.cwd || "");
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  const tail = parts.length > 0 ? parts[parts.length - 1] : "";
  return tail ? `${shell}: ${tail}` : shell;
}

/** 当前活动终端（抽屉上下文条 / 会话归属读它）。 */
function activeTerminalMeta() {
  const active = store.getActive();
  if (!active) return null;
  const meta = terminalMetaOf(active);
  if (meta) meta.serviceSessionId = meta.id;
  return meta;
}

let sessionListToken = 0;

/** GET /api/ai/sessions → agentStore.setSessionsList（服务端是唯一事实来源）。 */
async function refreshAiSessions() {
  const token = ++sessionListToken;
  const current = agentStore.getCurrentSessionId();
  const result = await api.aiSessions(current);
  if (token !== sessionListToken) return null;
  if (!result.ok) return null;
  const payload = result.data || {};
  agentStore.setSessionsList(Array.isArray(payload.sessions) ? payload.sessions : []);
  return payload.sessions || [];
}

/**
 * 一条 AI 会话属于哪个终端（0.4.0 需求 8：会话不能跨终端）。
 *
 * 返回值三种：
 *   - 终端还活着 → 返回终端 store 里的那个 session 对象；
 *   - 会话记录的 terminalId 指向一个已经关掉的标签 → 返回 null；
 *   - 会话没有 terminalId（老数据 / 服务端兜底建的）→ 返回 null。
 *
 * 为什么要回终端对象而不是 id：调用方要拿它跟 `store.getSnapshot().activeId` 比，
 * 顺手还要用 `owner.id`，直接回对象能少一次查表（也避免查完就变）。
 *
 * @param {string} sessionId AI 会话 id
 * @returns {object|null}
 */
function terminalOfAiSession(sessionId) {
  if (!sessionId) return null;
  const item = agentStore.getSnapshot().sessions.find((entry) => entry.id === sessionId);
  const terminalId = item && typeof item.terminalId === "string" ? item.terminalId : "";
  if (!terminalId) return null;
  return store.getSession(terminalId);
}

/** 会话记录里有没有 terminalId（用来区分「终端已关」和「压根没绑定」）。 */
function aiSessionTerminalId(sessionId) {
  if (!sessionId) return "";
  const item = agentStore.getSnapshot().sessions.find((entry) => entry.id === sessionId);
  return item && typeof item.terminalId === "string" ? item.terminalId : "";
}

/** 切终端标签 → 抽屉切到该终端绑定的会话（卡片 §5.5）。 */
function focusTerminalSession() {
  const meta = activeTerminalMeta();
  if (!meta) return;
  // 切换终端标签 → 该终端最新会话；没有已落会话时 focusTerminal 会给草稿，
  // 用户下一条消息才会真正建会话（0.4.0 需求 8 的「没有会话就创建新会话」）。
  agentStore.focusTerminal(meta.id, meta);
  // 已落的会话要把时间线拉回来（刷新后 / 切回标签）。
  const bound = agentStore.getSnapshot().sessions.find((item) => item.terminalId === meta.id);
  if (bound) {
    // 0.5.0 F3：这条已落盘 → 记住它，整页刷新后 open 时靠它补发 agent.attach。
    rememberAiSession(bound.id);
    void restoreSessionIfNeeded(bound.id);
  }
}

const restoredSessionIds = new Set();

/**
 * 0.5.0 F3：记住最近一次已落盘的 AI 会话 id。
 *
 * 整页刷新后 agentStore 是空的（一个会话都没有），`currentServerSessionId()` 必为 null，
 * 靠 store 根本发不出 agent.attach。刷新的那一刻用户很可能正有一个任务在跑，
 * 所以要把这个 id 放到 localStorage 里，下次 open 时补发 attach。
 */
function rememberAiSession(sessionId) {
  if (typeof sessionId !== "string" || sessionId.length === 0) return;
  try {
    window.localStorage.setItem(AI_LAST_SESSION_KEY, sessionId);
  } catch {
    // 沙箱里可能被拒（无痕 / 存储被禁用）：记不住就算了，不许因此报错。
  }
}

/** 读回 rememberAiSession 记下的 id（没有就是 null）。 */
function recallAiSession() {
  try {
    const value = window.localStorage.getItem(AI_LAST_SESSION_KEY);
    return typeof value === "string" && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/**
 * 把当前还开着的终端 id 写进 localStorage（0.5.0 D2）。
 *
 * 只在 terminalsRecallDone 为真之后才写：刷新瞬间 store 是空的，
 * 那时写盘会先把自己刚读到的记录抹掉。
 */
function rememberTerminals() {
  if (!terminalsRecallDone) return;
  try {
    const snapshot = store.getSnapshot();
    const ids = snapshot.sessions
      .filter((session) => session.status !== "exited" && session.status !== "error")
      .map((session) => session.id);
    window.localStorage.setItem(
      TERM_LAST_KEY,
      JSON.stringify({ ids, activeId: snapshot.activeId || null }),
    );
  } catch {
    // localStorage 用不了（沙箱）就退化成「刷新后标签不恢复」，不影响其它功能。
  }
}

/** 读回上次的终端 id 列表与选中的那个（0.5.0 D2）。坏数据一律当空。 */
function recallTerminals() {
  try {
    const raw = window.localStorage.getItem(TERM_LAST_KEY);
    if (!raw) return { ids: [], activeId: null };
    const parsed = JSON.parse(raw);
    const ids =
      parsed && Array.isArray(parsed.ids)
        ? parsed.ids.filter((id) => typeof id === "string" && id.length > 0)
        : [];
    const activeId = parsed && typeof parsed.activeId === "string" ? parsed.activeId : null;
    return { ids, activeId };
  } catch {
    return { ids: [], activeId: null };
  }
}

/** pty.attach 的唯一发送点：同一 id 不重复发，发送失败回滚登记（0.5.0 D2）。 */
function sendPtyAttach(id) {
  // 幂等：open 分支的两轮遍历可能碰到同一个 id，发之前先查登记。
  if (!id || resumePendingIds.has(id)) return false;
  resumePendingIds.add(id);
  const sent = wsClient.send({ type: "pty.attach", id });
  if (!sent) resumePendingIds.delete(id);
  return sent;
}

/**
 * `agent.attach` 的**唯一**发送点（0.5.0 F3）：open 分支与 restoreSessionIfNeeded 共用，
 * 三处登记（resumePendingAgentAttach / pendingAttachIds / aiAttachWait）必须一起做，
 * 否则「已发过」与「等回应」会各说各话。
 *
 * 返回 true = 真发出去了；false = 没发（草稿 / 已发过 / ws 没连上）。
 */
function sendAgentAttach(aiSessionId) {
  const id = typeof aiSessionId === "string" ? aiSessionId : "";
  // 草稿（draft:）在服务端不存在；已发过的不重发。
  if (!id || id.startsWith("draft:")) return false;
  if (resumePendingAgentAttach.has(id)) return false;
  resumePendingAgentAttach.add(id);
  pendingAttachIds.add(id);
  const previous = aiAttachWait.get(id);
  if (previous) clearTimeout(previous);
  const sent = wsClient.send({ type: "agent.attach", aiSessionId: id });
  if (!sent) {
    resumePendingAgentAttach.delete(id);
    pendingAttachIds.delete(id);
    return false;
  }
  // 服务端 attach 是同步回帧的；超时还没回应 = 这条「磁盘 open」是残留，
  // 按 gone 收尾（否则界面永远停在「在跑」）。
  aiAttachWait.set(
    id,
    setTimeout(() => {
      aiAttachWait.delete(id);
      pendingAttachIds.delete(id);
      resumePendingAgentAttach.delete(id);
      agentStore.applyAttachResult(id, "gone");
      refreshAgentBubbles();
    }, AI_ATTACH_WAIT_MS),
  );
  return true;
}

/** 收到回应（agent.state / TASK_NOT_FOUND）：把三处登记都清干净。 */
function settleAgentAttach(aiSessionId) {
  const id = typeof aiSessionId === "string" ? aiSessionId : "";
  if (!id) return false;
  const timeoutId = aiAttachWait.get(id);
  if (timeoutId) clearTimeout(timeoutId);
  aiAttachWait.delete(id);
  pendingAttachIds.delete(id);
  resumePendingAgentAttach.delete(id);
  return true;
}

async function restoreSessionIfNeeded(sessionId) {
  if (!sessionId || restoredSessionIds.has(sessionId)) return;
  restoredSessionIds.add(sessionId);
  const result = await api.aiSession(sessionId);
  if (!result.ok || !result.data) {
    restoredSessionIds.delete(sessionId);
    return;
  }
  agentStore.restoreSession(sessionId, result.data);
  rememberAiSession(sessionId);
  // 0.5.0 F3：磁盘 status 是 open → restoreSession 先按「在跑」显示并置 awaitingAttach，
  // 这里补发 attach 让服务端定论（agent.state 接管 / TASK_NOT_FOUND 收尾）。
  const snap = agentStore.getSnapshot();
  const bound = snap.sessions.find((item) => item.id === sessionId);
  if (bound && bound.awaitingAttach === true) sendAgentAttach(sessionId);
}

/** 只清掉「这一帧对应的」待确认 requestId，别把刚发出去的那次请求抹了。 */
function clearPendingAgentRequest(frame) {
  if (!pendingAgentRequestId) return;
  const requestId = frame && typeof frame.requestId === "string" ? frame.requestId : null;
  if (!requestId || requestId === pendingAgentRequestId) pendingAgentRequestId = null;
}

function logInternal(text) {
  try {
    console.info(`[magpie-terminal] ${text}`);
  } catch {
    // 忽略。
  }
}

/**
 * 气泡列的**唯一**刷新点（0.4.0）。
 *
 * 调用时机：每个 `agent.*` 帧处理末尾（handleFrame）、onApprove 之后、
 * 抽屉开合（openDrawer / closeDrawer）、beginRun 之后、以及 agentStore 的订阅里。
 *
 * 为什么是 app.js 主动推：`agentStore` 的 `notify` 走 queueMicrotask，而帧处理与
 * beginRun 都是同步链路 —— 探针（与用户）推完帧的同一拍就要看到卡片。
 * 组件的 render() 是幂等的，多推一次不会闪、不会重建节点。
 *
 * @returns {{visible: boolean, count: number}|null}
 */
function refreshAgentBubbles() {
  if (!agentBubbles) return null;
  return agentBubbles.render(agentStore.getSnapshot());
}

function openDrawer({ focus = false } = {}) {
  store.setAiOpen(true);
  store.setAiUnread(false);
  applyAiOpen(true);
  if (focus && aiDrawer) aiDrawer.focusInput();
  // 抽屉打开 → 气泡列让位（抽屉里本来就有时间线与卡片，两层同时出现等于问两次）。
  refreshAgentBubbles();
}

function closeDrawer() {
  store.setAiOpen(false);
  applyAiOpen(false);
  // 抽屉关回去但仍有待确认 → 气泡列重新出现（隐藏不清状态）。
  refreshAgentBubbles();
}

function toggleAi() {
  if (store.getSnapshot().aiOpen === true) closeDrawer();
  else openDrawer({ focus: true });
}

/**
 * `agent.run` 的唯一发送实现（TASK-FIX17-L2 R6）。
 *
 * 抽屉与悬浮球都走这里，所以两处的门禁、上下文组装、model 透传、
 * pendingAgentRequestId 维护完全一致。第三个参数决定发送成功后要不要
 * 把 AI 抽屉打开：抽屉默认 true（**原行为一字不改**），悬浮球传 false
 * （用户原话：球里发送不许自动打开 AI 栏）。
 *
 * @param {{question: string, model?: string|null}} payload
 * @param {{openDrawer?: boolean}} [options]
 * @returns {"sent"|"blocked-pending"|"no-active"|"send-failed"}
 */
function askAgent(payload, { openDrawer: shouldOpenDrawer = true } = {}) {
  const { question, model } = payload || {};
  // 门禁（修复 B/D6）：有待确认时不许开新任务，一个状态都不动。
  const before = agentStore.getSnapshot();
  if (before.pendingApprovals.length > 0) {
    statusBar.setNotice(constants.BLOCKED_PENDING_TEXT, "warn");
    return "blocked-pending";
  }
  const active = store.getActive();
  if (!active) {
    statusBar.setNotice("还没有可用的主机终端：先在「主机」里连一台主机。", "warn");
    return "no-active";
  }
  const requestId = `agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const meta = terminalMetaOf(active);
  const context = {
    cwd: active.cwd || "",
    shell: active.shell || null,
    recentOutput: terminalView.recentOutput(active.id, constants.RECENT_OUTPUT_LINES) || "",
    sessionId: active.id,
    terminalKind: meta.kind,
    ...(meta.hostId ? { hostId: meta.hostId, hostName: meta.hostName, hostAddr: meta.hostAddr } : {}),
  };
  const frame = { type: "agent.run", requestId, question, context };
  // 0.4.0 需求 8：只许续**这个终端自己的**会话。
  // 抽屉/悬浮球都可能停在别的终端的会话上（用户刚点了下拉还没切标签这种），
  // 把别人的 sessionId 发出去＝串台，所以这里以 active.id 为准就地纠正。
  const currentTerminalId = agentStore.getSnapshot().currentTerminalId || "";
  if (agentStore.currentServerSessionId() && currentTerminalId !== active.id) {
    logInternal(`会话与终端不匹配（会话属于 ${currentTerminalId || "未绑定"}，当前 ${active.id}），改按当前终端续会话`);
    agentStore.focusTerminal(active.id, meta);
  }
  // TASK-V4-H §5.2：续哪个 AI 会话（草稿不带：让服务端按终端兜底或新建）。
  const aiSessionId = agentStore.currentServerSessionId();
  if (aiSessionId) frame.sessionId = aiSessionId;
  if (model) frame.model = model;
  const sent = wsClient.send(frame);
  if (!sent) {
    statusBar.setNotice("AI 请求没发出去：连接还没就绪。点状态栏「重连」后重试。", "error");
    return "send-failed";
  }
  pendingAgentRequestId = requestId;
  // 0.4.0 需求 6：send 在断线时会把这个帧排进 outbox 并返回 true（见 ws-client 的
  // QUEUEABLE_FRAME_TYPES），所以下面 beginRun 可能先于服务端收到请求，本地短暂
  // 显示 running 是预期行为；如果一直连不上，状态栏的重连提示会盖住它。
  // 有活动任务时 beginRun 只记下这次请求、不清当前状态（等 agent.start 再切）。
  const begun = agentStore.beginRun({ requestId, question });
  if (begun && begun.adopted === false) {
    logInternal(`上一个任务还在跑，本次 agent.run 等 agent.start 再接管（requestId=${requestId}）`);
  }
  // beginRun 之后气泡列要跟着走（新一轮接管 / 清旧待确认都由它反映）。
  refreshAgentBubbles();
  if (shouldOpenDrawer) openDrawer();
  return "sent";
}

/**
 * 审批的**唯一**实现（TASK-FIX17-L3 R5：浮层与抽屉必须走同一份）。
 *
 * 主体从原 `ai-drawer` 的 onApprove 选项**逐字**搬到这里，一个分支都没改：
 * 发 `agent.approve` 帧 → 失败就提示并不改本地状态 → 成功就立刻 removeApproval。
 *
 * @param {{approvalId: string, approved: boolean, scope?: "once"|"rest"}} payload
 * @returns {boolean} 帧是否发出
 */
function approveAgent({ approvalId, approved, scope }) {
  const snapshot = agentStore.getSnapshot();
  const requestId = snapshot.requestId;
  if (!requestId) return false;
  const frame = {
    type: "agent.approve",
    requestId,
    approvalId,
    approved: Boolean(approved),
    scope: scope === "rest" ? "rest" : "once",
  };
  const sent = wsClient.send(frame);
  if (!sent) {
    statusBar.setNotice("审批没发出去：连接断了。点状态栏「重连」后重试。", "error");
    return false;
  }
  // 立刻收尾本地状态（修复 D4）：不等内核补 agent.step{running}。
  agentStore.removeApproval(approvalId, Boolean(approved));
  return true;
}

/** 忙碌态的唯一判定（抽屉的 updateActionButton 用的是同一对值）。 */
function agentBusy(snapshot) {
  if (!snapshot) return false;
  return snapshot.status === "running" || snapshot.status === "awaiting";
}

/** 停止当前任务的唯一实现（抽屉与悬浮球共用，行为与原先的 onStop 逐字一致）。 */
function stopAgent() {
  const snapshot = agentStore.getSnapshot();
  if (!snapshot.requestId) return;
  wsClient.send({ type: "agent.stop", requestId: snapshot.requestId });
  agentStore.markStopped();
  // markStopped 会清掉待确认（包括气泡列里正在显示的那一条）→ 气泡要跟着消失。
  refreshAgentBubbles();
}

/** #root[data-ai-open] / 把手 aria-expanded 的唯一同步点。
 *  覆盖式抽屉不改终端宽度，所以这里绝不调用 terminalView.resizeAll()/fit：
 *  那会触发 pty.resize → SIGWINCH → bash 多画一行提示符。
 *
 *  TASK-V4-S §6.9（P0-焦点-b）：收起态必须真的不可交互。
 *  只靠 `transform: translateX(100%)` 把抽屉挪出视野不够 —— 里面的输入框仍然
 *  能 Tab 到、能程序聚焦、能打字、回车能把请求发出去（VERIFY-V4-G §7 用 CDP
 *  打 20 个字符全都进了看不见的输入框，用户完全看不到自己打了什么）。 */
function applyAiOpen(open) {
  root.setAttribute("data-ai-open", open ? "true" : "false");
  if (aiDrawerHost) {
    // 三重关死：inert 挡聚焦与点击，aria-hidden 挡读屏，CSS visibility 兜底旧 WebView2
    //（旧内核不认 inert 时至少还看不见、点不到）。
    if (open) {
      aiDrawerHost.removeAttribute("inert");
      aiDrawerHost.removeAttribute("aria-hidden");
    } else {
      aiDrawerHost.setAttribute("inert", "");
      aiDrawerHost.setAttribute("aria-hidden", "true");
      // 焦点如果还在抽屉里，挪到把手上 —— 否则 inert 会让焦点掉到 <body>，
      // 下一次 Tab 从头开始，用户会以为自己按丢了。
      const active = document.activeElement;
      if (active && aiDrawerHost.contains(active)) {
        try {
          if (aiHandle) aiHandle.focus();
        } catch {
          // 忽略。
        }
      }
    }
  }
  if (aiHandle) {
    aiHandle.setAttribute("aria-expanded", open ? "true" : "false");
    aiHandle.setAttribute("title", open ? "收起 AI 助手" : "打开 AI 助手");
  }
}

/**
 * AI 结果到达时该做什么：
 * - 抽屉已经展开 → 用户看得到，清掉未读；
 * - 抽屉收起 → 不抢终端焦点，只记下未读（V4-E 已无 rail 小圆点，
 *   待确认另有把手角标 + toast，见 syncAgentBadge()）。
 */
function arriveAiResult() {
  if (store.getSnapshot().aiOpen === true) {
    store.setAiUnread(false);
    return;
  }
  store.setAiUnread(true);
}

/** agent-store 的待确认条数 → 把手角标（data-badge 与文字同步）。 */
function syncAgentBadge(snapshot) {
  const count = snapshot.pendingApprovals ? snapshot.pendingApprovals.length : 0;
  if (aiHandle) {
    aiHandle.setAttribute("data-badge", String(count));
    aiHandle.setAttribute(
      "title",
      count > 0 ? `打开 AI 助手（${count} 条待确认）` : "打开 AI 助手",
    );
  }
  if (aiHandleBadge) {
    aiHandleBadge.textContent = String(count);
    aiHandleBadge.hidden = count === 0;
  }
  // rail 上的小圆点也要跟着待确认走（rail.subscribe 用的是同一个 store）。
  store.setPendingCount(count);
}

/**
 * 浏览器自己看到的系统深浅色（magpie 的 `theme: "system"` 靠它判断）。
 * 拿不到（老 WebView2 没有 matchMedia）就返回 null，让服务端用已知信息推。
 * @returns {"dark"|"light"|null}
 */
function systemPreference() {
  try {
    if (typeof window.matchMedia !== "function") return null;
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  } catch {
    return null;
  }
}

/** 主题轮询的返回句柄：只给测试 / 页面卸载时用。 */
let themeSync = null;

/**
 * 连续几次「鉴权失败」就停止主题轮询（TASK-FIX17-E2 R1）。
 *
 * 为什么是 2 而不是 1：一次 403 可能是服务正在重启的瞬间（旧连接上的
 * 单个请求），连第二发都 403 才能断言「口令真的作废了」。
 */
const THEME_AUTH_LOST_AFTER = 2;

/**
 * 这个响应算不算「口令失效」。
 *
 * `api.theme()` 对 403 走 `writeForbidden` 的 `{code:"FORBIDDEN"}`（服务端故意
 * 不区分原因），而其它路由的错误码透传成 `HTTP_403`；两种都算。
 * `NETWORK` 不算：宿主还没起来 / 网络抖动与口令无关，不能因为它停掉主题跟随。
 *
 * @param {{ok?:boolean, code?:string}|null|undefined} response
 */
function isThemeAuthFailure(response) {
  return Boolean(
    response && response.ok === false && (response.code === "FORBIDDEN" || response.code === "HTTP_403"),
  );
}

/**
 * 启动主题同步（AC3 的「不刷新就变色」就是由它保证的）。
 *
 * 四个触发点：
 *   ① 启动时立刻一发（首帧注入可能没覆盖到，比如在普通浏览器里打开）
 *   ② 每 `THEME_POLL_MS` 一发（magpie 改设置 → 下一拍就生效）
 *   ③ `visibilitychange` 回到可见时立刻一发（后台标签页的定时器会被节流）
 *   ④ `focus` 时也立刻一发（与③互补：有些 WebView 不发 visibilitychange）
 *
 * 所有定时器都可注入，所以单测不用真等 1 秒（见 test/app/theme-sync.test.mjs）。
 *
 * TASK-FIX17-E2 R1：**连续 2 次鉴权失败就 stop() 并上报 onAuthLost**。
 * 服务重启（插件更新 / 开发热重载）后，已打开的旧页面拿的是旧口令，每秒一次的
 * 轮询只会每秒往服务端刷一条 `AUTH_TOKEN_MISMATCH`；实测 628KB 日志里 5136 条。
 * 旧页面本来就必须刷新才能恢复，所以这里停掉而不是降频。任何一次成功都清零计数，
 * 避免一次网络抖动就把主题跟随永久关掉。
 *
 * @param {object} [deps]
 * @param {() => Promise<object>} [deps.fetchTheme] 取主题的函数（默认走 api.theme）
 * @param {(payload:object) => object} [deps.apply] 应用主题的函数
 * @param {() => void} [deps.onAuthLost] 口令被确认失效时通知调用方（只调一次）
 * @param {(fn:() => void, ms:number) => any} [deps.setTimer]
 * @param {(handle:any) => void} [deps.clearTimer]
 * @param {number} [deps.intervalMs]
 * @param {EventTarget} [deps.events] 监听 visibilitychange / focus 的目标
 * @returns {{stop:()=>void, tick:()=>Promise<object|null>}}
 */
export function createThemeSync(deps = {}) {
  const fetchTheme = typeof deps.fetchTheme === "function" ? deps.fetchTheme : () => api.theme(systemPreference());
  const apply =
    typeof deps.apply === "function"
      ? deps.apply
      : (payload) =>
          applyThemePayload(payload, {
            onChanged: () => {
              // **所有**终端实例都要重上色（AC5）：refreshTheme() 内部遍历 views。
              if (terminalView) terminalView.refreshTheme();
            },
          });
  const setTimer = typeof deps.setTimer === "function" ? deps.setTimer : (fn, ms) => setTimeout(fn, ms);
  const clearTimer = typeof deps.clearTimer === "function" ? deps.clearTimer : (h) => clearTimeout(h);
  const intervalMs = Number.isFinite(deps.intervalMs) ? deps.intervalMs : THEME_POLL_MS;
  const events = deps.events === undefined ? (typeof window !== "undefined" ? window : null) : deps.events;
  const onAuthLost = typeof deps.onAuthLost === "function" ? deps.onAuthLost : null;

  let stopped = false;
  let timer = null;
  let inFlight = false;
  // 连续鉴权失败计数（成功一次就清零，见 tick）。
  let authFailures = 0;
  let authLostReported = false;

  async function tick() {
    if (stopped || inFlight) return null;
    inFlight = true;
    let result = null;
    try {
      const response = await fetchTheme();
      // api.theme() 把非 2xx 统一成 {ok:false}；拿不到就保留当前配色（不白屏）。
      if (response && response.ok && response.data) {
        // 成功一律清零：一次网络抖动不能让主题跟随永久停掉。
        authFailures = 0;
        result = apply(response.data);
      } else if (isThemeAuthFailure(response)) {
        authFailures += 1;
        if (authFailures >= THEME_AUTH_LOST_AFTER) {
          // 口令确实作废：旧页面必须刷新才能恢复，再轮询只会给服务端刷日志。
          // stop() 清掉已排的那一拍；schedule() 的下一拍检查 stopped 后不再排。
          stop();
          if (onAuthLost && !authLostReported) {
            authLostReported = true;
            try {
              onAuthLost();
            } catch {
              // 回调抛错不能把轮询链炸掉（它可能做 DOM 操作）。
            }
          }
          return null;
        }
      }
      // 其它失败（NETWORK / BAD_JSON / 其它 4xx）不动计数：下一拍再试。
    } catch {
      // 网络抖动：下一拍再试。主题不是关键路径，绝不让它把页面弄崩。
    } finally {
      inFlight = false;
    }
    return result;
  }

  function schedule() {
    if (stopped) return;
    timer = setTimer(() => {
      timer = null;
      tick();
      schedule();
    }, intervalMs);
  }

  function onVisible() {
    if (stopped) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    tick();
  }

  // ③④ 事件驱动：后台标签页的 setInterval 会被节流到分钟级，
  // 靠这两个事件保证「切回 magpie 窗口时颜色已经是对的」。
  if (events && typeof events.addEventListener === "function") {
    events.addEventListener("visibilitychange", onVisible);
    events.addEventListener("focus", onVisible);
  }

  /**
   * 停止轮询（幂等）。确认口令失效时由 tick 自己调；页面卸载由调用方调。
   * 注意必须定义在这个作用域里：它要清的是本实例的 timer 与监听。
   */
  function stop() {
    stopped = true;
    if (timer !== null) clearTimer(timer);
    timer = null;
    if (events && typeof events.removeEventListener === "function") {
      events.removeEventListener("visibilitychange", onVisible);
      events.removeEventListener("focus", onVisible);
    }
  }

  const handle = {
    tick,
    stop,
  };
  tick();
  schedule();
  return handle;
}

function startThemeSync() {
  if (themeSync) return themeSync;
  themeSync = createThemeSync({
    // 口令确认作废：旧页面本来就要刷新才能恢复（ws 侧给出「请刷新」文案），
    // 这里只丢掉句柄 + console.info 一行，**不新增 UI、不自动 reload**。
    onAuthLost: () => {
      themeSync = null;
      // 与页面其余内部提示同一出口（logInternal → console.info 一行）：
      // 不新增 UI、不自动 reload —— 旧页面本来就得用户自己刷新（状态栏已有文案）。
      logInternal("theme sync stopped: token rejected, refresh the page to reconnect");
    },
  });
  if (typeof window !== "undefined") window.addEventListener("beforeunload", () => themeSync && themeSync.stop());
  return themeSync;
}

/* ------------------------------------------------------------------ *
 * 终端区空态（0.3.0 起；0.4.0 加了「空态主机列表」）
 *
 * 节点写在 app/index.html 里（`data-role="terminal-empty"`，位于 terminal-host 之后、
 * file-panel-host 之前）。这里负责两件事：
 *   1. 按「会话数是否为 0」切 hidden；
 *   2. 空态可见时列出已配置主机，点一台直接连（0.4.0，A 卡）。
 * 订阅 store：会话连上 / 关掉都自动跟着变，不需要各处手动调。
 * ------------------------------------------------------------------ */

/** 空态主机列表的防竞态 token：回来时不是最新一发就丢弃（与 refreshAiSessions 同款）。 */
let emptyHostsToken = 0;
/** 「读不到主机清单」的状态栏提示只发一次；下一次读取成功后再允许发。 */
let emptyHostsNoticeShown = false;

/** 这台主机是不是已经有跑着的会话（决定空态里那行是「连接」还是「已连接」）。 */
function runningSessionOfHost(snapshot, hostId) {
  if (!snapshot || !Array.isArray(snapshot.sessions)) return null;
  return (
    snapshot.sessions.find(
      (session) =>
        session.kind === "remote" && session.hostId === hostId && session.status === "running",
    ) || null
  );
}

/** 主机有没有可用凭据（与 hosts-panel 的 connectHost 同口径，只用于加提示，不做决策）。 */
function hostHasCredentials(host) {
  if (host.hasSecret) return true;
  return host.authType === "privateKey" && Boolean(host.privateKeyPath);
}

/** 空态里的主机清单容器（不存在就说明 index.html 结构变了，直接放弃）。 */
function emptyHostsMount() {
  return terminalEmptyHost ? terminalEmptyHost.querySelector('[data-role="terminal-empty-hosts"]') : null;
}

/**
 * 把主机清单画进空态。
 *
 * 为什么每台给一整条按钮：空态的用途就是「点一下就连」，一行一台是最短路径；
 * 已连接的那台不重复建会话，而是切到既有标签（再建一个就是两条一模一样的 ssh）。
 *
 * @param {object} snapshot 会话 store 快照（判「已连接」用）
 */
async function renderEmptyHosts(snapshot) {
  const mount = emptyHostsMount();
  if (!mount) return;
  const token = ++emptyHostsToken;
  const snap = snapshot || store.getSnapshot();
  const result = await api.hosts();
  // 竞态：另一发请求已经先回来了（或空态已消失），这一发的结果就地作废。
  if (token !== emptyHostsToken) return;
  mount.textContent = "";
  // role 跟着内容走：只有「真的是一列条目」时才是 list，
  // 占位那两行是一句说明（挂在 list 里对读屏是无效结构）。
  mount.removeAttribute("role");

  if (!result.ok) {
    const line = document.createElement("p");
    line.className = "terminal-empty-hosts-empty";
    line.textContent = `读不到主机清单（${result.code}）。`;
    mount.appendChild(line);
    // 一次失败只提示一次：空态会跟着主机面板的增删重画，同样的失败重复弹
    // 只会把状态栏刷成噪音。下一次读取成功就重置，保证「新的一次故障」还能说。
    if (statusBar && !emptyHostsNoticeShown) {
      emptyHostsNoticeShown = true;
      statusBar.setNotice(result.userText || `读不到主机清单（${result.code}）`, "warn");
    }
    return;
  }
  emptyHostsNoticeShown = false;

  const hosts = Array.isArray(result.data && result.data.hosts) ? result.data.hosts : [];
  if (hosts.length === 0) {
    const line = document.createElement("p");
    line.className = "terminal-empty-hosts-empty";
    line.textContent = "还没有配置主机。";
    mount.appendChild(line);
    return;
  }

  for (const host of hosts) {
    const running = runningSessionOfHost(snap, host.id);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "terminal-empty-host";
    button.setAttribute("data-role", "terminal-empty-host");
    button.setAttribute("data-host-id", host.id);
    button.setAttribute("data-connected", running ? "true" : "false");
    // 读屏只念这一句：主机名 + 动作，不念地址那行的拼接（user@host:port 对读屏
    // 是一串噪音）。已连接的那台仍念「连接」——它点下去的效果就是回到那个标签。
    button.setAttribute("aria-label", `连接 ${host.name}`);

    const dot = document.createElement("span");
    dot.className = "terminal-empty-host-dot";
    dot.setAttribute("aria-hidden", "true");
    button.appendChild(dot);

    const text = document.createElement("span");
    text.className = "terminal-empty-host-text";
    const name = document.createElement("span");
    name.className = "terminal-empty-host-name";
    name.textContent = host.name;
    const address = `${host.username}@${host.host}:${host.port}`;
    const addr = document.createElement("span");
    addr.className = "terminal-empty-host-addr";
    // 地址可能被 460px 的列宽截断：title 给全量，hover 能看到。
    addr.setAttribute("title", address);
    addr.textContent = address;
    if (!hostHasCredentials(host)) {
      // 缺凭据不是错误，只是「点下去会先弹表单」—— 提前说明，省一次意外。
      addr.setAttribute("data-nocred", "true");
      addr.textContent = `${address} · 未填凭据`;
      addr.setAttribute("title", `${address} · 未填凭据`);
    }
    text.append(name, addr);
    button.appendChild(text);

    const go = document.createElement("span");
    go.className = "terminal-empty-host-go";
    go.setAttribute("aria-hidden", "true");
    go.textContent = running ? "已连接" : "连接";
    button.appendChild(go);
    // 「已连接」用 aria-current 交给读屏（accessibility 语义就在这个词上），
    // 视觉上那两个字只是给人看的重复。
    if (running) button.setAttribute("aria-current", "true");

    button.addEventListener("click", () => {
      // 点击时重新判一次「已连接」：这份清单是拉数据那一刻画的，中间那台会话
      // 可能刚断（切到一个已经没了的标签比多连一次更糟）。
      const live = runningSessionOfHost(store.getSnapshot(), host.id);
      if (live) {
        // 已经有会话：切到那个标签就好，不要再连一次（否则是两条一模一样的 ssh）。
        store.setActive(live.id);
        return;
      }
      // 缺凭据 / 指纹未记录都由 connectHost 自己弹表单 / 核对卡，这里不复制逻辑。
      if (hostsPanel) void hostsPanel.connect(host);
    });
    mount.appendChild(button);
  }
  // 每一台都画完之后再把 list 语义写上（中途失败不会留下半个 list）。
  mount.setAttribute("role", "list");
}

function renderTerminalEmpty() {
  if (!terminalEmptyHost) return;
  const sync = (snapshot) => {
    const empty = !snapshot || !Array.isArray(snapshot.sessions) || snapshot.sessions.length === 0;
    const wasEmpty = terminalEmptyHost.getAttribute("data-empty") === "true";
    terminalEmptyHost.hidden = !empty;
    terminalEmptyHost.setAttribute("data-empty", empty ? "true" : "false");
    // 只在「非空 → 空」时拉一次：空态一直挂着时每次 store 变更都请求一遍
    // /api/hosts 是白烧一发（终端每输出一帧都会走到这里）。
    if (empty && !wasEmpty) void renderEmptyHosts(snapshot);
  };
  const cta = terminalEmptyHost.querySelector('[data-role="terminal-empty-add"]');
  if (cta) {
    cta.addEventListener("click", () => {
      if (hostsPanel) hostsPanel.open();
    });
  }
  store.subscribe(sync);
  sync(store.getSnapshot());
}

function init() {
  applyAiOpen(store.getSnapshot().aiOpen);

  tabBar = createTabBar({
    host: tabbarHost,
    store,
    // 「+」菜单里只有主机分组：连主机走同一个建连函数（不复制逻辑）。
    onConnectHost: (host) => createRemoteTab(host),
    onOpenHosts: () => {
      if (hostsPanel) hostsPanel.open();
    },
    // 菜单数据：只有已配置主机（本机 shell 清单已删）。读不到就画空菜单。
    loadMenu: async () => {
      const hosts = await api.hosts();
      return {
        hosts: hosts.ok && hosts.data && Array.isArray(hosts.data.hosts) ? hosts.data.hosts : [],
      };
    },
    onClose: (id) => {
      wsClient.send({ type: "pty.close", id });
      terminalView.dispose(id);
      attachActive();
    },
  });
  tabBar.init();

  terminalView = createTerminalView({
    host: terminalHost,
    onInput: (id, data) => wsClient.send({ type: "pty.input", id, data }),
    onResize: (id, cols, rows) => sendResize(id, cols, rows),
  });

  rail = createRail({
    host: railHost,
    store,
    onOpenSettings: () => {
      if (settingsPanel) settingsPanel.open();
    },
  });
  rail.init();

  // `data-role=rail-hosts` 从 A 卡的占位变成真入口（TASK-V2-B §2.6）。
  // rail.js / index.html 都不在本卡的文件清单里，所以接线放在这里：
  // 去掉 HTML 上的 hidden（A 卡留的），并挂上开关主机面板的监听。
  const railHostsButton = railHost.querySelector('[data-role="rail-hosts"]');
  if (railHostsButton) {
    railHostsButton.hidden = false;
    railHostsButton.title = "主机（SSH）";
    railHostsButton.addEventListener("click", () => {
      if (hostsPanel) hostsPanel.toggle();
    });
    // 连接中/已连的小绿点（rail 面板与列表同一语义）。
    store.subscribe((snapshot) => {
      const connected = snapshot.sessions.some(
        (s) => s.kind === "remote" && s.status === "running",
      );
      railHostsButton.setAttribute("data-connected", connected ? "true" : "false");
    });
  }

  hostsPanel = createHostsPanel({    api,
    store,
    // 面板盖住终端区，但不遮标签栏 / 状态栏（底部 AI 条在 V3 已删除）。
    anchor: tabbarHost,
    bottomAnchors: [statusHost],
    onCreateSession: (host) => createRemoteTab(host),
    onNotice: (text, tone) => statusBar && statusBar.setNotice(text, tone),
    // TASK-FIX17-C R4：不再传 onOpenFiles（主机面板里的「文件面板」按钮已删，
    // 文件面板的唯一入口是左侧 rail 的 rail-files）。
  });
  hostsPanel.init();

  // 用户在主机面板里增删主机后，空态那份清单必须跟着变（它是另一棵树）。
  // 只在空态可见时才重画：不可见时拉数据没有意义，连上主机后回来也会重新拉。
  hostsPanel.onHostsChanged(() => {
    if (!terminalEmptyHost || terminalEmptyHost.hidden) return;
    void renderEmptyHosts(store.getSnapshot());
  });

  renderTerminalEmpty();

  /* ---------------- AI 抽屉（V3 取代底部 AI 条） ---------------- */

  aiDrawer = createAiDrawer({
    host: aiDrawerHost,
    agentStore,
    api,
    onNotice: (text, tone) => statusBar && statusBar.setNotice(text, tone),
    /** 抽屉读当前终端（上下文条 / 会话头 / 会话归属）。 */
    getTerminal: () => activeTerminalMeta(),
    /** 按 PTY 会话 id 找终端（会话下拉的组标题用它的真名）。 */
    getTerminalById: (id) => {
      const session = store.getSession(id);
      return session ? terminalMetaOf(session) : null;
    },
    /** 「新会话」按钮：起一个空会话，不写服务端记录（发第一条消息才落盘）。 */
    onNewSession: () => {
      const meta = activeTerminalMeta();
      if (!meta) return false;
      agentStore.newDraft(meta.id, meta);
      return true;
    },
    /**
     * 下拉里点一条会话 → **先切到它所属的终端标签，再切会话**（0.4.0 需求 8）。
     *
     * 为什么顺序不能反：抽屉里显示的会话必须是「当前终端自己的」，用户接着提问
     * 时 askAgent 取的是活动终端；如果只切 AI 会话不切终端，会话看着换了，
     * 下一句仍然发给旧的终端，就是用户说的串台。
     *
     * 为什么顺序是「预置 lastFocusedTerminalId → setActive → selectSession」：
     * `session-store.notify` 走的是 queueMicrotask，`app.js` 里那个订阅是**下一拍**才跑，
     * 而它看到「活动标签变了」就会无条件调 focusTerminalSession()，把当前会话重置成
     * 该终端最新那条 —— 用户在下列里点的那条就被悄悄改回去了。所以先把这个终端记到
     * lastFocusedTerminalId，订阅里那个判断就不成立，不会覆盖；然后再切标签、最后切会话。
     */
    onSelectSession: (sessionId) => {
      if (!sessionId) return false;
      const owner = terminalOfAiSession(sessionId);
      if (owner && store.getSnapshot().activeId !== owner.id) {
        lastFocusedTerminalId = owner.id;
        store.setActive(owner.id);
      } else if (!owner && aiSessionTerminalId(sessionId).length > 0) {
        // 终端已经关掉：内容还能看，但要如实说清楚为什么没有终端跟着切。
        statusBar.setNotice("这条会话原来的终端已经关掉了，内容还能看，但没法在这个终端里继续动手。", "warn");
      }
      agentStore.selectSession(sessionId);
      void restoreSessionIfNeeded(sessionId);
      return true;
    },
    /** 重命名会话：PATCH /api/ai/sessions/:id。 */
    onRenameSession: ({ sessionId, title }) => {
      void api.renameAiSession(sessionId, title).then((result) => {
        if (!result.ok) {
          statusBar.setNotice(result.userText || "重命名没成功。", "warn");
          return;
        }
        agentStore.renameSession(sessionId, (result.data && result.data.title) || title);
        statusBar.setNotice("会话已改名", "ok");
        void refreshAiSessions();
      });
      return true;
    },
    /** 删除会话：DELETE，忙会话（409）照实说。 */
    onDeleteSession: ({ sessionId }) => {
      void api.deleteAiSession(sessionId).then((result) => {
        if (!result.ok) {
          statusBar.setNotice(result.userText || "删除没成功。", "warn");
          return;
        }
        if (agentStore.getCurrentSessionId() === sessionId) {
          const meta = activeTerminalMeta();
          if (meta) agentStore.focusTerminal(meta.id, meta);
        }
        agentStore.dropSession(sessionId);
        restoredSessionIds.delete(sessionId);
        statusBar.setNotice("会话已删除", "ok");
        void refreshAiSessions();
      });
      return true;
    },
    // 发 agent.run（字段逐字按 PROTOCOL-AGENT.md §3.1）。
    // 返回值："sent" | "blocked-pending" | "no-active" | "send-failed"（ai-drawer 按它决定是否清输入框）。
    // TASK-FIX17-L2 R6：主体抽到模块级的 askAgent()，抽屉与悬浮球共用同一条链路；
    // 唯一差别是第三个参数 `{openDrawer}`（抽屉默认 true，球的默认行为一个字不改）。
    onAsk: (payload, opts) => askAgent(payload, opts),
    // 审批按钮 → agent.approve（scope 默认 once；requestId 必须取当前活动任务）。
    // 主体在模块级 approveAgent()，气泡列用的也是同一份。
    onApprove: (payload) => {
      const ok = approveAgent(payload);
      // 气泡列可能正在显示这一条：审批完立刻重算（本地已 removeApproval）。
      refreshAgentBubbles();
      return ok;
    },
    onStop: () => stopAgent(),
    // 旧 ai.reply 的确认卡走本地直接写 PTY（不发 ai.confirm，保持原行为）。
    onExecuteLegacy: (command) => {
      const active = store.getActive();
      if (!active) {
        statusBar.setNotice("当前没有活动终端标签，命令没有执行。", "error");
        return;
      }
      wsClient.send({ type: "pty.input", id: active.id, data: `${command}
` });
      statusBar.setNotice(`已写入当前标签：${command}`, "info");
    },
  });
  aiDrawer.init();

  toastStack = createToastStack({
    host: toastHost,
    agentStore,
    sessionStore: store,
    onGoConfirm: (approvalId) => {
      openDrawer();
      requestAnimationFrame(() => {
        if (aiDrawer) aiDrawer.scrollToApproval(approvalId);
      });
    },
  });
  toastStack.init();

  // TASK-V4-G：文件面板（终端下方）。入口是 rail-files，默认按上次的状态。
  // 高度变化会改变终端可用高度 → 让 xterm 重新 fit（走常规 resize 管道）。
  filePanel = createFilePanel({
    host: filePanelHost,
    api,
    store,
    onNotice: (text, tone) => statusBar && statusBar.setNotice(text, tone),
  });
  filePanel.init();
  window.addEventListener("magpie:file-panel-resize", () => {
    if (terminalView) terminalView.resizeAll();
  });
  window.addEventListener("magpie:file-panel-toggle", () => {
    // 开合只改变高度：下一帧再 fit，避免读到旧布局。
    requestAnimationFrame(() => {
      if (terminalView) terminalView.resizeAll();
    });
  });

  settingsPanel = createSettingsPanel({    host: settingsHost,
    api,
    // TASK-V4-H §5.6：开关一变就反映到确认卡（不必等保存）。
    onShowEffectChange: (value) => {
      if (aiDrawer) aiDrawer.setShowApprovalEffect(value === true);
    },
    onSaved: () => statusBar && statusBar.setNotice("设置已保存", "ok"),
  });
  settingsPanel.init();

  // agent-store：待确认条数 → 把手角标 / rail 小圆点；status → 状态栏任务态。
  agentStore.subscribe((snapshot) => {
    syncAgentBadge(snapshot);
    store.setAgentStatus(snapshot.status);
    // TASK-FIX17-L2 R6：悬浮球的忙碌态与抽屉同源（同一个 snapshot，不另判）。
    if (commandOrb) commandOrb.setBusy(agentBusy(snapshot));
    // 气泡列也读同一份 snapshot（store 的 notify 已经拍平，
    // 这里只是把「异步才走到」的那几条路径（markStopped / 切换会话 / 服务端推帧）
    // 一并覆盖，不改任何状态。
    refreshAgentBubbles();
    // 切到一个还没还原过、也没本地内容的会话 → 拉服务端全文填时间线。
    const id = snapshot.currentSessionId;
    if (id && !restoredSessionIds.has(id) && (!snapshot.turns || snapshot.turns.length === 0)) {
      if (snapshot.sessions.some((item) => item.id === id)) void restoreSessionIfNeeded(id);
    }
  });

  // TASK-FIX17-L2 R6：终端区右下角的悬浮球（0.4.0 起由 fixed 改 absolute，挂在 .main 内）。
  // 与抽屉共用 askAgent（发送）/ stopAgent（停止）两条链路，只是不带 openDrawer。
  // mount 显式指定 `[data-role="main"]`：球的位置全靠 CSS（absolute + right/bottom）算，
  // 挂在 .main 里才能「贴终端右下角、随文件面板上移、不越出终端区」。
  // mainHost 缺失时回落 terminalHost / body（createCommandOrb 自己也能兜 body），
  // 只警告不抛错，否则一个被改坏的骨架会连带整页白屏。
  commandOrb = createCommandOrb({
    mount: mainHost || terminalHost || document.body,
    onAsk: (payload, opts) => askAgent(payload, opts),
    onStop: () => stopAgent(),
    // 模型跟抽屉当前选中的一致（用户没选就是 null，交给服务端默认）。
    getModel: () => (aiDrawer ? aiDrawer.selectedModel() : null),
    getBusy: () => agentBusy(agentStore.getSnapshot()),
    getPendingCount: () => {
      const snapshot = agentStore.getSnapshot();
      return Array.isArray(snapshot.pendingApprovals) ? snapshot.pendingApprovals.length : 0;
    },
    onNotice: (text, tone) => statusBar && statusBar.setNotice(text, tone),
  });
  commandOrb.setBusy(agentBusy(agentStore.getSnapshot()));

  // 0.4.0：抽屉收起时的气泡列（替代 0.3.0 的浮层确认卡）。
  // 与抽屉读同一份 agentStore 快照、走同一个 approveAgent，自己不轮询、不自拼帧。
  agentBubbles = createAgentBubbles({
    mount: document.querySelector('[data-role="agent-bubbles-host"]') || mainHost || terminalHost || null,
    onApprove: (payload) => {
      const ok = approveAgent(payload);
      refreshAgentBubbles();
      return ok;
    },
    onNotice: (text, tone) => statusBar && statusBar.setNotice(text, tone),
    isDrawerOpen: () => store.getSnapshot().aiOpen === true,
  });
  refreshAgentBubbles();

  // V4-H：打开页面就拉一次会话列表（画下拉），并给首个标签绑上会话。
  void refreshAiSessions().then(() => focusTerminalSession());

  // 把手：点它开、再点收起（抽屉顶上不再有「收起」按钮）。
  if (aiHandle) {
    aiHandle.addEventListener("click", () => toggleAi());
  }

  statusBar = createStatusBar({
    host: statusHost,
    store,
    onRetry: () => wsClient.retryNow(),
  });
  statusBar.init();

  wsClient = createWsClient({
    port: options.port,
    onFrame: handleFrame,
    onStatus: handleWsStatus,
  });
  wsClient.connect();

  setupKeyboard();

  store.subscribe((snapshot) => {
    // 只在活动标签真正变化时切换终端，避免任何门店变更都把焦点抢回终端。
    if (snapshot.activeId !== lastAttachedId && snapshot.activeId && terminalView) {
      attachActive();
    }
    // V4-H：切终端标签 → 抽屉跳到该终端最近的会话（卡片 §5.5 / AC3）。
    if (snapshot.activeId && snapshot.activeId !== lastFocusedTerminalId) {
      lastFocusedTerminalId = snapshot.activeId;
      focusTerminalSession();
    }
    const open = snapshot.aiOpen === true;
    if (root.getAttribute("data-ai-open") !== (open ? "true" : "false")) applyAiOpen(open);
    rememberTerminals();
  });

  // 探针钩子：让 CDP 能用构造好的 snapshot 直接画一遍气泡（不进真实模型）。
  Object.defineProperty(window, "__termDebugBubbles", {
    configurable: true,
    value: {
      render: (snapshot) => (agentBubbles ? agentBubbles.render(snapshot) : null),
      measure: () => {
        const root = document.querySelector('[data-role="agent-bubbles"]');
        const main = document.querySelector('[data-role="main"]');
        if (!root || !main) return null;
        const r = root.getBoundingClientRect();
        const m = main.getBoundingClientRect();
        const cs = getComputedStyle(root);
        // 0.5.0：气泡重写的验收探针。收起态只给「类型」，悬停才有正文，
        // 所以这里要能看到头高、正文有没有露出来、整列有没有过渡、以及滚动位置。
        const heads = [...root.querySelectorAll(".bubble-head")].slice(0, 3);
        const bodies = [...root.querySelectorAll(".bubble-body")].slice(0, 3);
        return {
          visible: root.dataset.visible,
          width: r.width,
          mainWidth: m.width,
          right: r.right,
          bottom: r.bottom,
          mainBottom: m.bottom,
          display: cs.display,
          bubbleCount: root.children.length,
          headHeights: heads.map((node) => node.offsetHeight),
          bodyVisible: bodies.map((node) => getComputedStyle(node).display !== "none"),
          hasTransition: cs.transitionDuration,
          scrollTop: root.scrollTop,
          scrollHeight: root.scrollHeight,
        };
      },
    },
  });

  // 健康行：只读，失败不阻塞终端。
  api.health().then((result) => {
    if (!result.ok) {
      showBanner(`${result.userText}（${result.code}）点状态栏「重连」再试。`);
      return;
    }
    health = result.data;
    statusBar.setHealth(health);
  });

  // 5 秒内没连上：明确给出可读错误，不无限转圈。
  setTimeout(() => {
    if (store.getSnapshot().connection !== "open") {
      showBanner("连不上本地服务。确认服务在运行，然后点状态栏「重连」。");
    }
  }, constants.CONNECT_TIMEOUT_MS);

  // TASK-FIX17-B R1：主题的**唯一驱动**。启动一发 + 1s 轮询 + 切回标签页时立刻一发。
  // 换掉 A 批的 matchMedia 监听：现在深浅色由 magpie 的设置决定，不由媒体查询。
  startThemeSync();

  // 调试出口：只读快照 + 假帧注入，仅 loopback。避免被打包/污染。
  // __termDebugFrame 的用途：验收探针在内核（TASK-V3-D）尚未合入时注入 agent.* 帧，
  // 以便单独验证前端渲染；与 __termDebug 同一层级的调试口，不参与业务逻辑。
  if (location.hostname === "127.0.0.1" || location.hostname === "localhost") {
    Object.defineProperty(window, "__termDebug", {
      configurable: false,
      enumerable: false,
      writable: false,
      value: () => structuredClone(store.getSnapshot()),
    });
    Object.defineProperty(window, "__termDebugFrame", {
      configurable: false,
      enumerable: false,
      writable: false,
      value: (frame) => handleFrame(frame),
    });
    Object.defineProperty(window, "__termDebugAgent", {
      configurable: false,
      enumerable: false,
      writable: false,
      value: () => structuredClone(agentStore.getSnapshot()),
    });
    // 验收探针用：读某个标签的 xterm 缓冲区（提示符重复 / 总行数）。
    Object.defineProperty(window, "__termDebugBuffer", {
      configurable: false,
      enumerable: false,
      writable: false,
      value: (id) => {
        const snapshot = store.getSnapshot();
        const target = id || snapshot.activeId;
        return terminalView ? terminalView.bufferLines(target) : { cols: 0, rows: 0, lines: [] };
      },
    });
    // TASK-FIX17-B 验收用：读某个终端实例**真正在用**的 xterm theme 与字号。
    // 只看 CSS 变量不够 —— xterm 的 theme 是构造时的 JS 对象，改变量不会自动生效，
    // 「页面变白了、终端还是黑的」就是这么来的（AC5 要断言到这一层）。
    Object.defineProperty(window, "__termDebugTheme", {
      configurable: false,
      enumerable: false,
      writable: false,
      value: (id) => (terminalView ? terminalView.themeReport(id) : null),
    });
    // 慢网关模拟用：调整「内核未就绪」看门狗时长（毫秒）。
    Object.defineProperty(window, "__termDebugWatchdog", {
      configurable: false,
      enumerable: false,
      writable: false,
      value: (ms) => (aiDrawer ? aiDrawer.setReadyTimeout(ms) : null),
    });
    // TASK-V4-G：文件面板的只读快照（验收探针用）。
    Object.defineProperty(window, "__termDebugFiles", {
      configurable: false,
      enumerable: false,
      writable: false,
      value: () => (filePanel ? structuredClone(filePanel.state) : null),
    });
  }
}

/* 启动。
 *
 * TASK-FIX17-B：加了 `root` 存在性判断。理由：本文件的其余导出
 * （`applyThemePayload` / `schemeForBackground` / `createThemeSync` / …）是**纯函数**，
 * 必须能被 `node --test` 直接 import 而不用拉一整套 DOM 桩。没骨架时不启动——
 * 这本来就是唯一合理的解释：页面里没有 `[data-role="app"]` 时，init() 内部
 * 每一句 `document.querySelector('[data-role="…"]')` 都会是 null，本来就跑不成。 */
if (root) init();

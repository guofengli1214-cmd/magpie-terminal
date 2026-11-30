// Agent 主循环（PROTOCOL-AGENT.md §6，TASK-V4-H §5.2 / §5.3）。
//
// 用 Vercel AI SDK 的 generateText / streamText + tools 做多步执行。
//
// TASK-V4-H 的三处改动：
//   1. **多轮会话**：一次 agent.run 结束后会话不结束，下一次 agent.run 复用同一个
//      服务端会话（`src/ai/sessions.mjs`），把之前所有轮次与工具输出转成模型消息。
//   2. **会话持久化**：每一轮、每一步都落盘（落盘失败不影响本轮执行，只记日志）。
//   3. **审阅全档位**：judge 三档都调审阅，审阅结论（risk/effect/confirmWhy/reversible）
//      原样进 agent.approval 帧，前端据此画角标。
//
// TASK-FIX17-J 的四处改动：
//   1. **审阅带全量对话历史**：decide() 时把与主会话同一份 history + shell 传下去，
//      审阅才能判断「这条命令是不是用户几轮前就说过要做的事」。
//   2. **审阅中要有反馈**：调 judge 前后各发一个 agent.review 帧（start / done），
//      60 秒的超时不能变成用户以为卡死。
//   3. **confirm 卡带上 justification**：审阅的一句话依据进 agent.approval 帧。
//   4. **「剩下的都自动执行」（scope=rest）只越过普通确认，不越过灾难级**：
//      以前用 forbiddenReason 判，拆层后必须用 catastrophicReason，
//      否则普通黑名单（git push --force 一类）会被 autoRest 直接跑掉，等于绕开审阅。
//
// 关键约束（沿用 V3-D / V4-S）：
//   - 不要用 AI SDK 的 `toolApproval`：跨轮恢复有 bug。审批挂在 execute 内部 await。
//   - `stopWhen: stepCountIs(8)`。
//   - 任务结束必须发且只发一次 agent.done 或 agent.error。
//   - stop 时 abort + 所有 pending approval resolve 成 aborted，但**不杀**已在跑的 PTY 命令。

import crypto from "node:crypto";
import { streamText, tool, stepCountIs } from "ai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createLongFetch } from "./long-fetch.mjs";
import { z } from "zod";
import { DEFAULT_MODEL, gatewayBaseUrl, resolveReasoningEffort } from "./gateway.mjs";
import { judge } from "./judge.mjs";
import { catastrophicReason } from "../policy/forbidden.mjs";
import { buildContext } from "./context.mjs";
import { OUTPUT_MAX_CHARS } from "./runner.mjs";
import { readRemoteFile, writeRemoteFile, statRemote } from "../ssh/fs.mjs";
import { isProtectedTarget } from "../policy/protected-paths.mjs";
import { lineDiff } from "./diff.mjs";

/** 审批等待上限（PROTOCOL §6.3）。 */
export const APPROVAL_TIMEOUT_MS = 600000;

/** 步数护栏（PROTOCOL §6）：安全上限，不是正常上限。 */
export const MAX_STEPS = 200;

/** 历史里每条步骤摘要的输出上限（卡片 §5.2：单条 ≤ 800 字符）。 */
export const HISTORY_STEP_OUTPUT_MAX = 800;

/** 内置基础提示词（PROTOCOL §6.2 逐字）。 */
export const DEFAULT_BASE_PROMPT =
  "你是一个内置在终端里的 AI 助手。你的服务对象是不太懂命令行的普通用户。你的工作是理解他想达成什么，然后自己动手在终端里把这件事做完，最后用他自己的语言告诉他结果。";

/** 硬性规则（PROTOCOL §6.2 逐字）。 */
export const AGENT_HARD_RULES = [
  "## 硬性规则",
  "1. 你不是在建议命令，你是在替用户干活。需要看什么就自己调用 run_command 去看。",
  "2. 用户可能完全不懂命令行，所以：不要让他自己敲命令来帮你确认；不要在回答里堆命令；最后必须用大白话讲清楚「发生了什么、现在是什么情况、你要不要做什么」。",
  "3. 一条命令拿不到全部信息就继续跑，直到把用户要的结果做完为止。每一步都要有明确目的，不要重复已跑过的命令。",
  "4. 命令失败（exitCode 非 0）先读错误再决定下一步，不要原样重试。",
  "5. 你自己不执行任何命令，应用会按安全策略自动执行或弹确认卡。所以照常给出用户要的命令，包括 rm / mv 这类删除移动；不要因为「它是破坏性操作」就拒绝给命令。",
  "6. 唯一绝对不给的是 sudo / su 这类提权命令。",
  "7. 不要使用 find，文件检索用 rg -n（搜内容）、rg --files（列文件）或 ls。",
  "8. 查看 HTTP 头用 curl -I，不要用 curl 下载或上传。",
  "9. 如果某条命令被用户拒绝，不要重试，改用别的办法或告诉用户需要他手动做什么。",
  "10. 任务完成后必须用文字给出结论，不要只留一串命令输出。",
].join("\n");

/** 多轮会话追加在硬性规则后面的一段（TASK-V4-H §5.2：追问要能引用上文）。
 *
 * 刻意用 `· ` 而不是编号：PROTOCOL §6.2 的「硬性规则十条」是逐字契约
 * （`test/ai/prompt.test.mjs` 锁着条数），多轮补充不能混进那份编号里。 */
export const AGENT_HISTORY_RULES = [
  "## 这是同一段连续对话",
  "· 用户可能接着上一句追问（比如「那最大的那个呢？」）。上文里的命令与输出都是真实执行结果，请直接引用，不要说「我不知道你指什么」。",
  "· 需要新信息就继续调 run_command；不需要就别为了凑步数重复跑上文的命令。",
].join("\n");

/** 改文件规则（0.4.0 需求 8）。刻意用 `· ` 而不是编号：
 *  PROTOCOL §6.2 的「硬性规则十条」是逐字契约，编辑规则不能混进那份编号里。 */
export const AGENT_EDIT_RULES = [
  "## 改文件",
  "· 要改用户机器上的文件，用 edit_file 工具，不要用 shell 里的 sed / echo > / tee 去改。",
  "· 改已有文件优先传 oldText + newText（只替换这一段，oldText 必须在文件里逐字出现且只出现一次）；整篇重写才传 content。",
  "· 应用会先把改动算成差异给用户看，用户同意后才真正写入，所以 why 要写清楚这一处改动是为了什么。",
  "· 不要为了「看起来改完了」而重复提交同一处修改；写完就读回来确认。",
].join("\n");

/** EXEC_UNSUPPORTED 时追加给模型的一句（PROTOCOL §4.4）。 */
const UNSUPPORTED_HINT =
  "\n\n注意：这个终端不支持自动执行（EXEC_UNSUPPORTED）。不要再调用 run_command，改为只用文字回答，并把需要用户自己运行的命令列出来。";

/**
 * 组装 agent 系统提示词（PROTOCOL §6.2 + TASK-V4-H §5.2 多轮规则）。
 * @param {object} [config]
 * @returns {string}
 */
export function buildAgentSystemPrompt(config) {
  const conf = config && typeof config === "object" ? config : {};
  const base =
    typeof conf.basePrompt === "string" && conf.basePrompt.trim().length > 0
      ? conf.basePrompt
      : DEFAULT_BASE_PROMPT;
  return [base, "", AGENT_HARD_RULES, "", AGENT_EDIT_RULES, "", AGENT_HISTORY_RULES].join("\n");
}

let cachedProvider = null;
let cachedProviderBase = null;

function providerFor(baseUrl) {
  if (cachedProvider && cachedProviderBase === baseUrl) return cachedProvider;
  cachedProviderBase = baseUrl;
  cachedProvider = createOpenAICompatible({
    name: "magpie",
    baseURL: `${baseUrl}/v1`,
    apiKey: "magpie",
    // 必须用自造的 fetch：内置 fetch 的 undici bodyTimeout 默认 300 秒，
    // AI 跑长命令时 SSE 流静止超过 300 秒就会被掐断（PROTOCOL-AGENT.md §6.9）。
    fetch: createLongFetch(),
  });
  return cachedProvider;
}

/** 用户消息（cwd / shell / 最近输出 + 意图）。 */
function buildAgentUserMessage(question, context) {
  const ctx = buildContext(context);
  return [
    `当前工作目录：${ctx.cwd}`,
    `当前 shell：${ctx.shell}`,
    ctx.recentOutput ? `终端最近输出：\n${ctx.recentOutput}` : "终端最近没有输出。",
    "",
    `用户想要：${typeof question === "string" ? question : ""}`,
  ].join("\n");
}

/** 把一条步骤压成历史摘要（每条命令 + ≤800 字符输出）。 */
export function summarizeStepForHistory(step) {
  const command = typeof step.command === "string" ? step.command : "";
  if (!command) return "";
  const output = typeof step.output === "string" ? step.output : "";
  const trimmed = output.length > HISTORY_STEP_OUTPUT_MAX
    ? `${output.slice(0, HISTORY_STEP_OUTPUT_MAX)}…（输出已截断）`
    : output;
  const status = typeof step.status === "string" ? step.status : "done";
  return [`$ ${command}`, `（${status}）`, trimmed].filter((line) => line.length > 0).join("\n");
}

/**
 * 会话历史 → 模型消息（卡片 §5.2）。
 *
 * - 用户消息 → `user`
 * - AI 总结 → `assistant`
 * - 工具结果 → 该轮的步骤摘要（每条命令 + 摘要输出，单条 ≤ 800 字符），
 *   作为紧随用户问题之后的 `user` 消息；相邻同角色消息会被合并成一条，
 *   避免某些网关不接受连续同角色消息。
 *
 * @param {object|null} session 服务端会话（sessions.mjs 的形状）
 * @returns {Array<{role:"user"|"assistant", content:string}>}
 */
export function buildHistoryMessages(session) {
  if (!session || typeof session !== "object") return [];
  const messages = Array.isArray(session.messages) ? session.messages : [];
  const steps = Array.isArray(session.steps) ? session.steps : [];
  const rounds = new Map();
  const roundOf = (value) => (Number.isFinite(value) && value > 0 ? value : 1);

  for (const message of messages) {
    const round = roundOf(message.round);
    if (!rounds.has(round)) rounds.set(round, { user: [], assistant: [], steps: [] });
    const bucket = rounds.get(round);
    if (message.role === "user" && typeof message.text === "string" && message.text.length > 0) {
      bucket.user.push(message.text);
    } else if (message.role === "assistant" && typeof message.text === "string" && message.text.length > 0) {
      bucket.assistant.push(message.text);
    }
  }
  for (const step of steps) {
    const round = roundOf(step.round);
    if (!rounds.has(round)) rounds.set(round, { user: [], assistant: [], steps: [] });
    rounds.get(round).steps.push(summarizeStepForHistory(step));
  }

  const out = [];
  const push = (role, content) => {
    if (!content) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content = `${last.content}\n\n${content}`;
    else out.push({ role, content });
  };

  for (const round of [...rounds.keys()].sort((a, b) => a - b)) {
    const bucket = rounds.get(round);
    for (const text of bucket.user) push("user", text);
    const summary = bucket.steps.filter(Boolean);
    if (summary.length > 0) {
      push("user", ["【我在这一轮实际执行的命令与输出】", ...summary].join("\n\n"));
    }
    for (const text of bucket.assistant) push("assistant", text);
  }
  return out;
}

/** 用户拒绝时工具返回给模型的话（PROTOCOL §6.1 逐字）。 */
export const DENIED_USER_TEXT =
  "用户拒绝了这条命令。不要重试同一条，换个做法告诉用户为什么需要他手动处理。";

function newTaskId() {
  return `t-${crypto.randomBytes(5).toString("hex")}`;
}

function newApprovalId() {
  return `a-${crypto.randomBytes(6).toString("hex")}`;
}

/** 截断进 agent.step 的输出（runner 已截断，这里只兜底）。 */
function clampOutput(text) {
  const value = typeof text === "string" ? text : "";
  return value.length > OUTPUT_MAX_CHARS ? value.slice(0, OUTPUT_MAX_CHARS) : value;
}

/** 从 generateText / streamText 的结果里捞思考过程（reasoning）。 */
export function extractReasoning(result) {
  if (!result || typeof result !== "object") return "";
  const parts = [];
  const steps = Array.isArray(result.steps) ? result.steps : [];
  for (const step of steps) {
    let text = "";
    try {
      text = typeof step.reasoningText === "string" ? step.reasoningText : "";
    } catch {
      text = "";
    }
    if (!text && Array.isArray(step.reasoning)) {
      text = step.reasoning
        .map((item) => (item && typeof item.text === "string" ? item.text : ""))
        .filter(Boolean)
        .join("\n");
    }
    if (text) parts.push(text);
  }
  return parts.join("\n\n").trim();
}

/**
 * 创建 agent 执行器。
 *
 * @param {object} opts
 * @param {(entry:object)=>void} [opts.log]
 * @param {object} opts.runner createCommandRunner() 的返回值
 * @param {object} [opts.sessions] src/ai/sessions.mjs 的会话存储（不给就退化成不落盘）
 * @param {object} [opts.config] 默认配置（每次 start 可覆盖）
 * @param {object} [opts.fs] 远端文件实现（默认 ../ssh/fs.mjs；仅供测试注入）
 * @param {Function} [opts.generateTextFn] 仅供测试注入
 * @param {Function} [opts.streamTextFn] 仅供测试注入（默认走真 streamText）
 * @param {Function} [opts.judgeFn] 仅供测试注入
 */
export function createAgentRunner(opts = {}) {
  const log = typeof opts.log === "function" ? opts.log : () => {};
  const runner = opts.runner;
  const sessions = opts.sessions || null;
  const defaultConfig = opts.config && typeof opts.config === "object" ? opts.config : {};
  const injectedStream =
    typeof opts.streamTextFn === "function"
      ? opts.streamTextFn
      : typeof opts.generateText === "function"
        ? opts.generateText
        : null;
  const judgeFn = typeof opts.judgeFn === "function" ? opts.judgeFn : judge;
  /**
   * 远端文件读写（0.4.0 需求 8：edit_file 走 SFTP）。
   * 可注入：单测不能连真的 SSH 主机。
   */
  const fsImpl =
    opts.fs && typeof opts.fs === "object" ? opts.fs : { readRemoteFile, writeRemoteFile, statRemote };
  const readFileFn = typeof fsImpl.readRemoteFile === "function" ? fsImpl.readRemoteFile : readRemoteFile;
  const writeFileFn = typeof fsImpl.writeRemoteFile === "function" ? fsImpl.writeRemoteFile : writeRemoteFile;

  /** approvalId -> { resolve, timer, stepId, taskId, frame } */
  const pending = new Map();

  /**
   * 会话落盘的串行链：sessionId -> Promise。
   *
   * 为什么必须有：`recordStep` 是异步写盘的，用户完全可能在写盘完成前就追问；
   * 下一轮读历史时必须先等上一条链落地，否则第二轮看不到第一轮的工具输出
   * （AC1 的硬要求）。写入失败不阻断后续写入。
   */
  const persistBySession = new Map();

  function chainPersist(sessionId, fn) {
    if (!sessionId) return Promise.resolve(null);
    const previous = persistBySession.get(sessionId) || Promise.resolve(null);
    const next = previous.then(fn, fn).then(
      (value) => value,
      () => null,
    );
    persistBySession.set(sessionId, next);
    return next;
  }

  /** 等某个会话的落盘链全部完成（下一轮读历史前调）。 */
  async function waitPersisted(sessionId) {
    if (!sessionId) return;
    const chain = persistBySession.get(sessionId);
    if (chain) await chain;
  }

  /** 每个 socket 一个当前任务：socket -> task */
  const bySocket = new Map();

  /** AI 会话 id -> 正在跑的任务（0.4.0 需求 7：断线重连靠它找回任务） */
  const byAiSession = new Map();

  /**
   * 终端 PTY 会话 id -> 正在跑的任务。
   * 0.5.0：ws.mjs 的孤儿回收拿到的 id 是终端 PTY id（不是 AI 会话 id），
   * 用 byAiSession 查永远 miss —— 于是断线 10 秒就回收 PTY，在跑的命令必挂。
   */
  const byTerminal = new Map();

  async function decide({ command, config: conf, cwd, model, history, shell, session, signal }) {
    return judgeFn({
      command,
      config: conf,
      cwd,
      model,
      history,
      shell,
      session,
      signal,
      log,
    });
  }

  function resolveApproval({ approvalId, approved, scope } = {}) {
    const item = pending.get(approvalId);
    if (!item) return false;
    pending.delete(approvalId);
    if (item.timer) clearTimeout(item.timer);
    item.resolve({ approved: approved === true, scope: scope || "once" });
    return true;
  }

  function stopAll() {
    for (const task of [...bySocket.values()]) {
      try {
        task.stop({ reason: "server-close" });
      } catch {
        // 忽略。
      }
    }
    bySocket.clear();
    for (const [id, item] of pending) {
      pending.delete(id);
      if (item.timer) clearTimeout(item.timer);
      item.resolve({ approved: false, aborted: true });
    }
  }

  /** 找到某个 socket 上的任务（用于 stop / approve 路由）。 */
  function taskForSocket(socket) {
    return bySocket.get(socket) || null;
  }

  /**
   * 让一个新 socket 接管正在跑的任务（0.4.0 需求 7：断线重连）。
   * @returns {{taskId: string, state: object}|null} 没有在跑的任务就返回 null
   */
  function attach({ aiSessionId, send: newSend, socket } = {}) {
    const task = typeof aiSessionId === "string" ? byAiSession.get(aiSessionId) : null;
    if (!task || task.settled) return null;
    task.setSender(newSend);
    if (socket) bySocket.set(socket, task);
    return { taskId: task.taskId, state: task.state() };
  }

  /** 按 AI 会话 id 找正在跑的任务（0.4.0 需求 7：断线重连）。 */
  function taskForSession(sessionId) {
    const task = typeof sessionId === "string" ? byAiSession.get(sessionId) : null;
    return task && !task.settled ? task : null;
  }

  /** 按终端 PTY 会话 id 找在跑的任务（ws.mjs 孤儿回收用）。 */
  function taskForTerminal(terminalId) {
    const task = typeof terminalId === "string" ? byTerminal.get(terminalId) : null;
    return task && !task.settled ? task : null;
  }

  /** 落盘失败不影响执行，只记一条日志。 */
  function safe(promise, code) {
    if (!promise || typeof promise.then !== "function") return Promise.resolve(null);
    return promise.catch((err) => {
      log({ level: "warn", code: code || "AI_SESSION_WRITE_FAILED", msg: "ai session write failed", err });
      return null;
    });
  }

  /**
   * 解析本轮用哪个服务端会话：
   *   1) 显式给了 aiSessionId 且存在 → 用它（但它必须绑在同一个终端上，见下）
   *   2) 否则找该终端最近的会话（服务端兜底，卡片 §5.2）
   *   3) 都没有 → 新建（第一轮）
   */
  async function resolveSession({ aiSessionId, terminal }) {
    if (!sessions) {
      return {
        session: null,
        id: typeof aiSessionId === "string" && aiSessionId.length > 0 ? aiSessionId : "",
        round: 1,
        title: "",
        reboundFrom: null,
      };
    }
    let existing = null;
    if (typeof aiSessionId === "string" && aiSessionId.length > 0) {
      // 上一轮可能还在写盘：先等链落地，否则 round 会算错、历史也不全（AC1）。
      await waitPersisted(aiSessionId);
      existing = await safe(sessions.getSession(aiSessionId), "AI_SESSION_READ_FAILED");
    }
    if (!existing && terminal && typeof terminal.id === "string" && terminal.id.length > 0) {
      existing = await safe(sessions.findByTerminal(terminal.id), "AI_SESSION_READ_FAILED");
      if (existing) await waitPersisted(existing.id);
    }

    // 0.4.0 需求 8：会话按终端隔离。
    // 显式传进来的会话如果绑在别的终端上，绝不能拿来在目标终端上执行命令——
    // 那会让 A 的上下文跑去控制 B。这里丢掉它，改走目标终端自己的会话。
    let reboundFrom = null;
    if (existing && terminal && typeof terminal.id === "string" && terminal.id.length > 0) {
      const owner = typeof existing.terminalId === "string" ? existing.terminalId : "";
      if (owner && owner !== terminal.id) {
        reboundFrom = owner;
        log({
          level: "warn",
          code: "AGENT_SESSION_TERMINAL_MISMATCH",
          msg: "ai session belongs to another terminal, rebinding to target terminal",
          aiSessionId: existing.id,
          sessionTerminalId: owner.slice(0, 12),
          targetTerminalId: terminal.id.slice(0, 12),
        });
        existing = await safe(sessions.findByTerminal(terminal.id), "AI_SESSION_READ_FAILED");
        if (existing) await waitPersisted(existing.id);
      }
    }

    if (existing) {
      const userRounds = existing.messages.filter((item) => item.role === "user"); 
      const maxRound = existing.messages.reduce((max, item) => Math.max(max, Number(item.round) || 0), 0);
      return {
        session: existing,
        id: existing.id,
        round: Math.max(maxRound, userRounds.length) + 1,
        title: existing.title,
        reboundFrom,
      };
    }
    const created = await safe(
      sessions.createSession({
        title: "",
        terminalId: terminal && typeof terminal.id === "string" ? terminal.id : "",
        terminalKind: terminal && terminal.kind === "remote" ? "remote" : "local",
        shell: terminal && typeof terminal.shell === "string" ? terminal.shell : "",
        hostId: terminal ? terminal.hostId : null,
        hostName: terminal ? terminal.hostName : null,
        hostAddr: terminal ? terminal.hostAddr : null,
        keepId: terminal && terminal.id,
      }),
      "AI_SESSION_CREATE_FAILED",
    );
    return {
      session: created,
      id: created ? created.id : typeof aiSessionId === "string" ? aiSessionId : "",
      round: 1,
      title: created ? created.title : "",
      reboundFrom,
    };
  }

  /**
   * 起一个任务。
   *
   * @returns {{taskId: string, stop: Function}|{busy: true}}
   */
  function start({
    requestId,
    question,
    model,
    context,
    sessionId,
    aiSessionId,
    terminal,
    send,
    config,
    socket,
  } = {}) {
    const effectiveConfig = config && typeof config === "object" ? { ...defaultConfig, ...config } : defaultConfig;
    const taskId = newTaskId();
    const chosenModel =
      typeof model === "string" && model.length > 0 ? model : process.env.MAGPIE_TERMINAL_MODEL || DEFAULT_MODEL;
    const targetSessionId = typeof sessionId === "string" ? sessionId : "";

    // 一个连接同时只允许一个 agent 任务（TASK-V3-D §3 非目标）。
    const existing = socket ? bySocket.get(socket) : null;
    if (existing && !existing.settled) {
      send({
        type: "agent.error",
        requestId,
        taskId,
        code: "BUSY",
        userText: "上一个任务还在跑，等它结束或点停止。",
      });
      return { busy: true, taskId };
    }

    const controller = new AbortController();
    let stopped = false;
    let settled = false;
    let autoRest = false;
    let stepCount = 0;
    let aiSession = typeof aiSessionId === "string" ? aiSessionId : "";
    let round = 1;
    /**
     * 本任务的**全量**对话历史（与主会话同一份，含本轮用户提问）。
     *
     * 为什么要单独的变量：喂给模型时最后一条用户消息会被换成 buildAgentUserMessage
     * 的富文本（避免重复），但审阅需要看到用户**原话**——所以这里保留未裁剪的版本。
     * 只追加、不改写（prompt 缓存的前提）。
     */
    let taskHistory = [];
    /** 本任务的 shell 名（审阅要看「命令在这个 shell 里是什么语义」）。 */
    const taskShell = buildContext(context).shell;
    const startedAt = Date.now();
    /** 本任务发出的待审批（taskId 维度，stop 时全部 resolve）。 */
    const taskPending = new Set();
    /** 最近 ≤1200 字的流式文本尾巴：重连后靠它让用户看到「还在跑」。 */
    let streamedTail = "";

    // 0.4.0 需求 7：出口可换。断线时 socket 没了，重连后由新 socket 接管（attach），
    // 任务本身不因连接抖动而停止。
    let emitTo = typeof send === "function" ? send : () => {};
    const emit = (frame) => {
      try {
        emitTo(aiSession ? { ...frame, sessionId: aiSession } : frame);
      } catch {
        // 连接已断，忽略。
      }
    };

    const firstMessage = buildAgentUserMessage(question, context);

    function awaitApproval({
      stepId,
      command,
      why,
      kind,
      path,
      diff,
      risk,
      effect,
      confirmWhy,
      reversible,
      reviewModel,
      justification,
      reviewReason,
      reviewHit,
    }) {
      const approvalId = newApprovalId();
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (!pending.has(approvalId)) return;
          pending.delete(approvalId);
          taskPending.delete(approvalId);
          resolve({ approved: false, timeout: true });
        }, APPROVAL_TIMEOUT_MS);
        if (timer && typeof timer.unref === "function") timer.unref();
        taskPending.add(approvalId);
        // 先把帧存进变量再 emit：重连后 state().pendingApprovals 靠它重建确认卡。
        const approvalFrame = {
          type: "agent.approval",
          requestId,
          taskId,
          stepId,
          approvalId,
          command: typeof command === "string" ? command : "",
          why: typeof why === "string" ? why : "",
          // 0.4.0 需求 8：改文件的确认卡。命令确认时三个字段分别是
          // "command" / null / null；command 缺值时给空串（不是 undefined），
          // 前端旧代码读 frame.command 不会多一种状态。
          kind: typeof kind === "string" ? kind : "command",
          path: typeof path === "string" && path.length > 0 ? path : null,
          diff: diff && typeof diff === "object" ? diff : null,
          // 审阅结论：任何档位都有值；审阅失败时四个字段都是 null（角标置灰）。
          risk: risk === undefined ? null : risk,
          effect: effect === undefined ? null : effect,
          confirmWhy: confirmWhy === undefined ? null : confirmWhy,
          reversible: reversible === undefined ? null : reversible,
          reviewModel: reviewModel === undefined ? null : reviewModel,
          // TASK-FIX17-H R3：把 judge 的「为什么没送审」原话传给前端。
          // 以前卡片只有 risk=null 一个信号，只能说「审阅不可用」，而实际
          // 最常见的原因是「命令里有输出重定向，所以没送审」（judge 第 3.5 级）。
          // 新增字段，不改上面任何已有字段的语义。
          reviewReason: typeof reviewReason === "string" ? reviewReason : null,
          reviewHit: typeof reviewHit === "string" ? reviewHit : null,
          // TASK-FIX17-J R5：审阅给出的「一句话依据」（符合/不符合用户意图），
          // 卡片上直接显示，用户不用去猜 AI 为什么这么判。
          justification: typeof justification === "string" ? justification : null,
        };
        pending.set(approvalId, { resolve, timer, stepId, taskId, frame: approvalFrame });
        emit(approvalFrame);
      });
    }

    /** 把一步写进会话文件（串行链；失败不影响执行）。 */
    function recordStep(patch) {
      if (!sessions || !aiSession) return Promise.resolve(null);
      return chainPersist(aiSession, () =>
        safe(sessions.upsertStep(aiSession, { ...patch, round }), "AI_SESSION_STEP_FAILED"),
      );
    }

    const runCommandTool = tool({
      description: "在用户当前的终端里执行一条 shell 命令，并返回真实输出。",
      inputSchema: z.object({
        command: z.string().describe("完整的一行命令"),
        why: z.string().describe("用大白话说明为什么要跑这条，给完全不懂命令行的用户看"),
        timeoutMs: z
          .number()
          .int()
          .min(1000)
          .max(1800000)
          .optional()
          .describe("这条命令预计要跑很久时才填，单位毫秒，最多 30 分钟；普通命令不要填"),
      }),
      execute: async ({ command, why, timeoutMs }, { toolCallId }) => {
        if (stopped || controller.signal.aborted) {
          return { denied: true, aborted: true, userText: "任务已停止，不要再执行任何命令。" };
        }
        stepCount += 1;
        const stepId = `s-${crypto.randomBytes(5).toString("hex")}`;
        const index = stepCount;

        // 1. 分级（审阅可能要看 60 秒，前后各发一帧，前端才能显示「正在审阅…」）。
        emit({ type: "agent.review", requestId, taskId, stepId, state: "start" });
        const reviewStartedAt = Date.now();
        let verdict;
        try {
          verdict = await decide({
            command,
            config: effectiveConfig,
            cwd: context && context.cwd,
            model: chosenModel,
            history: taskHistory,
            shell: taskShell,
            signal: controller.signal,
          });
        } catch {
          verdict = {
            decision: "confirm",
            reason: "判定过程异常，按需要确认处理",
            hit: null,
            risk: null,
            effect: null,
            confirmWhy: null,
            reversible: null,
            reviewModel: null,
            aligned: null,
            justification: null,
          };
        }
        emit({
          type: "agent.review",
          requestId,
          taskId,
          stepId,
          state: "done",
          ms: Date.now() - reviewStartedAt,
        });

        let auto = verdict.decision === "auto";
        // scope === "rest" 之后的 confirm 级命令直接跑；**灾难级**仍然 confirm（PROTOCOL §6.3）。
        // TASK-FIX17-J：这里必须用 catastrophicReason —— 用 forbiddenReason 会把
        // 普通黑名单（git push --force / git reset --hard 一类）也当成可直接跑，
        // 等于绕开审阅与护栏。判定不靠 reason 文本前缀（那太脆）。
        const forcedByAutoRest = !auto && autoRest && catastrophicReason(command) === null;
        if (forcedByAutoRest) auto = true;

        // 0.4.0 需求 8：审阅结论落盘。六处 recordStep 共用这一份（不在每处现算）。
        // 重点：**自动放行也必须有 reason** —— 重开会话要能回答「为什么没问我」。
        const reviewRecord = {
          decision: auto ? "auto" : "confirm",
          reason: verdict.reason ?? null,
          hit: verdict.hit ?? null,
          risk: verdict.risk ?? null,
          effect: verdict.effect ?? null,
          reversible: typeof verdict.reversible === "boolean" ? verdict.reversible : null,
          aligned: typeof verdict.aligned === "boolean" ? verdict.aligned : null,
          justification: verdict.justification ?? null,
          tier: verdict.tier ?? null,
          guardOk: verdict.guardOk ?? null,
          reviewModel: verdict.reviewModel ?? null,
        };
        if (forcedByAutoRest) {
          // 「剩下的都自动执行」越过了确认，但 tier / risk 仍是命令本身的事实。
          reviewRecord.reason = "用户已选择剩下的都自动执行";
          reviewRecord.forcedBy = "autoRest";
        }

        emit({
          type: "agent.step",
          requestId,
          taskId,
          stepId,
          index,
          kind: "command",
          status: auto ? "running" : "awaiting",
          command,
          why: typeof why === "string" ? why : "",
          // 0.4.0 需求 10：实时帧也带审阅结论，跑完当场就能看到；落盘那份在 recordStep 里。
          review: reviewRecord,
        });
        recordStep({
          stepId,
          command,
          decision: auto ? "auto" : "confirm",
          status: auto ? "running" : "awaiting",
          startedAt: Date.now(),
          review: reviewRecord,
          // 0.4.0 b10fix（需求 10）：为什么跑这条要落盘，否则重开会话就只剩一条光命令。
          why: typeof why === "string" ? why : "",
        });

        if (!auto) {
          const answer = await awaitApproval({
            stepId,
            command,
            why,
            risk: verdict.risk,
            effect: verdict.effect,
            confirmWhy: verdict.confirmWhy,
            reversible: typeof verdict.reversible === "boolean" ? verdict.reversible : null,
            reviewModel: verdict.reviewModel || null,
            reviewReason: verdict.reason,
            reviewHit: verdict.hit,
            justification: verdict.justification,
          });
          if (stopped || answer.aborted) {
            emit({ type: "agent.step", requestId, taskId, stepId, index, kind: "command", status: "skipped", command, why, review: reviewRecord });
            recordStep({ stepId, command, decision: "confirm", status: "skipped", endedAt: Date.now(), review: reviewRecord, why: typeof why === "string" ? why : "" });
            return { denied: true, aborted: true, userText: "任务已停止，不要再执行任何命令。" };
          }
          if (!answer.approved) {
            emit({
              type: "agent.step",
              requestId,
              taskId,
              stepId,
              index,
              kind: "command",
              status: "denied",
              command,
              why,
              userText: answer.timeout ? "等你确认超时了，这条没有执行。" : DENIED_USER_TEXT,
              review: reviewRecord,
            });
            recordStep({ stepId, command, decision: "confirm", status: "denied", endedAt: Date.now(), review: reviewRecord, why: typeof why === "string" ? why : "" });
            return { denied: true, userText: DENIED_USER_TEXT };
          }
          if (answer.scope === "rest") autoRest = true;
          emit({
            type: "agent.step",
            requestId,
            taskId,
            stepId,
            index,
            kind: "command",
            status: "running",
            command,
            why,
            review: reviewRecord,
          });
          recordStep({ stepId, command, decision: "confirm", status: "running", review: reviewRecord, why: typeof why === "string" ? why : "" });
        }

        // 2. 执行
        let runResult;
        try {
          runResult = await runner.run({
            sessionId: targetSessionId,
            command,
            ...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
          });
        } catch {
          runResult = {
            ok: false,
            code: "EXEC_FAILED",
            exitCode: null,
            output: "",
            truncated: false,
            userText: "命令执行失败。",
          };
        }

        if (!runResult || runResult.ok === false) {
          const userText = (runResult && runResult.userText) || "命令没有执行。";
          const code = (runResult && runResult.code) || "EXEC_FAILED";
          const failedOutput = runResult && typeof runResult.output === "string" ? clampOutput(runResult.output) : "";
          emit({
            type: "agent.step",
            requestId,
            taskId,
            stepId,
            index,
            kind: "command",
            status: "failed",
            command,
            why,
            output: failedOutput,
            exitCode: runResult && runResult.exitCode !== undefined ? runResult.exitCode : null,
            userText,
            review: reviewRecord,
          });
          recordStep({
            stepId,
            command,
            decision: auto ? "auto" : "confirm",
            status: "failed",
            output: failedOutput,
            endedAt: Date.now(),
            review: reviewRecord,
            // 0.4.0 b10fix：失败那一次同样要留住为什么跑、退出码、耗时。
            why: typeof why === "string" ? why : "",
            exitCode: runResult && Number.isFinite(runResult.exitCode) ? runResult.exitCode : null,
            durationMs: runResult && Number.isFinite(runResult.durationMs) ? runResult.durationMs : null,
          });
          if (code === "EXEC_UNSUPPORTED") {
            return { error: code, userText: `${userText}${UNSUPPORTED_HINT}` };
          }
          return { error: code, userText };
        }

        const output = clampOutput(runResult.output);
        // 0.5.0 D2 连带：三态判定。
        //   exitCode === 0     → done（明确成功）
        //   exitCode === null  → done（命令确实跑完了，只是拿不到码；「不知道」不等于失败）
        //   明确的非 0 数字   → failed
        // 为什么不能写成 `=== 0 ? done : failed`：cmd 分支在极端情形下会拿到 null
        // （例如回显干扰导致结束标记后的数字读不出），命令本身已经跑完，记成 failed 会让
        // 模型以为命令失败并换写法重试，用户看到的是「同一件事被反复跑」。
        const status =
          runResult.exitCode === 0 || runResult.exitCode === null ? "done" : "failed";
        // 0.4.0 b10fix：落盘与实时帧用同一份数字，别一处取 runResult 一处不取。
        const exitCodeValue = runResult.exitCode === undefined ? null : runResult.exitCode;
        const durationValue = Number.isFinite(runResult.durationMs) ? runResult.durationMs : null;
        emit({
          type: "agent.step",
          requestId,
          taskId,
          stepId,
          index,
          kind: "command",
          status,
          command,
          why,
          output,
          exitCode: exitCodeValue,
          durationMs: durationValue === null ? undefined : durationValue,
          ...(runResult.userText ? { userText: runResult.userText } : {}),
          review: reviewRecord,
        });
        recordStep({
          stepId,
          command,
          decision: auto ? "auto" : "confirm",
          status,
          output,
          endedAt: Date.now(),
          review: reviewRecord,
          why: typeof why === "string" ? why : "",
          exitCode: exitCodeValue,
          ...(durationValue === null ? {} : { durationMs: durationValue }),
        });

        return {
          exitCode: runResult.exitCode === undefined ? null : runResult.exitCode,
          output,
          truncated: runResult.truncated === true,
          ...(runResult.userText ? { userText: runResult.userText } : {}),
        };
      },
    });

    // 0.4.0 需求 8：改文件。与 run_command 的区别：不走 judge（judge 只吃命令字符串），
    // 审阅结论写死为 confirm；改前先把 diff 算出来发进确认卡。
    const editFileTool = tool({
      description: "修改用户机器上的一个文本文件：改完先给用户看差异，用户同意后才真正写入。",
      inputSchema: z.object({
        path: z.string().describe("要修改的文件的完整路径，不要用 ~ 或相对路径"),
        why: z.string().describe("用大白话说明这处改动是为了什么，给完全不懂命令行的用户看"),
        oldText: z.string().optional().describe("要被替换掉的原文本，必须与文件里的内容逐字一致且只出现一次"),
        newText: z.string().optional().describe("替换成的新文本，配合 oldText 使用"),
        content: z.string().optional().describe("整篇新内容，只有整篇重写时才用；与 oldText/newText 二选一"),
      }),
      execute: async ({ path, why, oldText, newText, content }) => {
        if (stopped || controller.signal.aborted) {
          return { denied: true, aborted: true, userText: "任务已停止，不要再改任何文件。" };
        }

        // 1. 参数校验（先拦明显的调用错误，不要去读盘）。
        if (typeof path !== "string" || path.trim().length === 0) {
          return { error: "INVALID_INPUT", userText: "没有给文件路径。" };
        }
        const hasContent = typeof content === "string";
        const hasReplacement = typeof oldText === "string" || typeof newText === "string";
        if (hasContent && hasReplacement) {
          return { error: "INVALID_INPUT", userText: "oldText/newText 和 content 只能给一组。" };
        }
        if (!hasContent && !hasReplacement) {
          return { error: "INVALID_INPUT", userText: "既没有给 content，也没有给 oldText/newText。" };
        }
        // 只给 oldText（要删掉这一段）：按删除处理。
        const replacement = typeof newText === "string" ? newText : "";

        // 2. 系统目录硬拒（不进确认流程）。
        const guard = isProtectedTarget(path, context && context.cwd);
        if (guard.protected) {
          return {
            error: "PROTECTED_PATH",
            userText: `这个位置是系统目录（${guard.reason || "受保护"}），我不能改。`,
          };
        }

        // 3. 必须是远程主机（本机 PTY 已删，所有文件读写都走 SFTP）。
        const hostId = terminal && terminal.hostId;
        if (typeof hostId !== "string" || hostId.length === 0) {
          return { error: "REMOTE_ONLY", userText: "这个终端没有连到远程主机，改文件要走远程主机。" };
        }

        // 4. 读原内容。文件不存在不算错误（新建），交给写入阶段暴露真实错误。
        let before = "";
        let existed = false;
        try {
          const got = await readFileFn(hostId, path);
          before = got && typeof got.content === "string" ? got.content : "";
          existed = true;
        } catch (error) {
          if (error && error.code === "NOT_TEXT") {
            return { error: "NOT_TEXT", userText: "这个文件不是纯文本，我不能改。" };
          }
        }

        // 5. 算新内容。
        let after = before;
        if (hasContent) {
          after = content;
        } else {
          const needle = typeof oldText === "string" ? oldText : "";
          const first = before.indexOf(needle);
          if (first < 0) {
            return { error: "NOT_FOUND", userText: "文件里没有这段原文，可能已经被改过了，先读一遍再改。" };
          }
          if (before.indexOf(needle, first + needle.length) >= 0) {
            return { error: "AMBIGUOUS", userText: "这段原文在文件里出现了不止一次，请给更长的上下文。" };
          }
          after = before.slice(0, first) + replacement + before.slice(first + needle.length);
        }

        // 6. 内容一样：不发帧、不落步骤、不写盘。
        if (after === before) {
          return { ok: true, path, unchanged: true, userText: "内容和现在一样，不需要改。" };
        }

        stepCount += 1;
        const stepId = `s-${crypto.randomBytes(5).toString("hex")}`;
        const index = stepCount;
        const diff = lineDiff(before, after);
        const reason = existed ? "改文件需要用户确认" : "新建文件需要用户确认";
        // 编辑不走 judge（judge 只吃命令字符串），语义与命令审阅保持一致。
        const review = {
          decision: "confirm",
          reason,
          hit: null,
          risk: "caution",
          effect: null,
          confirmWhy: null,
          reversible: true,
          aligned: null,
          justification: null,
          tier: "edit",
          guardOk: true,
          reviewModel: null,
        };
        const whyText = typeof why === "string" ? why : "";
        // 只有用户点过「剩下的都自动执行」才自动放行编辑；否则一律确认。
        let auto = autoRest;
        if (auto) {
          review.decision = "auto";
          review.reason = "用户已选择剩下的都自动执行";
          review.tier = "edit-auto";
          // 0.4.0 b10fix：与命令路径对齐。没有这个字段，抽屉会落到「AI 自己放行了」
          // 那一支，把自己说成 AI 的判断（用户明明点过「剩下的都自动执行」）。
          review.forcedBy = "autoRest";
        }

        emit({
          type: "agent.step",
          requestId,
          taskId,
          stepId,
          index,
          kind: "edit",
          status: auto ? "running" : "awaiting",
          path,
          why: whyText,
          editPath: path,
          diff,
          // 0.4.0 需求 10：实时帧也带审阅结论，跑完当场就能看到；落盘那份在 recordStep 里。
          review,
        });
        recordStep({
          stepId,
          path,
          editPath: path,
          diff,
          review,
          decision: auto ? "auto" : "confirm",
          status: auto ? "running" : "awaiting",
          startedAt: Date.now(),
          why: whyText,
        });

        if (!auto) {
          const answer = await awaitApproval({
            stepId,
            path,
            why: whyText,
            kind: "edit",
            diff,
            risk: review.risk,
            effect: review.effect,
            confirmWhy: review.confirmWhy,
            reversible: review.reversible,
            reviewModel: null,
            reviewReason: review.reason,
            reviewHit: null,
            justification: null,
          });
          if (stopped || answer.aborted) {
            emit({
              type: "agent.step",
              requestId,
              taskId,
              stepId,
              index,
              kind: "edit",
              status: "skipped",
              path,
              why: whyText,
              editPath: path,
              diff,
              review,
            });
            recordStep({ stepId, editPath: path, diff, review, status: "skipped", endedAt: Date.now(), why: whyText });
            return { denied: true, aborted: true, userText: "任务已停止，不要再改任何文件。" };
          }
          if (!answer.approved) {
            const userText = answer.timeout
              ? "等你确认超时了，这个改动没有写入。"
              : "用户拒绝了这次修改，不要重复提交同一处改动。";
            emit({
              type: "agent.step",
              requestId,
              taskId,
              stepId,
              index,
              kind: "edit",
              status: "denied",
              path,
              why: whyText,
              editPath: path,
              diff,
              userText,
              review,
            });
            recordStep({ stepId, editPath: path, diff, review, status: "denied", endedAt: Date.now(), why: whyText });
            return { denied: true, userText };
          }
          if (answer.scope === "rest") autoRest = true;
          emit({
            type: "agent.step",
            requestId,
            taskId,
            stepId,
            index,
            kind: "edit",
            status: "running",
            path,
            why: whyText,
            editPath: path,
            diff,
            review,
          });
          recordStep({
            stepId,
            editPath: path,
            diff,
            review,
            decision: "confirm",
            status: "running",
            why: whyText,
          });
        }

        // 7. 写盘（走到这里用户已经同意或全自动）。
        try {
          await writeFileFn(hostId, path, after);
        } catch (error) {
          const userText = (error && error.userText) || "文件没有写成功。";
          emit({
            type: "agent.step",
            requestId,
            taskId,
            stepId,
            index,
            kind: "edit",
            status: "failed",
            path,
            why: whyText,
            editPath: path,
            diff,
            userText,
            review,
          });
          recordStep({
            stepId,
            editPath: path,
            diff,
            review,
            decision: auto ? "auto" : "confirm",
            status: "failed",
            endedAt: Date.now(),
            why: whyText,
          });
          return { error: (error && error.code) || "WRITE_FAILED", userText };
        }

        emit({
          type: "agent.step",
          requestId,
          taskId,
          stepId,
          index,
          kind: "edit",
          status: "done",
          path,
          why: whyText,
          editPath: path,
          diff,
          review,
        });
        recordStep({
          stepId,
          editPath: path,
          diff,
          review,
          decision: auto ? "auto" : "confirm",
          status: "done",
          endedAt: Date.now(),
          why: whyText,
        });
        return { ok: true, path, created: !existed, added: diff.added, removed: diff.removed };
      },
    });

    const task = {
      taskId,
      settled: false,
      /** 当前 AI 会话 id（异步赋值后可读）。 */
      get sessionId() {
        return aiSession;
      },
      /** 这条任务在哪个终端 PTY 里执行（targetSessionId）。 */
      get terminalId() {
        return targetSessionId;
      },
      /** 0.4.0 需求 7：换出口（重连后由新 socket 接管输出流）。 */
      setSender(fn) {
        if (typeof fn === "function") emitTo = fn;
      },
      /** 重连后的状态快照（前端靠它恢复视图）。 */
      state() {
        return {
          type: "agent.state",
          requestId,
          taskId,
          sessionId: aiSession || "",
          status: taskPending.size > 0 ? "awaiting" : "running",
          round,
          steps: stepCount,
          startedAt,
          streaming: streamedTail,
          pendingApprovals: [...taskPending].map((id) => pending.get(id)?.frame).filter(Boolean),
        };
      },
      stop({ reason } = {}) {
        if (settled) return;
        stopped = true;
        for (const approvalId of [...taskPending]) {
          const item = pending.get(approvalId);
          if (!item) continue;
          pending.delete(approvalId);
          taskPending.delete(approvalId);
          if (item.timer) clearTimeout(item.timer);
          item.resolve({ approved: false, aborted: true });
        }
        try {
          controller.abort();
        } catch {
          // 忽略。
        }
        if (!settled) {
          // 0.4.0 需求 7：断线不再走 stop，只剩用户停止与服务关闭两种。
          finish({ text: "任务已停止。", stopped: true });
        }
      },
    };

    function cleanupPending() {
      for (const approvalId of [...taskPending]) {
        const item = pending.get(approvalId);
        if (!item) continue;
        pending.delete(approvalId);
        taskPending.delete(approvalId);
        if (item.timer) clearTimeout(item.timer);
        item.resolve({ approved: false, aborted: true });
      }
    }

    function releaseBusy() {
      if (sessions && aiSession) sessions.markBusy(aiSession, false);
    }

    /** 任务收尾时的落盘：等既有链 → 追加助手消息 → （停止时）标状态。 */
    function persistFinish(finalText, wasStopped) {
      if (!sessions || !aiSession) return Promise.resolve(null);
      return chainPersist(aiSession, async () => {
        await safe(
          sessions.appendMessage(aiSession, {
            role: "assistant",
            text: finalText,
            round,
            at: Date.now(),
          }),
          "AI_SESSION_APPEND_FAILED",
        );
        if (wasStopped === true) {
          await safe(sessions.setStatus(aiSession, "stopped"), "AI_SESSION_STATUS_FAILED");
        }
        return null;
      });
    }

    function finish({ text, stopped: wasStopped }) {
      if (settled) return;
      settled = true;
      task.settled = true;
      cleanupPending();
      if (socket && bySocket.get(socket) === task) bySocket.delete(socket);
      if (aiSession && byAiSession.get(aiSession) === task) byAiSession.delete(aiSession);
      if (targetSessionId && byTerminal.get(targetSessionId) === task) byTerminal.delete(targetSessionId);
      const finalText = typeof text === "string" ? text : "";
      // 会话保持 open；被停止的标「已停止」（AC12）。
      // **落盘先完成再发 done**：done 是「这一轮已经落盘」的信号，前端收到它就能
      // 安全追问/切会话读历史；先发 done 再异步写盘会让紧接着的追问读到旧文件
      // （实测：并行跑全量时第二轮的历史里少第一轮的工具输出）。
      releaseBusy();
      const emitDone = () => {
        emit({
          type: "agent.done",
          requestId,
          taskId,
          text: finalText,
          steps: stepCount,
          stopped: wasStopped === true,
          durationMs: Date.now() - startedAt,
          // 0.5.0 需求 2.3：这一轮是第几轮 —— 前端不要自己猜（猜错就是“回复落到错的轮次”）。
          round,
        });
        log({
          level: "info",
          code: "AGENT_DONE",
          msg: "agent task finished",
          taskId,
          sessionId: aiSession || null,
          round,
          steps: stepCount,
          stopped: wasStopped === true,
          durationMs: Date.now() - startedAt,
        });
      };
      const persisted = persistFinish(finalText, wasStopped === true);
      if (persisted && typeof persisted.then === "function") persisted.then(emitDone, emitDone);
      else emitDone();
    }

    function fail({ code, userText }) {
      if (settled) return;
      settled = true;
      task.settled = true;
      cleanupPending();
      if (socket && bySocket.get(socket) === task) bySocket.delete(socket);
      if (aiSession && byAiSession.get(aiSession) === task) byAiSession.delete(aiSession);
      if (targetSessionId && byTerminal.get(targetSessionId) === task) byTerminal.delete(targetSessionId);
      releaseBusy();
      emit({ type: "agent.error", requestId, taskId, code, userText, round });
      // 任务结束必须发且只发一次 done 或 error（PROTOCOL 6.8 第 6 点）。
      log({
        level: "warn",
        code,
        msg: "agent task failed",
        taskId,
        sessionId: aiSession || null,
        round,
        steps: stepCount,
        durationMs: Date.now() - startedAt,
      });
    }

    if (socket) bySocket.set(socket, task);
    if (targetSessionId) byTerminal.set(targetSessionId, task);

    const system = buildAgentSystemPrompt(effectiveConfig);

    (async () => {
      // 1. 先解析服务端会话（多轮的关键）。
      const resolved = await resolveSession({ aiSessionId, terminal });
      aiSession = resolved.id;
      round = resolved.round;
      if (aiSession) byAiSession.set(aiSession, task);
      if (sessions && aiSession) sessions.markBusy(aiSession, true);

      // 0.4.0 需求 8：跨终端改绑过就记一条，并在 agent.start 帧里告诉前端
      // 「这一轮不再是你点的那条会话」（只有这一帧带 reboundFrom，其它帧形状不变）。
      const reboundFrom = typeof resolved.reboundFrom === "string" && resolved.reboundFrom.length > 0
        ? resolved.reboundFrom
        : null;
      if (reboundFrom) {
        log({
          level: "info",
          code: "AGENT_SESSION_REBOUND",
          msg: "agent task rebound to the target terminal's own ai session",
          taskId,
          aiSessionId: aiSession || null,
          reboundFrom: reboundFrom.slice(0, 12),
          targetTerminalId: terminal && typeof terminal.id === "string" ? terminal.id.slice(0, 12) : null,
        });
      }

      if (!sessions || !aiSession) {
        // 没有会话存储（老测试 / 降级）：保持「一问一跑」的单轮行为。
        emit({
          type: "agent.start",
          requestId,
          taskId,
          model: chosenModel,
          targetSessionId,
          ...(reboundFrom ? { reboundFrom } : {}),
        });
      } else {
        // 等上一轮的落盘链落地，否则本轮看不到上一轮的工具输出（AC1）。
        await waitPersisted(aiSession);
        await safe(
          sessions.appendMessage(aiSession, { role: "user", text: question, round, at: Date.now() }),
          "AI_SESSION_APPEND_FAILED",
        );
        emit({
          type: "agent.start",
          requestId,
          taskId,
          model: chosenModel,
          targetSessionId,
          sessionTitle: resolved.title || "",
          round,
          ...(reboundFrom ? { reboundFrom } : {}),
        });
      }

      // 2. 历史 + 本轮消息。
      let history = [];
      if (sessions && aiSession) {
        await waitPersisted(aiSession);
        const fresh = await safe(sessions.getSession(aiSession), "AI_SESSION_READ_FAILED");
        history = buildHistoryMessages(fresh);
        // TASK-FIX17-J：审阅用的是**未裁剪**的这份（含本轮用户原话）。
        // 对话会话的前缀形状不变：仍然 [...history, 本轮富文本消息]，只追加不改写。
        taskHistory = history;
        // 最后一轮（本轮）刚写的用户消息与 firstMessage 重复 → 去掉，避免同一句出现两次。
        const last = history[history.length - 1];
        if (last && last.role === "user" && typeof question === "string" && last.content.trim() === question.trim()) {
          history.pop();
        }
      }
      const messages = [...history, { role: "user", content: firstMessage }];

      try {
        let finalText = "";
        let reasoning = "";
        let streamed = "";
        // TASK-FIX17-L4 R3：用户选的推理强度（config.conversationReasoning）。
        // 空 → 返回 null → `reasoningProviderOptions` 是空对象，请求体里**不出现**
        // `providerOptions`（更不能出现 `reasoning_effort: null`）。
        // 模型不支持 → resolveReasoningEffort 内部记 REASONING_SKIPPED 并返回 null。
        const reasoningEffort = await resolveReasoningEffort({
          level: effectiveConfig.conversationReasoning,
          modelId: chosenModel,
          // 其它 agent 日志都带 taskId；降级那条也要能对到具体任务。
          log: (entry) => log({ ...entry, taskId }),
          where: "agent",
        });
        const reasoningProviderOptions = reasoningEffort
          ? { providerOptions: { openaiCompatible: { reasoningEffort } } }
          : {};
        if (injectedStream) {
          const result = await injectedStream({
            model: providerFor(gatewayBaseUrl())(chosenModel),
            system,
            tools: { run_command: runCommandTool, edit_file: editFileTool },
            stopWhen: stepCountIs(MAX_STEPS),
            abortSignal: controller.signal,
            messages,
            ...reasoningProviderOptions,
          });
          finalText = result && typeof result.text === "string" ? result.text : "";
          reasoning = extractReasoning(result);
        } else {
          const stream = streamText({
            model: providerFor(gatewayBaseUrl())(chosenModel),
            system,
            tools: { run_command: runCommandTool, edit_file: editFileTool },
            stopWhen: stepCountIs(MAX_STEPS),
            abortSignal: controller.signal,
            messages,
            ...reasoningProviderOptions,
            // 中止时的内部 Promise 拒绝不让它变成 unhandledRejection（否则会崩进程）。
            onError: ({ error }) => {
              log({
                level: "warn",
                code: "AGENT_STREAM_ERROR",
                msg: "agent stream reported an error",
                taskId,
                reason: error && error.name ? error.name : "error",
              });
            },
          });
          // 逐字把文本推给前端（AC13 加分项）；工具与审批仍在 execute 内部走。
          try {
            for await (const delta of stream.textStream) {
              if (settled || stopped) break;
              if (typeof delta !== "string" || delta.length === 0) continue;
              streamed += delta;
              // 0.4.0 需求 7：尾巴同步累积，重连后 state().streaming 直接回放。
              streamedTail = (streamedTail + delta).slice(-1200);
              emit({ type: "agent.text", requestId, taskId, text: delta, round });
            }
          } catch {
            // 流中断时仍有 stream.text 兜底。
          }
          // **不要展开这个流对象**：`{...stream}` 会触发全部 getter（steps / warnings /
          // reasoning / sources / toolCalls …），每个都建一个 Promise，中止时集体变成
          // unhandledRejection，实测会把 node 进程打崩。只取我们需要的那两个。
          try {
            if (!settled && !stopped) finalText = await stream.text;
          } catch {
            finalText = "";
          }
          try {
            const steps = await stream.steps;
            reasoning = extractReasoning({ steps });
          } catch {
            reasoning = "";
          }
        }
        if (settled) return;
        const finalTextRaw = typeof finalText === "string" ? finalText : "";
        if (reasoning) {
          emit({ type: "agent.reasoning", requestId, taskId, text: reasoning, round });
          if (sessions && aiSession) {
            // 思考过程跟着本轮的用户消息一起落盘（前端切回来还能展开）。
            void safe(
              sessions.appendMessage(aiSession, {
                role: "tool",
                text: "",
                reasoning,
                round,
                at: Date.now(),
              }),
              "AI_SESSION_APPEND_FAILED",
            );
          }
        }
        const text =
          finalTextRaw.trim().length > 0
            ? finalTextRaw
            : streamed.trim().length > 0
              ? streamed
              : stepCount > 0
                ? "命令都跑完了，但没有拿到文字总结。"
                : "没有拿到结果。";
        finish({ text, stopped });
      } catch (err) {
        if (settled) return;
        if (stopped || (err && (err.name === "AbortError" || err.code === "ABORT_ERR"))) {
          finish({ text: "任务已停止。", stopped: true });
          return;
        }
        const message = err && err.message ? String(err.message) : String(err);
        const isUnsupported = /EXEC_UNSUPPORTED/.test(message);
        fail({
          code: isUnsupported ? "EXEC_UNSUPPORTED" : "AGENT_FAILED",
          userText: isUnsupported
            ? "这个终端不支持自动执行，我把命令列出来给你自己运行。"
            : "AI 执行任务时出错了，可以重试，或手动在终端里操作。",
        });
        log({ level: "error", code: "AGENT_FAILED", msg: "agent generation failed", taskId, sessionId: aiSession || null });
      }
    })();

    return task;
  }

  return {
    start,
    resolveApproval,
    stopAll,
    taskForSocket,
    attach,
    taskForSession,
    taskForTerminal,
    // 仅供测试
    pendingCount: () => pending.size,
    decide,
  };
}

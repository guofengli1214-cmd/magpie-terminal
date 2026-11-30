// AI 会话存储（TASK-V4-H §5.1）。
//
// 一个会话一个文件：`stateDir()/ai-sessions/<id>.json`。
// - 目录 700、文件 600（与 config.json 同一套权限，会话里有用户问过的内容）。
// - 原子写：`.tmp` + rename（写一半断电不会留下半个 JSON）。
// - 同一会话的读-改-写走**写链**（按 id 串行），两个请求不会交错覆盖。
//
// 上限（卡片 §5.1）：
// - 单会话 messages ≤ 200 条、文件 ≤ 512 KB：超了从最旧的轮次裁剪，
//   保留最近 40 条，并在 `trimNote` 里写明（总结里能读到，不是静默丢数据）。
// - 会话总数 ≤ 100：超了删最久未更新且非当前的那一个。
//
// 路径用 `stateDir()` 现算（不是模块级常量）：测试通过
// `MAGPIE_TERMINAL_CONFIG_PATH` 指到临时目录时，ai-sessions/ 也跟着走。
// 会话文件绝不进仓库（`stateDir()` 在 ~/.config/magpie-terminal/）。

import crypto from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { stateDir } from "../config/store.mjs";

/** 会话目录名（在 stateDir 下）。 */
export const SESSIONS_DIR_NAME = "ai-sessions";

/** 单会话消息条数上限。 */
export const MAX_MESSAGES = 200;
/** 单会话文件字节上限。 */
export const MAX_SESSION_BYTES = 512 * 1024;
/** 裁剪时保留的最近消息条数。 */
export const TRIM_KEEP_MESSAGES = 40;
/** 单条消息正文上限（超了截断，否则 40 条也塞不满 512KB 的账）。 */
export const MESSAGE_TEXT_MAX = 4000;
/** 会话总数上限。 */
export const MAX_SESSIONS = 100;
/** 标题长度上限（重命名与自动取标题共用）。 */
export const TITLE_MAX = 80;
/** 自动标题取首条用户消息的前 N 个字。 */
export const TITLE_HEAD_CHARS = 24;

/** 合法的消息角色。 */
const ROLES = new Set(["user", "assistant", "tool"]);

/** 当前生效的会话目录。 */
export function sessionsDir() {
  return path.join(stateDir(), SESSIONS_DIR_NAME);
}

/** 生成 `s-1a2b3c` 形式的会话 id。 */
function newSessionId() {
  return `s-${crypto.randomBytes(4).toString("hex")}`;
}

function text(value, fallback = "") {
  return typeof value === "string" ? value : fallback;
}

/** 标题：去空白、压成一行、截到 TITLE_MAX。 */
export function normalizeTitle(value) {
  const flat = text(value).replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return flat.length > TITLE_MAX ? flat.slice(0, TITLE_MAX) : flat;
}

/** 自动标题：首条用户消息前 24 字（卡片 §3 非目标：不做语义标题）。 */
export function titleFromQuestion(question) {
  const flat = text(question).replace(/\s+/g, " ").trim();
  if (!flat) return "新会话";
  return flat.length > TITLE_HEAD_CHARS ? `${flat.slice(0, TITLE_HEAD_CHARS)}…` : flat;
}

/** 会话摘要（列表用，不含全文）。 */
export function summarize(session, currentId) {
  const messages = Array.isArray(session.messages) ? session.messages : [];
  return {
    id: session.id,
    title: session.title,
    updatedAt: session.updatedAt,
    createdAt: session.createdAt,
    terminalId: session.terminalId,
    terminalKind: session.terminalKind,
    shell: session.shell,
    hostId: session.hostId,
    hostName: session.hostName,
    hostAddr: session.hostAddr,
    status: session.status,
    messageCount: messages.length,
    // 0.5.0 需求 2.3：前面的消息被裁掉了多少轮 —— 前端的轮次要用它偏移。
    roundOffset: Number(session.roundOffset) >= 0 ? Math.floor(Number(session.roundOffset)) : 0,
    current: Boolean(currentId) && session.id === currentId,
  };
}

/** 把磁盘上的对象补成完整形状（旧文件缺字段也不崩）。 */
function normalizeSession(raw, id) {
  const source = raw && typeof raw === "object" ? raw : {};
  const now = Date.now();
  const messages = Array.isArray(source.messages)
    ? source.messages
        .filter((item) => item && typeof item === "object" && ROLES.has(item.role))
        .map((item, index) => ({
          role: item.role,
          text: text(item.text),
          at: Number.isFinite(item.at) ? item.at : now,
          reasoning: typeof item.reasoning === "string" && item.reasoning.length > 0 ? item.reasoning : null,
          round: Number.isFinite(item.round) ? item.round : index + 1,
        }))
    : [];
  const steps = Array.isArray(source.steps)
    ? source.steps
        .filter((item) => item && typeof item === "object" && typeof item.stepId === "string")
        .map((item, index) => ({
          stepId: item.stepId,
          command: text(item.command),
          decision: item.decision === "confirm" ? "confirm" : "auto",
          status: text(item.status, "pending"),
          output: text(item.output),
          startedAt: Number.isFinite(item.startedAt) ? item.startedAt : now,
          endedAt: Number.isFinite(item.endedAt) ? item.endedAt : null,
          round: Number.isFinite(item.round) ? item.round : index + 1,
          // 0.4.0 需求 8：改文件的步骤额外带这三样（旧会话文件里没有 → null / ""）。
          diff: item.diff && typeof item.diff === "object" ? item.diff : null,
          editPath: text(item.editPath),
          review: item.review && typeof item.review === "object" ? item.review : null,
          // 0.4.0 b10fix：这三样以前在 normalize 里被丢掉，重开会话后历史步骤
          // 就再也答不出「AI 为什么跑这条」「命令成功了吗」。旧文件没有 → "" / null。
          why: text(item.why),
          exitCode: Number.isFinite(item.exitCode) ? item.exitCode : null,
          durationMs: Number.isFinite(item.durationMs) ? item.durationMs : null,
        }))
    : [];
  return {
    id: typeof source.id === "string" && source.id.length > 0 ? source.id : id,
    title: normalizeTitle(source.title) || "新会话",
    createdAt: Number.isFinite(source.createdAt) ? source.createdAt : now,
    updatedAt: Number.isFinite(source.updatedAt) ? source.updatedAt : now,
    terminalId: text(source.terminalId),
    terminalKind: source.terminalKind === "remote" ? "remote" : "local",
    shell: text(source.shell),
    hostId: typeof source.hostId === "string" && source.hostId.length > 0 ? source.hostId : null,
    hostName: typeof source.hostName === "string" && source.hostName.length > 0 ? source.hostName : null,
    hostAddr: typeof source.hostAddr === "string" && source.hostAddr.length > 0 ? source.hostAddr : null,
    messages,
    steps,
    status: source.status === "stopped" ? "stopped" : "open",
    // 0.5.0 需求 2.3：被裁剪掉的轮次从哪开始。旧文件没这个字段 → 0。
    roundOffset: Number(source.roundOffset) >= 0 ? Math.floor(Number(source.roundOffset)) : 0,
    trimNote: typeof source.trimNote === "string" && source.trimNote.length > 0 ? source.trimNote : null,
  };
}

/** 文件字节数（用于 512 KB 判定）。 */
function byteLength(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** 单步 diff 的体积上限（落盘前护栏，见 upsertStep）。 */
export const STEP_DIFF_MAX_BYTES = 64 * 1024;
/** 超限时保留的 hunks 条数。 */
export const STEP_DIFF_KEEP_HUNKS = 200;

/**
 * 把一份 diff 收到 64 KB 以内（0.4.0 需求 8）。
 *
 * 大文件的 diff 可能几百 KB，直接写进会话文件会撞单会话 512 KB 上限、
 * 把同一会话里的对话一起裁掉。所以超限时只留 hunks 前 200 条并置 truncated。
 * 不传 diff / 传非对象 → null（旧步骤与命令步骤都是 null）。
 */
function fitDiff(value) {
  if (!value || typeof value !== "object") return null;
  let size = 0;
  try {
    size = JSON.stringify(value).length;
  } catch {
    return null;
  }
  if (size <= STEP_DIFF_MAX_BYTES) return value;
  const hunks = Array.isArray(value.hunks) ? value.hunks.slice(0, STEP_DIFF_KEEP_HUNKS) : [];
  return {
    ...value,
    hunks,
    truncated: true,
  };
}

/**
 * 裁剪到上限：先砍最旧的消息（保留最近 40 条），再砍步骤输出与最旧的步骤。
 * 返回是否真的裁过。
 */
export function trimSession(session) {
  let trimmed = false;
  const messages = Array.isArray(session.messages) ? session.messages : [];
  // 0.5.0 需求 2.3：记下被裁掉的最小轮次 —— 前端拿到的是「剩下的轮次」，
  // 没有这个偏移就会把第 30 轮显示成第 1 轮。
  let minDroppedRound = null;
  const noteDropped = (dropped) => {
    for (const item of dropped) {
      const value = Number(item && item.round);
      if (!Number.isFinite(value) || value <= 0) continue;
      if (minDroppedRound === null || value < minDroppedRound) minDroppedRound = value;
    }
  };
  if (messages.length > MAX_MESSAGES) {
    const dropped = messages.slice(0, messages.length - TRIM_KEEP_MESSAGES);
    noteDropped(dropped);
    session.messages = messages.slice(messages.length - TRIM_KEEP_MESSAGES);
    trimmed = true;
  }
  if (trimmed || byteLength(session) > MAX_SESSION_BYTES) {
    if (session.messages.length > TRIM_KEEP_MESSAGES) {
      noteDropped(session.messages.slice(0, session.messages.length - TRIM_KEEP_MESSAGES));
      session.messages = session.messages.slice(session.messages.length - TRIM_KEEP_MESSAGES);
      trimmed = true;
    }
    // 单条超长消息（贴进来一整个日志）先截断：不截的话 40 条也塞不进 512KB。
    for (const message of session.messages) {
      if (typeof message.text === "string" && message.text.length > MESSAGE_TEXT_MAX) {
        message.text = `${message.text.slice(0, MESSAGE_TEXT_MAX)}…（已截断）`;
        trimmed = true;
      }
      if (typeof message.reasoning === "string" && message.reasoning.length > MESSAGE_TEXT_MAX) {
        message.reasoning = `${message.reasoning.slice(0, MESSAGE_TEXT_MAX)}…（已截断）`;
        trimmed = true;
      }
    }
    // 步骤输出逐条收到 800 字符，仍超就只留最近 100 步。
    for (const step of session.steps) {
      if (typeof step.output === "string" && step.output.length > 800) {
        step.output = `${step.output.slice(0, 800)}…`;
        trimmed = true;
      }
    }
    if (session.steps.length > 100) {
      session.steps = session.steps.slice(session.steps.length - 100);
      trimmed = true;
    }
    // 还超就从最旧的开始丢（至少留 1 条，不然会话看起来是空的）。
    while (byteLength(session) > MAX_SESSION_BYTES && session.messages.length > 1) {
      noteDropped(session.messages.slice(0, 1));
      session.messages.shift();
      trimmed = true;
    }
  }
  if (minDroppedRound !== null) {
    // 被裁掉的最小轮次 - 1 = 剩下的对话前面一共少了几轮。只增不减：
    // 同一会话被裁多次时取最大的那个偏移，不能把已记录的偏移改小。
    session.roundOffset = Math.max(Number(session.roundOffset) || 0, minDroppedRound - 1);
  }
  if (trimmed) {
    session.trimNote = `更早的对话已裁剪，只保留最近 ${TRIM_KEEP_MESSAGES} 条消息（文件上限 ${Math.round(
      MAX_SESSION_BYTES / 1024,
    )} KB）。`;
  }
  return trimmed;
}

/**
 * 创建会话存储。
 *
 * @param {object} [opts]
 * @param {string} [opts.dir] 覆盖目录（默认 sessionsDir()，测试用）
 * @param {(entry:object)=>void} [opts.log]
 * @param {()=>number} [opts.now] 仅供测试
 */
export function createSessionStore(opts = {}) {
  const log = typeof opts.log === "function" ? opts.log : () => {};
  const dirOverride = typeof opts.dir === "string" && opts.dir.length > 0 ? opts.dir : null;
  const now = typeof opts.now === "function" ? opts.now : () => Date.now();

  /** id -> Promise（写链，同一会话的读-改-写串行）。 */
  const chains = new Map();
  /** id -> true（正在跑的会话，删除时拒绝）。 */
  const busy = new Set();

  function dir() {
    return dirOverride || sessionsDir();
  }

  function fileOf(id) {
    return path.join(dir(), `${id}.json`);
  }

  async function ensureDir() {
    await mkdir(dir(), { recursive: true, mode: 0o700 });
  }

  /** 原子写：目录 700 → 临时文件 600 → rename。 */
  async function writeAtomic(target, value) {
    await ensureDir();
    const body = `${JSON.stringify(value, null, 2)}\n`;
    const tmp = `${target}.tmp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
    await writeFile(tmp, body, { encoding: "utf8", mode: 0o600 });
    // Windows 上两个 rename 撞同一目标会拿到 EPERM（目标被另一个句柄占着），
    // 这是暂时状态（实测几十毫秒即消退），不能当成写失败丢掉用户数据。
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(tmp, target);
        return;
      } catch (err) {
        const retriable =
          process.platform === "win32" && attempt < 12 && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES");
        if (!retriable) {
          await rm(tmp, { force: true });
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 15 + attempt * 10));
      }
    }
  }

  /** 同一会话串行（不同会话互不阻塞）。 */
  function withLock(id, fn) {
    const previous = chains.get(id) || Promise.resolve();
    const next = previous.then(fn, fn);
    // 链尾吞掉异常，避免一次失败把后续写全钉死。
    chains.set(
      id,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  /** 从磁盘读一个会话（不加锁，调用方决定）。 */
  async function readSession(id) {
    if (typeof id !== "string" || id.length === 0) return null;
    // 目录穿越防护：id 必须是 [A-Za-z0-9_-]。
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
    let raw;
    try {
      raw = await readFile(fileOf(id), "utf8");
    } catch {
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      log({ level: "warn", code: "SESSION_CORRUPT", msg: "ai session file is not json", sessionId: id });
      return null;
    }
    return normalizeSession(parsed, id);
  }

  /** 读-改-写：fn(session) 返回新 session 或假值表示不写。 */
  async function mutate(id, fn) {
    return withLock(id, async () => {
      const session = await readSession(id);
      if (!session) return null;
      const next = await fn(session);
      if (!next) return session;
      trimSession(next);
      next.updatedAt = now();
      await writeAtomic(fileOf(id), next);
      return next;
    });
  }

  /**
   * 建会话（不预建空记录是 UI 的事；这里被调用就一定落盘）。
   * @param {object} meta
   */
  async function createSession(meta = {}) {
    const createdAt = now();
    const session = normalizeSession(
      {
        id: newSessionId(),
        title: normalizeTitle(meta.title) || "新会话",
        createdAt,
        updatedAt: createdAt,
        terminalId: text(meta.terminalId),
        terminalKind: meta.terminalKind === "remote" ? "remote" : "local",
        shell: text(meta.shell),
        hostId: typeof meta.hostId === "string" && meta.hostId.length > 0 ? meta.hostId : null,
        hostName: typeof meta.hostName === "string" && meta.hostName.length > 0 ? meta.hostName : null,
        hostAddr: typeof meta.hostAddr === "string" && meta.hostAddr.length > 0 ? meta.hostAddr : null,
        messages: [],
        steps: [],
        status: "open",
      },
      "s-unknown",
    );
    await writeAtomic(fileOf(session.id), session);
    await prune({ keep: [session.id, text(meta.keepId)] });
    log({
      level: "info",
      code: "AI_SESSION_CREATED",
      msg: "ai session created",
      sessionId: session.id,
      terminalId: session.terminalId,
    });
    return session;
  }

  /** 会话总数 ≤ MAX_SESSIONS：删最久未更新的（keep 里的不动）。 */
  async function prune({ keep = [] } = {}) {
    const guard = new Set(keep.filter((id) => typeof id === "string" && id.length > 0));
    let entries;
    try {
      entries = await readdir(dir(), { withFileTypes: true });
    } catch {
      return 0;
    }
    const files = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => entry.name);
    if (files.length <= MAX_SESSIONS) return 0;
    const metas = [];
    for (const name of files) {
      const id = name.slice(0, -".json".length);
      if (guard.has(id)) continue;
      let info;
      try {
        info = await stat(path.join(dir(), name));
      } catch {
        continue;
      }
      metas.push({ id, updatedAt: info.mtimeMs });
    }
    metas.sort((a, b) => a.updatedAt - b.updatedAt);
    let removed = 0;
    let excess = files.length - MAX_SESSIONS;
    for (const meta of metas) {
      if (excess <= 0) break;
      try {
        await rm(fileOf(meta.id), { force: true });
        removed += 1;
        excess -= 1;
      } catch {
        // 忽略：下一个。
      }
    }
    if (removed > 0) {
      log({ level: "info", code: "AI_SESSION_PRUNED", msg: "oldest ai sessions removed", removed });
    }
    return removed;
  }

  /** 摘要列表（不返回全文）。按 updatedAt 倒序。 */
  async function listSessions({ currentId = null } = {}) {
    let entries;
    try {
      entries = await readdir(dir(), { withFileTypes: true });
    } catch {
      return [];
    }
    const ids = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => entry.name.slice(0, -".json".length));
    const sessions = [];
    for (const id of ids) {
      const session = await readSession(id);
      if (session) sessions.push(session);
    }
    sessions.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1));
    return sessions.map((session) => summarize(session, currentId));
  }

  /** 全文（含 steps）。 */
  async function getSession(id) {
    return readSession(id);
  }

  /**
   * 该终端最近的**可用**会话（没有返回 null）。
   *
   * 0.4.0 需求 8：同一终端可能有多条会话（用户点过「新会话」）。
   * 优先接回仍然 open 的那条最近会话；整组都 stopped 时才接最近的一条
   * （让用户能接着问，而不是给他一条已经收尾的旧会话）。
   */
  async function findByTerminal(terminalId) {
    if (typeof terminalId !== "string" || terminalId.length === 0) return null;
    const list = await listSessions({});
    const hits = list.filter((item) => item.terminalId === terminalId);
    if (hits.length === 0) return null;
    const open = hits.filter((item) => item.status !== "stopped");
    return readSession((open.length > 0 ? open : hits)[0].id);
  }

  /** 该终端的所有会话摘要（按 updatedAt 降序），供前端切换终端时挑会话。 */
  async function listByTerminal(terminalId) {
    if (typeof terminalId !== "string" || terminalId.length === 0) return [];
    const list = await listSessions({});
    return list.filter((item) => item.terminalId === terminalId);
  }

  /** 这条会话绑在哪个终端上（没有会话或读失败 → null）。 */
  async function terminalOf(sessionId) {
    if (typeof sessionId !== "string" || sessionId.length === 0) return null;
    const session = await readSession(sessionId);
    return session && typeof session.terminalId === "string" && session.terminalId.length > 0
      ? session.terminalId
      : null;
  }

  /**
   * 追加一条消息。首条用户消息会把标题从「新会话」换成问题摘要。
   * @param {string} id
   * @param {{role:"user"|"assistant"|"tool", text:string, reasoning?:string|null, round?:number, at?:number}} message
   */
  async function appendMessage(id, message) {
    const input = message && typeof message === "object" ? message : {};
    const role = ROLES.has(input.role) ? input.role : "tool";
    return mutate(id, (session) => {
      const at = Number.isFinite(input.at) ? input.at : now();
      // 0.5.0 需求 2.3：裁剪过的会话前面已经少了几轮（roundOffset），
      // 默认轮次要从那个偏移接着数，否则重开裁剪过的会话又重新从第 1 轮说起。
      const offset = Number(session.roundOffset) >= 0 ? Math.floor(Number(session.roundOffset)) : 0;
      const round = Number.isFinite(input.round)
        ? input.round
        : session.messages.filter((item) => item.role === "user").length + (role === "user" ? 1 : 0) + offset;
      session.messages.push({
        role,
        text: text(input.text),
        at,
        reasoning:
          typeof input.reasoning === "string" && input.reasoning.length > 0 ? input.reasoning : null,
        round: round > 0 ? round : 1,
      });
      if (role === "user" && (session.title === "新会话" || session.title === "")) {
        session.title = titleFromQuestion(input.text);
      }
      return session;
    });
  }

  /**
   * 按 stepId upsert 一步（agent.step 的多次推送只留一条）。
   *
   * 可选字段里 `diff` / `editPath` / `review` 是 0.4.0 需求 8 加的（改文件）：
   * - `diff`：`lineDiff()` 的返回（hunks / added / removed / truncated），确认卡与气泡共用；
   * - `editPath`：被改的那个文件的完整路径（命令步骤没有这个字段）；
   * - `review`：本步的审阅结论（decision / reason / risk / …），自动放行也必须有 reason。
   *
   * @param {string} id
   * @param {{stepId:string, command?:string, decision?:"auto"|"confirm", status?:string,
   *          output?:string, startedAt?:number, endedAt?:number|null, round?:number,
   *          diff?:object|null, editPath?:string, review?:object|null,
   *          why?:string, exitCode?:number, durationMs?:number}} step
   */
  async function upsertStep(id, step) {
    const input = step && typeof step === "object" ? step : {};
    if (typeof input.stepId !== "string" || input.stepId.length === 0) return null;
    // 体积护栏：一整个 diff 不能无上限地写进会话文件（单会话上限 512 KB）。
    const diff = fitDiff(input.diff);
    const editPath = text(input.editPath);
    const review = input.review && typeof input.review === "object" ? input.review : null;
    return mutate(id, (session) => {
      const existing = session.steps.find((item) => item.stepId === input.stepId);
      if (existing) {
        if (typeof input.command === "string") existing.command = input.command;
        if (input.decision === "auto" || input.decision === "confirm") existing.decision = input.decision;
        if (typeof input.status === "string") existing.status = input.status;
        if (typeof input.output === "string") existing.output = input.output;
        if (Number.isFinite(input.endedAt)) existing.endedAt = input.endedAt;
        if (Number.isFinite(input.round)) existing.round = input.round;
        if (diff) existing.diff = diff;
        if (typeof input.editPath === "string") existing.editPath = editPath;
        if (review) existing.review = review;
        // 0.4.0 b10fix：为什么跑这条 / 退出码 / 耗时也要能更新（缺字段的老调用方不覆盖）。
        if (typeof input.why === "string") existing.why = input.why;
        if (Number.isFinite(input.exitCode)) existing.exitCode = input.exitCode;
        if (Number.isFinite(input.durationMs)) existing.durationMs = input.durationMs;
        return session;
      }
      session.steps.push({
        stepId: input.stepId,
        command: text(input.command),
        decision: input.decision === "confirm" ? "confirm" : "auto",
        status: text(input.status, "pending"),
        output: text(input.output),
        startedAt: Number.isFinite(input.startedAt) ? input.startedAt : now(),
        endedAt: Number.isFinite(input.endedAt) ? input.endedAt : null,
        round: Number.isFinite(input.round) ? input.round : 1,
        diff,
        editPath,
        review,
        // 0.4.0 b10fix：新建那一次同样要把这三样写进去。
        why: text(input.why),
        exitCode: Number.isFinite(input.exitCode) ? input.exitCode : null,
        durationMs: Number.isFinite(input.durationMs) ? input.durationMs : null,
      });
      return session;
    });
  }

  /** 重命名（≤ TITLE_MAX）。 */
  async function renameSession(id, title) {
    const next = normalizeTitle(title);
    if (!next) return null;
    return mutate(id, (session) => {
      session.title = next;
      return session;
    });
  }

  /** 会话状态：open / stopped（AC12 的「已停止」）。 */
  async function setStatus(id, status) {
    const next = status === "stopped" ? "stopped" : "open";
    return mutate(id, (session) => {
      session.status = next;
      return session;
    });
  }

  /**
   * 收尾一条「进程重启后没人跑」的会话（0.5.0 需求 2.2）。
   *
   * 为什么要一个 store 内部入口而不是外面 setStatus + 自己拼文件：
   * `status` 与 `trimNote` 必须**在同一次原子写**里落地（写链内部做），
   * 外面拼路径又得开一个写链，两个写链交错就能把状态改回去。
   *
   * @param {string} id
   * @param {string} note 追加到 `trimNote` 尾部的说明（不覆盖原有内容）
   * @returns {Promise<{ok:boolean, changed:boolean}>}
   */
  async function closeOrphan(id, note) {
    const extra = typeof note === "string" && note.trim().length > 0 ? note.trim() : "";
    const updated = await mutate(id, (session) => {
      const wasOpen = session.status !== "stopped";
      session.status = "stopped";
      if (extra.length > 0) {
        const previous = typeof session.trimNote === "string" ? session.trimNote.trim() : "";
        session.trimNote = previous.length > 0 ? (previous.includes(extra) ? previous : `${previous} ${extra}`) : extra;
      }
      return wasOpen || extra.length > 0 ? session : null;
    });
    return { ok: Boolean(updated), changed: Boolean(updated) };
  }

  /**
   * 删除。正在跑的会话拒绝（409 SESSION_BUSY，卡片 §5.4）。
   * @returns {Promise<{ok:boolean, code?:string, userText?:string}>}
   */
  async function deleteSession(id) {
    if (busy.has(id)) {
      return { ok: false, code: "SESSION_BUSY", userText: "这个会话还在跑，先停掉再删。" };
    }
    return withLock(id, async () => {
      if (busy.has(id)) {
        return { ok: false, code: "SESSION_BUSY", userText: "这个会话还在跑，先停掉再删。" };
      }
      const session = await readSession(id);
      if (!session) return { ok: false, code: "SESSION_NOT_FOUND", userText: "没有这个会话。" };
      await rm(fileOf(id), { force: true });
      log({ level: "info", code: "AI_SESSION_DELETED", msg: "ai session deleted", sessionId: id });
      return { ok: true };
    });
  }

  /** 标记 / 解除「正在跑」（删除时拒绝）。 */
  function markBusy(id, value) {
    if (typeof id !== "string" || id.length === 0) return;
    if (value) busy.add(id);
    else busy.delete(id);
  }

  function isBusy(id) {
    return busy.has(id);
  }

  /** 仅供测试：等所有写链落盘。 */
  async function flush() {
    await Promise.all([...chains.values()]);
  }

  return {
    dir,
    createSession,
    listSessions,
    getSession,
    findByTerminal,
    listByTerminal,
    terminalOf,
    appendMessage,
    upsertStep,
    renameSession,
    setStatus,
    closeOrphan,
    deleteSession,
    markBusy,
    isBusy,
    prune,
    flush,
  };
}

/** 启动收尾时追加到 `trimNote` 的那句话（0.5.0 需求 2.2）。 */
export const RECONCILE_NOTE = "进程重启后收尾（原状态 open）";

/**
 * 把「没人跑」的 `open` 会话收尾成 `stopped`（0.5.0 需求 2.2）。
 *
 * 为什么要在启动时做：服务端进程被杀 / 重启之后，磁盘上那些 `status:"open"`
 * 的会话其实已经没有执行者了。不收尾的话前端的「是否在跑」判断永远失真
 * （重启后看到一堆「还开着」的旧会话）。
 *
 * 三条不动的：`status !== "open"`、`opts.keep` 里的 id、`store.isBusy(id) === true`
 * （真有任务在跑的会话不能被误判成孤儿）。
 *
 * 容错：目录不存在 / 会话文件损坏 / 单条写盘失败都只记日志，绝不抛 ——
 * 启动流程不能因为一条坏会话起不来。
 *
 * @param {object} store createSessionStore() 的返回值
 * @param {{log?:Function, keep?:Set<string>}} [opts]
 * @returns {Promise<{closed:number, ids:string[]}>}
 */
export async function reconcileOrphanSessions(store, opts = {}) {
  const log = typeof opts.log === "function" ? opts.log : () => {};
  const keep = opts.keep instanceof Set ? opts.keep : new Set();
  const ids = [];
  if (!store || typeof store.listSessions !== "function") return { closed: 0, ids };
  let sessions = [];
  try {
    sessions = await store.listSessions();
  } catch (err) {
    log({
      level: "warn",
      code: "AI_SESSION_RECONCILE_FAILED",
      msg: "cannot list ai sessions; skip reconcile",
      err,
    });
    return { closed: 0, ids };
  }
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const id = session && typeof session.id === "string" ? session.id : "";
    if (!id) continue;
    if (session.status === "stopped") continue;
    if (keep.has(id)) continue;
    let busy = false;
    try {
      busy = typeof store.isBusy === "function" && store.isBusy(id) === true;
    } catch {
      busy = false;
    }
    if (busy) continue;
    try {
      if (typeof store.closeOrphan === "function") {
        await store.closeOrphan(id, RECONCILE_NOTE);
      } else {
        // 老 store / 测试桩：退回只有状态的那条路（不拼路径、不写 trimNote）。
        await store.setStatus(id, "stopped");
      }
      ids.push(id);
      log({ code: "AI_SESSION_RECONCILED", id });
    } catch (err) {
      log({
        level: "warn",
        code: "AI_SESSION_RECONCILE_FAILED",
        msg: "cannot reconcile one ai session",
        sessionId: id,
        err,
      });
    }
  }
  return { closed: ids.length, ids };
}

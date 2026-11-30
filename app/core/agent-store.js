// Agent 状态模型（docs/PROTOCOL-AGENT.md §7 + TASK-V4-H §5.5，多会话）。
//
// 只持有 agent.* 帧带来的状态，不碰会话/终端状态（那是 core/session-store.js）。
// 视图只订阅，所有变更走具名方法；subscribers 出错不互相影响。
//
// TASK-V4-H 的结构变化：**从「单会话状态机」变成「每终端一个会话 + 全局会话列表」**。
//
//   state = {
//     currentSessionId: "s-1a2b3c4d" | "draft:<terminalId>" | null,
//     list: [ {id,title,updatedAt,terminalId,terminalKind,shell,hostName,hostAddr,messageCount,current} ],
//     sessions: Map<sessionKey, {
//       id, title, terminalId, terminalKind, shell, hostName, hostAddr,
//       status, taskId, requestId, error,
//       turns: [ { round, question, summary, reasoning, streamText,
//                  steps: [{stepId,index,kind,status,command,why,output,exitCode,durationMs,userText}] } ],
//       pendingApprovals: [ {approvalId, stepId, round, command, why, kind, path, diff, risk, effect, confirmWhy,
//                            reversible, reviewModel, reviewReason, reviewHit, justification} ],
//       // TASK-FIX17-J R5：正在审阅的那一步（null = 没在审）。
//       reviewing: { stepId, since } | null,
//     }>
//   }
//
// 对外的 getSnapshot() 同时给出「当前会话的扁平视图」（status/question/summary/steps/
// pendingApprovals/error，老调用方 app.js / toast.js 直接读）+ 新增的 turns/sessions/
// currentSessionId，避免视图层为了多轮再拆一层。
//
// 关键不变量：
// - steps 按 stepId upsert；pendingApprovals 按 approvalId 去重
// - pendingApprovals（快照里）是**所有会话的并集**：把手角标与 toast 要看到别的标签的待确认
// - 作用域隔离（V3-C-FIX1 修复 A）：只有属于当前活动任务的帧能改状态
// - 草稿会话（还没落盘）在 agent.start 拿到真实 sessionId 后就地升级，不丢步骤

const STATUS_VALUES = new Set(["idle", "running", "awaiting", "done", "error", "stopped"]);
const STEP_STATUS_VALUES = new Set([
  "pending",
  "running",
  "awaiting",
  "done",
  "failed",
  "denied",
  "skipped",
]);

function pickStepStatus(value) {
  return STEP_STATUS_VALUES.has(value) ? value : "pending";
}

function pickString(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** 草稿会话的 key（还没落盘，第一次发消息才换成真实 id）。 */
export function draftKey(terminalId) {
  return `draft:${terminalId || ""}`;
}

function isDraftKey(key) {
  return typeof key === "string" && key.startsWith("draft:");
}

function emptySession(overrides = {}) {
  return {
    id: null,
    title: "",
    terminalId: "",
    terminalKind: "local",
    shell: "",
    hostId: null,
    hostName: null,
    hostAddr: null,
    status: "idle",
    taskId: null,
    requestId: null,
    error: null,
    turns: [],
    pendingApprovals: [],
    // 正在审阅的步骤（agent.review start 进 / done 出）。
    reviewing: null,
    // 0.5.0 F3：restoreSession 从磁盘恢复出「status: open」时会话可能还在跑，
    // 先按「在跑」显示并把这里置 true，等 agent.attach 的回应
    // （agent.state / TASK_NOT_FOUND）定论。只活在内存里，不落盘。
    awaitingAttach: false,
    ...overrides,
  };
}

function cloneTurn(turn) {
  return {
    round: turn.round,
    question: turn.question,
    summary: turn.summary,
    reasoning: turn.reasoning,
    streamText: turn.streamText,
    resumedSteps: turn.resumedSteps,
    steps: turn.steps.map((step) => ({ ...step })),
  };
}

function cloneSession(session) {
  return {
    id: session.id,
    title: session.title,
    terminalId: session.terminalId,
    terminalKind: session.terminalKind,
    shell: session.shell,
    hostId: session.hostId,
    hostName: session.hostName,
    hostAddr: session.hostAddr,
    status: session.status,
    taskId: session.taskId,
    requestId: session.requestId,
    error: session.error ? { ...session.error } : null,
    turns: session.turns.map(cloneTurn),
    pendingApprovals: session.pendingApprovals.map((item) => ({ ...item })),
    reviewing: session.reviewing ? { ...session.reviewing } : null,
    awaitingAttach: session.awaitingAttach === true,
  };
}

export default function createAgentStore() {
  /** @type {Map<string, object>} */
  let sessions = new Map();
  let currentSessionId = null;
  let list = [];
  // 已经发出 agent.run、但内核还没回 agent.start 的「下一次」任务。
  let pendingRun = null;
  const subscribers = new Set();
  let scheduled = false;

  /* ---------------- 会话存取 ---------------- */

  function currentSession() {
    if (!currentSessionId) return null;
    return sessions.get(currentSessionId) || null;
  }

  function ensureSession(key, overrides) {
    let session = sessions.get(key);
    if (!session) {
      session = emptySession(overrides || {});
      sessions.set(key, session);
    }
    return session;
  }

  /** 所有会话的待确认并集（把手角标 / toast / 状态栏用）。 */
  function allApprovals() {
    const out = [];
    for (const [key, session] of sessions) {
      for (const approval of session.pendingApprovals) {
        out.push({ ...approval, sessionKey: key, sessionId: session.id });
      }
    }
    return out;
  }

  function currentTurns() {
    const session = currentSession();
    return session ? session.turns : [];
  }

  function currentSteps() {
    const out = [];
    for (const turn of currentTurns()) out.push(...turn.steps);
    return out;
  }

  /**
   * 快照里的会话列表（`snapshot.sessions`）。
   *
   * 除了服务端那份 list，还要把**本地已经建出来、但服务端列表里还没有**的会话带上
   * （0.5.0 F3：刷新后 agent.state 会凭空建一条；不放进视图，app.js 就找不到它，
   * 也就没法判断「要不要补发 agent.attach」）。草稿（draft:）永远不进列表。
   * awaitingAttach 是本地字段，服务端不会给。
   */
  function sessionsView() {
    const out = list.map((item) => {
      const local = sessions.get(item.id);
      return { ...item, awaitingAttach: Boolean(local && local.awaitingAttach === true) };
    });
    for (const [key, session] of sessions) {
      const id = typeof session.id === "string" && session.id.length > 0 ? session.id : null;
      if (!id || isDraftKey(key) || out.some((item) => item.id === id)) continue;
      out.push({
        id,
        title: session.title,
        terminalId: session.terminalId,
        terminalKind: session.terminalKind,
        shell: session.shell,
        hostId: session.hostId,
        hostName: session.hostName,
        hostAddr: session.hostAddr,
        messageCount: session.turns.length,
        status: session.status,
        awaitingAttach: session.awaitingAttach === true,
      });
    }
    return out;
  }

  function snapshotOf() {
    const session = currentSession();
    const unionApprovals = allApprovals();
    return {
      // 老字段（app.js / toast.js 直接读）——当前会话的扁平视图。
      taskId: session ? session.taskId : null,
      requestId: session ? session.requestId : null,
      status: session ? session.status : "idle",
      question: session && session.turns.length > 0 ? session.turns[session.turns.length - 1].question : "",
      summary: session && session.turns.length > 0 ? session.turns[session.turns.length - 1].summary : "",
      steps: currentSteps().map((step) => ({ ...step })),
      pendingApprovals: unionApprovals,
      error: session && session.error ? { ...session.error } : null,
      // 新字段（多会话 / 多轮）。
      currentSessionId,
      currentTitle: session ? session.title : "",
      currentTerminalId: session ? session.terminalId : "",
      turns: currentTurns().map(cloneTurn),
      sessions: sessionsView(),
      sessionPending: session ? session.pendingApprovals.map((item) => ({ ...item })) : [],
      // TASK-FIX17-J R5：审阅中状态（没在审就是 null）。视图靠它画
      // 「正在审阅这条命令…（最多 60 秒）」那一行。
      reviewing: session && session.reviewing ? { ...session.reviewing } : null,
    };
  }

  function notify() {
    if (scheduled) return;
    scheduled = true;
    const flush = () => {
      scheduled = false;
      const snapshot = snapshotOf();
      for (const fn of subscribers) {
        try {
          fn(snapshot);
        } catch {
          // 单个订阅者出错不影响其他订阅者。
        }
      }
    };
    if (typeof queueMicrotask === "function") queueMicrotask(flush);
    else Promise.resolve().then(flush);
  }

  function findStep(session, stepId) {
    for (const turn of session.turns) {
      const hit = turn.steps.find((step) => step.stepId === stepId);
      if (hit) return { step: hit, turn };
    }
    return { step: null, turn: null };
  }

  function hasActiveTask() {
    const session = currentSession();
    if (!session) return false;
    return (
      (session.status === "running" || session.status === "awaiting") &&
      typeof session.requestId === "string" &&
      session.requestId.length > 0
    );
  }

  /**
   * 作用域判定（V3-C-FIX1 修复 A）：帧是否属于当前活动任务。
   * 先按 sessionId 找到目标会话；找不到就用当前会话。
   */
  function targetSessionFor(frame) {
    const frameSessionId = pickString(frame && frame.sessionId);
    if (frameSessionId) {
      // 草稿会话 vs 真实 id：两端都试。
      if (sessions.has(frameSessionId)) return { key: frameSessionId, session: sessions.get(frameSessionId) };
      const current = currentSession();
      if (current && (current.id === frameSessionId || isDraftKey(currentSessionId))) {
        return { key: currentSessionId, session: current };
      }
    }
    const current = currentSession();
    return current ? { key: currentSessionId, session: current } : { key: null, session: null };
  }

  function frameBelongsTo(session, frame) {
    if (!session || !frame || typeof frame !== "object") return false;
    const requestId = pickString(frame.requestId);
    const taskId = pickString(frame.taskId);
    if (requestId) {
      if (!session.requestId) {
        session.requestId = requestId;
        return true;
      }
      return requestId === session.requestId;
    }
    if (taskId && session.taskId) return taskId === session.taskId;
    return true;
  }

  /** 修复 E：本地伪造的错误一旦收到真实 agent.* 帧就必须消失。 */
  function clearLocalError(session) {
    if (!session || !session.error || session.error.local !== true) return false;
    session.error = null;
    if (session.status === "error") {
      session.status = session.pendingApprovals.length > 0 ? "awaiting" : "running";
    }
    return true;
  }

  /** agent.done / agent.error 的收尾：不许留任何未完成状态（修复 D/D9）。 */
  function closeOpenSteps(session) {
    for (const turn of session.turns) {
      for (const step of turn.steps) {
        if (step.status === "awaiting" || step.status === "running") step.status = "done";
        else if (step.status === "pending") step.status = "skipped";
      }
    }
  }

  function newTurn(session, round, question) {
    const turn = {
      round,
      question: typeof question === "string" ? question : "",
      summary: "",
      reasoning: "",
      streamText: "",
      // 0.4.0 需求 6：agent.state 只给「已经跑了 N 步」，不伪造步骤节点。
      resumedSteps: 0,
      steps: [],
    };
    session.turns.push(turn);
    return turn;
  }

  function lastTurn(session) {
    return session && session.turns.length > 0 ? session.turns[session.turns.length - 1] : null;
  }

  function roundOf(value) {
    return Number.isFinite(value) && value > 0 ? value : 1;
  }

  /**
   * 帧自带的轮次号（0.5.0 服务端给 agent.text / agent.reasoning / agent.done /
   * agent.error 四帧都补上了 round）。没有就是 0 —— 调用方回落到 lastTurn，
   * 老服务端（不带 round）行为一个字不改。
   */
  function frameRound(frame) {
    const value = Number(frame && frame.round);
    return Number.isFinite(value) && value > 0 ? value : 0;
  }

  /**
   * 按轮次号取那一轮（没有就地建出来）。
   *
   * 为什么不能只用 lastTurn：多轮 / 刷新后轮次号会撞号（实测出现过 [3,4,5,4]），
   * 文本与总结会落到错的轮次里。帧带 round 时一律按 round 落位。
   * lastTurn 保留给不带 round 的老帧。
   */
  function turnForRound(session, round) {
    const target = roundOf(round);
    let turn = session.turns.find((item) => item.round === target);
    if (!turn) {
      turn = newTurn(session, target, "");
      session.turns.sort((a, b) => a.round - b.round);
    }
    return turn;
  }

  /** 下一轮轮次号：已有最大 round + 1（trim 掉旧轮次后也不会撞号）。 */
  function nextRound(session) {
    const maxRound = session.turns.reduce((max, turn) => Math.max(max, roundOf(turn.round)), 0);
    return maxRound + 1;
  }

  /**
   * 内存里这一条会话是不是**正在跑**（0.4.0 b10fix 缺陷 1）。
   *
   * 切终端标签回来会触发 restoreSession（app.js: focusTerminalSession → restoreSessionIfNeeded），
   * 而磁盘上只有已经落盘的步骤。若这里判错，正在跑的那一步会从时间线里消失、
   * status 被判成 done、agentBusy 变 false（悬浮球从「停止」变回「发送」，
   * 用户再发一条会被服务端 BUSY 拒）。
   */
  function isLiveSession(session) {
    if (!session) return false;
    if (session.status === "running" || session.status === "awaiting") return true;
    // 状态被误置但 requestId 还在、又没到终态：同样算在跑。
    if (typeof session.requestId === "string" && session.requestId.length > 0) {
      if (session.status === "done" || session.status === "stopped" || session.status === "error") return false;
      // 内存里还有 running/awaiting/pending 的步骤 → 一定在跑（否则没人会再收尾它们）。
      const unfinished = session.turns.some((turn) =>
        turn.steps.some((step) => step.status === "running" || step.status === "awaiting" || step.status === "pending"),
      );
      return unfinished;
    }
    return false;
  }

  /** 合并时只补内存没有的字段：内存那份更新（磁盘那份可能是旧的）。status 一律不动。 */
  function fillMissingStepFields(target, disk) {
    if (!target.command && disk.command) target.command = disk.command;
    if (!target.why && disk.why) target.why = disk.why;
    if (!target.output && disk.output) target.output = disk.output;
    if (target.exitCode === null || target.exitCode === undefined) {
      if (disk.exitCode !== null && disk.exitCode !== undefined) target.exitCode = disk.exitCode;
    }
    if (target.durationMs === null || target.durationMs === undefined) {
      if (disk.durationMs !== null && disk.durationMs !== undefined) target.durationMs = disk.durationMs;
    }
    if (!target.editPath && disk.editPath) target.editPath = disk.editPath;
    if (!target.diff && disk.diff) target.diff = disk.diff;
    // 0.4.0 b11fix 缺陷 5：内存里是空对象 {} 时也算「没有」，磁盘那份要补得进来。
    if ((!target.review || Object.keys(target.review).length === 0) && disk.review) target.review = disk.review;
    if (!target.userText && disk.userText) target.userText = disk.userText;
    if (target.kind !== "note" && target.kind !== "edit" && disk.kind !== "command") target.kind = disk.kind;
  }

  /** 磁盘 step → 内存 step 形状（index 由调用方按落位处补）。 */
  function stepFromDisk(step) {
    return {
      stepId: step.stepId,
      index: 1,
      kind: step.kind === "note" ? "note" : step.kind === "edit" ? "edit" : "command",
      ...(typeof step.editPath === "string" && step.editPath ? { editPath: step.editPath } : {}),
      ...(step.diff && typeof step.diff === "object" ? { diff: step.diff } : {}),
      ...(step.review && typeof step.review === "object" ? { review: step.review } : {}),
      status: pickStepStatus(step.status),
      command: typeof step.command === "string" ? step.command : "",
      // 0.4.0 b10fix 缺陷 2：这三样以前写死成 "" / null，历史步骤的「为什么跑这条」
      // 与「命令成功了吗」就永久丢了。磁盘没有（旧文件）才回落空值。
      why: typeof step.why === "string" ? step.why : "",
      output: typeof step.output === "string" ? step.output : "",
      exitCode: Number.isFinite(step.exitCode) ? step.exitCode : null,
      durationMs: Number.isFinite(step.durationMs) ? step.durationMs : null,
      userText: "",
    };
  }

  /**
   * 正在跑的会话被 restore 时走这里：**只合并补齐，不重建**（0.4.0 b10fix 缺陷 1）。
   *
   * 磁盘上只会有已经落盘的步骤（正在跑的那一步还没写完），所以重建 = 抹掉现场。
   * 0.4.0 b11fix：轮次内**按磁盘顺序重建**，内存里磁盘还没有的步骤（正在跑的那一步）
   * 接在末尾；磁盘有、内存没有的轮次各自新建轮次，绝不挂到末轮；
   * 会话级 status 一律保持内存值。
   */
  function mergeLiveSession(session, messages, diskSteps) {
    const turnOf = (round) => {
      let turn = session.turns.find((item) => item.round === round);
      if (!turn) {
        turn = newTurn(session, round, "");
        session.turns.sort((a, b) => a.round - b.round);
      }
      return turn;
    };

    // 1) 消息层：磁盘有、内存没有的轮次整轮补；内存已有的轮次**只补空字段**，绝不覆盖。
    for (const message of messages) {
      const round = roundOf(message.round);
      const turn = turnOf(round);
      const text = typeof message.text === "string" ? message.text : "";
      if (message.role === "user") {
        if (!turn.question && text) turn.question = text;
      } else if (message.role === "assistant") {
        if (!turn.summary && text) turn.summary = text;
      }
      if (!turn.reasoning && typeof message.reasoning === "string" && message.reasoning.length > 0) {
        turn.reasoning = message.reasoning;
      }
    }

    // 2) 步骤层：每一轮先按磁盘顺序排（历史是对的），内存里磁盘没有的（正在跑的那一步）接在后面。
    const byRound = new Map();
    for (const disk of diskSteps) {
      const round = roundOf(disk.round);
      if (!byRound.has(round)) byRound.set(round, []);
      byRound.get(round).push(disk);
    }
    for (const [round, list] of byRound) {
      // 先拿已有轮次（没有就先不建：整轮都落在「内存别处」时不留空轮次）。
      const existing = session.turns.find((item) => item.round === round);
      const memoryById = new Map((existing ? existing.steps : []).map((step) => [step.stepId, step]));
      const ordered = [];
      const placed = new Set();
      for (const disk of list) {
        if (placed.has(disk.stepId)) continue; // 磁盘自己重复了一条 → 只留第一条
        const mem = memoryById.get(disk.stepId);
        if (mem) {
          fillMissingStepFields(mem, disk);
          ordered.push(mem);
          placed.add(disk.stepId);
          memoryById.delete(disk.stepId);
          continue;
        }
        // 同一条 stepId 在内存的**别的轮次**里已经有了（内存那份的轮次更新，磁盘的 round 是旧的
        // —— onState 对齐轮次号进会出现这种情况），或磁盘自己重复了一条：
        // 留在它原来的位置上就地补字段，绝不在这一轮再造一个重复节点。
        const elsewhere = findStep(session, disk.stepId).step;
        if (elsewhere) {
          fillMissingStepFields(elsewhere, disk);
          placed.add(disk.stepId);
          continue;
        }
        ordered.push({ ...disk, index: 1 });
        placed.add(disk.stepId);
      }
      if (ordered.length === 0 && !existing) continue;
      const turn = turnOf(round);
      // 内存里磁盘还没有的步骤（还没落盘的当前步骤）→ 接在本轮末尾，顺序上确实最新。
      for (const step of memoryById.values()) ordered.push(step);
      turn.steps = ordered.map((step, i) => ({ ...step, index: i + 1 }));
    }

    // 3) 会话级 status 一律保持内存值：合并路径不许把 status 抬成 awaiting。
    //    （内存真有 awaiting 步骤时 status 早就已经是 awaiting 了，不需要这里再改。）
  }

  return {
    subscribe(fn) {
      if (typeof fn !== "function") return () => {};
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    getSnapshot: snapshotOf,
    getCurrentSessionId() {
      return currentSessionId;
    },
    /** 当前会话的服务端 id（草稿返回 null：第一次发消息才落盘）。 */
    currentServerSessionId() {
      const session = currentSession();
      return session && typeof session.id === "string" && session.id.length > 0 ? session.id : null;
    },

    /** 服务端会话列表（GET /api/ai/sessions 的结果）。 */
    setSessionsList(items) {
      list = Array.isArray(items) ? items.map((item) => ({ ...item })) : [];
      // 给内部会话补标题/归属（标题来自服务端，前端不自己生成）。
      for (const item of list) {
        const session = sessions.get(item.id);
        if (!session) continue;
        if (typeof item.title === "string" && item.title.length > 0) session.title = item.title;
        if (typeof item.messageCount === "number") session.messageCount = item.messageCount;
      }
      // 草稿 → 已落的会话：列表到达时把当前草稿并到该终端最近的会话上
      // （否则用户刷新页面后一直停在一个空草稿上，历史看不见）。
      const current = currentSession();
      if (current && (isDraftKey(currentSessionId) || !current.id)) {
        const bound = current.terminalId
          ? list.find((item) => item.terminalId === current.terminalId)
          : null;
        if (bound) {
          sessions.delete(currentSessionId);
          if (current.turns.length > 0) {
            const landed = ensureSession(bound.id, { id: bound.id, terminalId: current.terminalId });
            landed.turns.push(...current.turns);
            landed.status = current.status;
            landed.requestId = current.requestId;
            landed.taskId = current.taskId;
          } else {
            ensureSession(bound.id, {
              id: bound.id,
              terminalId: bound.terminalId,
              terminalKind: bound.terminalKind,
              shell: bound.shell,
              hostId: bound.hostId,
              hostName: bound.hostName,
              hostAddr: bound.hostAddr,
            });
          }
          currentSessionId = bound.id;
        }
      }
      notify();
    },

    /**
     * 切终端标签 → 切该终端的会话（卡片 §5.5）。
     *
     * - 该终端已有会话（按 terminalId 匹配）→ 切过去；
     * - 没有 → 建一个空的本地草稿会话（第一次发消息才落盘）。
     *
     * @param {string} terminalId PTY 会话 id
     * @param {{shell?:string, terminalKind?:string, hostId?:string, hostName?:string, hostAddr?:string}} [meta]
     */
    focusTerminal(terminalId, meta) {
      const tid = typeof terminalId === "string" ? terminalId : "";
      // 0.4.0 需求 8：切终端要落到该终端**最新**的会话。
      // 依赖 listSessions 的排序（服务端按 updatedAt 降序），所以第一条命中就是最新；
      // 如果哪天服务端改了排序，这里要显式 sort 一次，别靠运气。
      const bound = list.find((item) => item.terminalId === tid);
      const key = bound ? bound.id : draftKey(tid);
      const overrides = {
        terminalId: tid,
        terminalKind: (meta && meta.terminalKind) === "remote" ? "remote" : "local",
        shell: meta && typeof meta.shell === "string" ? meta.shell : "",
        hostId: meta && typeof meta.hostId === "string" ? meta.hostId : null,
        hostName: meta && typeof meta.hostName === "string" ? meta.hostName : null,
        hostAddr: meta && typeof meta.hostAddr === "string" ? meta.hostAddr : null,
      };
      // 还没切的会话（草稿）不丢掉：同一个终端再切回来还要看得见。
      if (!sessions.has(key)) sessions.set(key, emptySession({ ...overrides, id: bound ? bound.id : null }));
      else if (meta) Object.assign(sessions.get(key), overrides);
      if (currentSessionId === key) {
        pendingRun = null;
        notify();
        return key;
      }
      currentSessionId = key;
      pendingRun = null;
      notify();
      return key;
    },

    /** 切到一条已有会话（下拉里点本机分组内的会话）。 */
    selectSession(sessionId) {
      if (typeof sessionId !== "string" || sessionId.length === 0) return false;
      if (!sessions.has(sessionId)) sessions.set(sessionId, emptySession({ id: sessionId }));
      if (currentSessionId === sessionId) return true;
      currentSessionId = sessionId;
      pendingRun = null;
      notify();
      return true;
    },

    /** 当前会话在列表里的标题 / 归属（下拉头部用）。 */
    currentMeta() {
      const session = currentSession();
      return session ? cloneSession(session) : null;
    },

    /** 用 GET /api/ai/sessions/:id 的全文恢复时间线（切回时用）。 */
    restoreSession(id, full) {
      if (!full || typeof full !== 'object') return false;
      const key = sessions.has(id) ? id : id;
      const session = ensureSession(key, {
        id,
        title: typeof full.title === "string" ? full.title : "",
        terminalId: typeof full.terminalId === "string" ? full.terminalId : "",
        terminalKind: full.terminalKind === "remote" ? "remote" : "local",
        shell: typeof full.shell === "string" ? full.shell : "",
        hostId: full.hostId || null,
        hostName: full.hostName || null,
        hostAddr: full.hostAddr || null,
      });
      session.id = id;
      session.title = typeof full.title === "string" ? full.title : session.title;
      const messages = Array.isArray(full.messages) ? full.messages : [];
      const steps = Array.isArray(full.steps) ? full.steps : [];
      // 磁盘上的步骤先统一成内存形状（why / exitCode / durationMs 读磁盘值，缺陷 2）。
      const diskSteps = steps.map((step) => ({ ...stepFromDisk(step), round: roundOf(step.round) }));
      // 0.4.0 b10fix 缺陷 1：内存里这个会话**正在跑** → 只合并补齐，绝不按磁盘重建。
      if (isLiveSession(session)) {
        mergeLiveSession(session, messages, diskSteps);
        // 内存里在跑，不需要等 attach 定论（也不设 awaitingAttach）。
        session.awaitingAttach = false;
        if (currentSessionId !== key && !currentSessionId) currentSessionId = key;
        notify();
        return true;
      }
      // 0.5.0 F3：磁盘 status 只有 open|stopped 两种，open = 可能还在跑。
      const diskRunning = full.status !== "stopped";
      const rounds = new Map();
      for (const message of messages) {
        const round = roundOf(message.round);
        if (!rounds.has(round)) rounds.set(round, newTurn(session, round, ""));
        const turn = rounds.get(round);
        if (message.role === "user") turn.question = typeof message.text === "string" ? message.text : turn.question;
        else if (message.role === "assistant") turn.summary = typeof message.text === "string" ? message.text : turn.summary;
        if (typeof message.reasoning === "string" && message.reasoning.length > 0) turn.reasoning = message.reasoning;
      }
      for (const step of diskSteps) {
        if (!rounds.has(step.round)) rounds.set(step.round, newTurn(session, step.round, ""));
        rounds.get(step.round).steps.push({ ...step, index: rounds.get(step.round).steps.length + 1 });
      }
      if (rounds.size > 0) {
        session.turns = [...rounds.entries()].sort((a, b) => a[0] - b[0]).map(([, turn]) => turn);
        if (session.turns.some((turn) => turn.steps.some((step) => step.status === "awaiting"))) {
          session.status = "awaiting";
        } else if (diskRunning) {
          // 磁盘 status 是 open（服务端只存 open|stopped）→ 可能还在跑，
          // 先按「在跑」显示，由 agent.attach 的回应（agent.state / TASK_NOT_FOUND）定论。
          // 0.5.0 F3：以前这里无条件判 done，整页刷新后正在跑的任务当场变「已完成」。
          session.status = "running";
          session.awaitingAttach = true;
        } else {
          session.status = "done";
        }
      } else {
        session.status = diskRunning ? "running" : "idle";
        if (diskRunning) session.awaitingAttach = true;
      }
      if (full.status === "stopped") {
        session.status = "stopped";
        session.awaitingAttach = false;
      }
      if (currentSessionId !== key && !currentSessionId) currentSessionId = key;
      notify();
      return true;
    },

    /**
     * agent.run 发出后调用。
     * - 没有活动任务：在当前会话里开一轮新的，置 running。
     * - 已有任务在跑/待确认：**不清任何状态**，只记下这次请求，等 agent.start 到了再切换。
     */
    beginRun({ requestId, question }) {
      const session = currentSession();
      if (!session) return { adopted: false, pending: false };
      const nextRequestId = typeof requestId === "string" ? requestId : null;
      if (hasActiveTask()) {
        pendingRun = { requestId: nextRequestId, question };
        return { adopted: false, pending: true };
      }
      pendingRun = null;
      session.requestId = nextRequestId;
      session.taskId = null;
      session.error = null;
      session.status = "running";
      // 0.5.0 F3：轮次号用「已有最大值 + 1」，不能用 turns.length + 1 ——
      // trim 掉旧轮次之后 length 会变小，旧写法会拿一个已经被用过的 round 号去撞车。
      session.awaitingAttach = false;
      const round = nextRound(session);
      newTurn(session, round, question);
      notify();
      return { adopted: true, pending: false };
    },

    /** agent.start：认领会话 id（草稿 → 真 id）、记 requestId / taskId。 */
    onStart(frame) {
      const frameSessionId = pickString(frame && frame.sessionId);
      const current = currentSession();
      // 草稿会话第一次拿到服务端 id：就地升级 key，不丢已渲染的步骤。
      if (frameSessionId && current && (!current.id || isDraftKey(currentSessionId))) {
        const draft = sessions.get(currentSessionId);
        sessions.delete(currentSessionId);
        draft.id = frameSessionId;
        sessions.set(frameSessionId, draft);
        currentSessionId = frameSessionId;
      } else if (frameSessionId && !sessions.has(frameSessionId)) {
        sessions.set(frameSessionId, emptySession({ id: frameSessionId, terminalId: pickString(frame.targetSessionId) || "" }));
        if (!currentSessionId) currentSessionId = frameSessionId;
      }
      const session = currentSession();
      if (!session) return { adopted: false, newTask: false };
      const frameRequestId = pickString(frame && frame.requestId);
      const requestId = frameRequestId || (pendingRun && pendingRun.requestId) || session.requestId || null;
      const taskId = pickString(frame && frame.taskId);
      const startingNewTask = !session.requestId || requestId !== session.requestId;
      session.requestId = requestId;
      if (taskId) session.taskId = taskId;
      if (typeof frame.sessionTitle === "string" && frame.sessionTitle.length > 0) session.title = frame.sessionTitle;
      clearLocalError(session);
      // 新一轮还没建 turn（例如 restore 后直接追问 / 测试注入的 start）→ 补一个。
      // 判定：没有 turn，或已有 turn 但那一轮已经“收尾”（有总结 或 已被置结束）。
      // 0.5.0 F3：帧带 round 就用它（服务端算出来的真轮次号）；不带时对齐到
      // 本地已有的 round，都没有才用 max+1。
      const frameRoundValue = Number.isFinite(Number(frame.round)) ? Number(frame.round) : 0;
      const round = frameRoundValue > 0 ? frameRoundValue : nextRound(session);
      if (!session.turns.some((turn) => turn.round === round)) {
        const tail = lastTurn(session);
        if (!tail || tail.summary || session.status === "idle" || session.status === "done" || session.status === "stopped") {
          newTurn(session, round, pendingRun && pendingRun.requestId === requestId ? pendingRun.question : "");
          session.turns.sort((a, b) => a.round - b.round);
        }
      }
      session.status = session.pendingApprovals.length > 0 ? "awaiting" : "running";
      // 0.5.0 F3：agent.state 先到也算定论（onState 会设它），这里先收尾。
      // 注意：只有在本帧确实是「服务端确认在跑」时才清；onStart 是 agent.run 的回应，
      // 刷新后新发起的任务本来就没有待定 attach。
      session.awaitingAttach = false;
      pendingRun = null;
      notify();
      return { adopted: true, newTask: startingNewTask };
    },

    /**
     * agent.state：重连后接管一个**已经在跑**的任务（0.4.0 需求 6）。
     *
     * 与 onStart 的区别（这条是硬要求，改的人先读三遍）：
     * - 不新建 turn：这一轮已经在服务端跑着了，本地可能已经有它的步骤（短暂抖动），
     *   也可能一条都没有（刷新过页面）——后者只补一轮，不补两条。
     * - 不覆盖已有 requestId 之外的东西：本地若已有一个也在跑的任务（不同 requestId），
     *   说明这两条是并发的两个任务，接管快照属于别的任务，丢弃。
     * - pendingApprovals 逐条走 onApproval，让确认卡沿用同一条去重路径。
     *
     * @param {object} frame agent.state 帧
     * @returns {{adopted: boolean, reason: string}}
     */
    onState(frame) {
      if (!frame || typeof frame !== "object") return { adopted: false, reason: "bad-frame" };
      const frameSessionId = pickString(frame.sessionId);
      let session = frameSessionId && sessions.has(frameSessionId)
        ? sessions.get(frameSessionId)
        : currentSession();
      // 0.5.0 F3：刷新后 sessions 里根本没有这个 id（store 被清空了），但服务端
      // 确实在跑着这条会话的任务 —— 凭空建一条空会话，否则这帧快照被丢掉，
      // 界面上「没有在跑的任务」，悬浮球又变回「发送」。
      // terminalId 留空，等 REST 详情 / focusTerminal 对齐。
      if (frameSessionId && !sessions.has(frameSessionId)) {
        session = ensureSession(frameSessionId, {
          id: frameSessionId,
          terminalId: "",
          title: "",
        });
        if (!currentSessionId) currentSessionId = frameSessionId;
      }
      if (!session) return { adopted: false, reason: "no-session" };
      const requestId = pickString(frame.requestId);
      // 本地正在跑另一个任务 → 这份快照不属于我，丢弃（绝不打断本地已有的那一轮）。
      if (session.requestId && requestId && session.requestId !== requestId && hasActiveTask()) {
        return { adopted: false, reason: "other-task" };
      }
      if (requestId) session.requestId = requestId;
      const taskId = pickString(frame.taskId);
      if (taskId) session.taskId = taskId;
      const round = Number.isFinite(Number(frame.round)) ? Number(frame.round) : 0;
      let turn = lastTurn(session);
      if (!turn || (round > 0 && turn.round !== round && turn.summary)) {
        // 刷新过页面：本地一条都没有 → 补一轮空的，让后续 agent.step 有地方落。
        turn = newTurn(session, round > 0 ? round : nextRound(session), "");
        session.turns.sort((a, b) => a.round - b.round);
      } else if (round > 0 && turn.round !== round && turn.steps.length === 0) {
        // 本地那一轮是空的占位（刷新后补的），对齐到服务端的轮次号。
        turn.round = round;
      }
      const streaming = typeof frame.streaming === "string" ? frame.streaming : "";
      if (streaming) turn.streamText = streaming;
      const stepCount = Number(frame.steps);
      if (Number.isFinite(stepCount) && stepCount > 0) {
        // 只用来对齐「已经跑了 N 步」，不伪造步骤节点（真实步骤由后续 agent.step 帧补齐，
        // 服务端的 state 里没有逐条步骤内容）。
        turn.resumedSteps = stepCount;
      }
      session.status = frame.status === "awaiting" ? "awaiting" : "running";
      session.error = null;
      // 0.5.0 F3：收到这份快照 = 服务端确认「这个任务还活着」，attach 的疑问解除了。
      session.awaitingAttach = false;
      const approvals = Array.isArray(frame.pendingApprovals) ? frame.pendingApprovals : [];
      for (const approval of approvals) {
        if (approval && typeof approval === "object") this.onApproval(approval);
      }
      notify();
      return { adopted: true, reason: "ok" };
    },

    /** agent.step：按 stepId upsert 到当前轮（别的任务的帧直接丢弃）。 */
    onStep(frame) {
      if (!frame || typeof frame.stepId !== "string") return null;
      const target = targetSessionFor(frame);
      const session = target.session;
      if (!session) return null;
      if (!frameBelongsTo(session, frame)) {
        if (typeof console !== "undefined" && console.debug) {
          console.debug(`[agent-store] 丢弃别的任务的 step：requestId=${frame.requestId} 当前=${session.requestId}`);
        }
        return null;
      }
      clearLocalError(session);
      const found = findStep(session, frame.stepId);
      const turn = found.turn || lastTurn(session) || newTurn(session, 1, "");
      const patch = {
        stepId: frame.stepId,
        index: Number.isFinite(Number(frame.index)) ? Number(frame.index) : turn.steps.length + 1,
        kind: frame.kind === "note" ? "note" : frame.kind === "edit" ? "edit" : "command",
        ...(typeof frame.editPath === "string" && frame.editPath ? { editPath: frame.editPath } : {}),
        ...(frame.diff && typeof frame.diff === "object" ? { diff: frame.diff } : {}),
        // 0.4.0 需求 10：实时帧也带审阅结论（服务端每处 agent.step 都带 review），
        // 所以跑完当场卡片就有「AI 自己放行了：…」那一行，不必等刷新。
        // 缺字段的帧（老服务端 / 非审阅步骤）不覆盖已有值，历史步骤仍由 restoreSession 补齐。
        ...(frame.review && typeof frame.review === "object" ? { review: frame.review } : {}),
        status: pickStepStatus(frame.status),
        command: typeof frame.command === "string" ? frame.command : "",
        why: typeof frame.why === "string" ? frame.why : "",
        output: typeof frame.output === "string" ? frame.output : "",
        exitCode: frame.exitCode === undefined ? null : frame.exitCode,
        durationMs: frame.durationMs === undefined ? null : frame.durationMs,
        userText: typeof frame.userText === "string" ? frame.userText : "",
      };
      if (found.step) Object.assign(found.step, patch);
      else turn.steps.push(patch);
      const hasAwaiting = session.turns.some((item) => item.steps.some((step) => step.status === "awaiting"));
      if (hasAwaiting) session.status = "awaiting";
      else if (session.status === "idle" || session.status === "error") session.status = "running";
      notify();
      return patch;
    },

    /**
     * agent.review：审阅中状态（TASK-FIX17-J R5）。
     *
     * start → 记 {stepId, since}；done → 清掉。帧里没有 stepId 就忽略。
     * 前端只靠这一个状态画「正在审阅这条命令…（最多 60 秒）」，
     * 不再自己猜超时（60 秒是 REVIEW_TIMEOUT_MS，前端不许重复一遍）。
     */
    onReview(frame) {
      if (!frame || typeof frame !== "object") return null;
      if (typeof frame.stepId !== "string" || frame.stepId.length === 0) return null;
      const target = targetSessionFor(frame);
      const session = target.session;
      if (!session) return null;
      if (!frameBelongsTo(session, frame)) return null;
      if (frame.state === "done") {
        const wasMine = session.reviewing && session.reviewing.stepId === frame.stepId;
        session.reviewing = null;
        if (wasMine) notify();
        return null;
      }
      const ms = Number(frame.ms);
      session.reviewing = {
        stepId: frame.stepId,
        since: Date.now(),
        // 帧自带的耗时（done 帧才有）；start 帧没有就是 null。
        ms: Number.isFinite(ms) ? ms : null,
      };
      notify();
      return session.reviewing;
    },

    /** agent.approval：插一条待确认（同一 approvalId 只保留一条）。 */
    onApproval(frame) {
      if (!frame || typeof frame.approvalId !== "string") return null;
      const target = targetSessionFor(frame);
      const session = target.session;
      if (!session) return null;
      if (!frameBelongsTo(session, frame)) {
        if (typeof console !== "undefined" && console.debug) {
          console.debug(`[agent-store] 丢弃别的任务的 approval：requestId=${frame.requestId} 当前=${session.requestId}`);
        }
        return null;
      }
      clearLocalError(session);
      const found = frame.stepId ? findStep(session, frame.stepId) : { step: null, turn: null };
      if (found.step) {
        found.step.status = "awaiting";
        if (typeof frame.command === "string" && frame.command) found.step.command = frame.command;
        if (typeof frame.why === "string" && frame.why) found.step.why = frame.why;
        if (frame.kind === "edit") found.step.kind = "edit";
        if (typeof frame.path === "string" && frame.path) found.step.editPath = frame.path;
        if (frame.diff && typeof frame.diff === "object") found.step.diff = frame.diff;
      }
      if (session.pendingApprovals.some((item) => item.approvalId === frame.approvalId)) return null;
      const approval = {
        approvalId: frame.approvalId,
        stepId: typeof frame.stepId === "string" ? frame.stepId : "",
        round: found.turn ? found.turn.round : (lastTurn(session) ? lastTurn(session).round : 1),
        command: typeof frame.command === "string" ? frame.command : "",
        why: typeof frame.why === "string" ? frame.why : "",
        // 0.5.0 缺陷 X：服务端 approvalFrame 早就带 kind/path/diff（改文件的确认卡），
        // 这里漏收过——结果确认卡退化成「空白命令卡」，diff 与「要你确认改文件」都丢了。
        kind: frame.kind === "edit" ? "edit" : "command",
        path: typeof frame.path === "string" && frame.path.length > 0 ? frame.path : null,
        diff: frame.diff && typeof frame.diff === "object" ? frame.diff : null,
        risk: ["safe", "caution", "danger"].includes(frame.risk) ? frame.risk : null,
        effect: typeof frame.effect === "string" && frame.effect.length > 0 ? frame.effect : null,
        confirmWhy: typeof frame.confirmWhy === "string" && frame.confirmWhy.length > 0 ? frame.confirmWhy : null,
        reversible: typeof frame.reversible === "boolean" ? frame.reversible : null,
        reviewModel: typeof frame.reviewModel === "string" ? frame.reviewModel : null,
        // TASK-FIX17-H R3：judge 的「为什么没送审」原话（例如
        // 「命令含输出重定向，可能写文件」）与命中的判定分支（例如 "redirect"）。
        // 只有字符串才收；风险=null 的卡片靠它说真话，不再一律说「审阅不可用」。
        reviewReason: typeof frame.reviewReason === "string" && frame.reviewReason.length > 0
          ? frame.reviewReason
          : null,
        reviewHit: typeof frame.reviewHit === "string" && frame.reviewHit.length > 0
          ? frame.reviewHit
          : null,
        // TASK-FIX17-J R5：审阅给出的「一句话依据」（符合/不符合用户意图）。
        justification: typeof frame.justification === "string" && frame.justification.length > 0
          ? frame.justification
          : null,
      };
      session.pendingApprovals.push(approval);
      session.status = "awaiting";
      notify();
      return approval;
    },

    /**
     * 用户点了审批按钮：立刻把该条从未决列表移除，并改对应 step 的状态。
     */
    removeApproval(approvalId, approved) {
      for (const session of sessions.values()) {
        const index = session.pendingApprovals.findIndex((item) => item.approvalId === approvalId);
        if (index === -1) continue;
        const [removed] = session.pendingApprovals.splice(index, 1);
        const found = removed && removed.stepId ? findStep(session, removed.stepId) : { step: null };
        if (found.step && found.step.status === "awaiting") {
          found.step.status = approved === false ? "denied" : "running";
        }
        if (session.pendingApprovals.length === 0 && session.status === "awaiting") session.status = "running";
        notify();
        return true;
      }
      return false;
    },

    /** agent.text：模型文本增量（AC13，逐字追加到帧指定的那一轮）。 */
    onText(frame) {
      const target = targetSessionFor(frame);
      const session = target.session;
      if (!session) return false;
      if (!frameBelongsTo(session, frame)) return false;
      // 0.5.0 F3：服务端 0.5.0 起 agent.text 带 round，按 round 落位；
      // 老服务端不带 round 时回落 lastTurn（行为不变）。
      const turn = frameRound(frame) ? turnForRound(session, frame.round) : lastTurn(session);
      if (!turn) return false;
      const delta = typeof frame.text === "string" ? frame.text : "";
      if (!delta) return false;
      turn.streamText += delta;
      notify();
      return true;
    },

    /** agent.reasoning：思考过程（折叠块，卡片 §5.6）。 */
    onReasoning(frame) {
      const target = targetSessionFor(frame);
      const session = target.session;
      if (!session) return false;
      if (!frameBelongsTo(session, frame)) return false;
      // 0.5.0 F3：同 onText，按 round 落位，不带 round 才回落 lastTurn。
      const turn = frameRound(frame) ? turnForRound(session, frame.round) : lastTurn(session);
      if (!turn) return false;
      const text = typeof frame.text === "string" ? frame.text : "";
      if (!text) return false;
      turn.reasoning = turn.reasoning ? `${turn.reasoning}\n\n${text}` : text;
      notify();
      return true;
    },

    /** agent.done：写总结、清待确认、收尾所有未完成 step。 */
    onDone(frame) {
      const target = targetSessionFor(frame);
      const session = target.session;
      if (!session) return false;
      if (!frameBelongsTo(session, frame)) {
        if (typeof console !== "undefined" && console.debug) {
          console.debug(`[agent-store] 丢弃别的任务的 done：requestId=${frame.requestId} 当前=${session.requestId}`);
        }
        return false;
      }
      if (typeof frame.taskId === "string" && frame.taskId.length > 0) session.taskId = frame.taskId;
      const text = frame && typeof frame.text === "string" ? frame.text : "";
      // 0.5.0 F3：总结写进帧指定的那一轮（多轮 / 刷新后轮次号撞号时，
      // 以前一律写最后一轮会让总结落到错的轮次里）。不带 round 才回落 lastTurn。
      const turn = frameRound(frame) ? turnForRound(session, frame.round) : lastTurn(session);
      if (turn) turn.summary = text || turn.streamText;
      session.pendingApprovals = [];
      // 审阅中状态也要收尾（否则连接异常时那行「正在审阅…」会永久留着）。
      session.reviewing = null;
      closeOpenSteps(session);
      session.error = null;
      session.status = frame && frame.stopped === true ? "stopped" : "done";
      session.awaitingAttach = false;
      pendingRun = null;
      notify();
      return true;
    },

    /** agent.error：只接受当前活动任务的错误（修复 C）。 */
    onError(frame) {
      const target = targetSessionFor(frame);
      const session = target.session;
      if (!session) return { applied: false, reason: "no-session" };
      if (!frameBelongsTo(session, frame)) {
        if (typeof console !== "undefined" && console.debug) {
          console.debug(
            `[agent-store] 丢弃别的任务的 error：code=${frame && frame.code} requestId=${frame && frame.requestId} 当前=${session.requestId}`,
          );
        }
        return { applied: false, reason: "scope-mismatch" };
      }
      if (typeof frame.taskId === "string" && frame.taskId.length > 0) session.taskId = frame.taskId;
      session.error = {
        code: frame && typeof frame.code === "string" ? frame.code : "AGENT_ERROR",
        userText:
          frame && typeof frame.userText === "string" && frame.userText
            ? frame.userText
            : "AI 内核出错了，但终端本身照常可用。",
      };
      for (const turn of session.turns) {
        for (const step of turn.steps) {
          if (step.status === "awaiting" || step.status === "running") step.status = "failed";
          else if (step.status === "pending") step.status = "skipped";
        }
      }
      session.pendingApprovals = [];
      session.reviewing = null;
      session.status = "error";
      session.awaitingAttach = false;
      pendingRun = null;
      notify();
      return { applied: true, reason: "ok" };
    },

    /**
     * 本地置错（例如 ws 没连上、5 秒没有任何 agent.* 帧）。
     * local:true 是明确标记：收到任何真实 agent.* 帧就自动清掉（修复 E）。
     */
    failLocally({ code, userText }) {
      const session = currentSession();
      if (!session) return;
      session.error = {
        code: code || "LOCAL_ERROR",
        userText: userText || "AI 内核没有响应。",
        local: true,
      };
      session.status = "error";
      notify();
    },

    /** agent.stop 发出去后：清掉待确认，但保留步骤（用户要看停在哪）。 */
    markStopped() {
      const session = currentSession();
      if (!session) return;
      session.pendingApprovals = [];
      pendingRun = null;
      if (session.status === "running" || session.status === "awaiting") {
        session.status = "stopped";
        session.awaitingAttach = false;
        notify();
      }
    },

    /** 新建空会话（「新会话」按钮）：切到该终端的新草稿。 */
    newDraft(terminalId, meta) {
      const tid = typeof terminalId === "string" ? terminalId : "";
      // 同一个终端只能有一个草稿：再点就换一个 key（加时间戳），旧的保留在内存里。
      const key = `${draftKey(tid)}#${Date.now()}`;
      sessions.set(
        key,
        emptySession({
          terminalId: tid,
          terminalKind: (meta && meta.terminalKind) === "remote" ? "remote" : "local",
          shell: meta && typeof meta.shell === "string" ? meta.shell : "",
          hostId: meta && typeof meta.hostId === "string" ? meta.hostId : null,
          hostName: meta && typeof meta.hostName === "string" ? meta.hostName : null,
          hostAddr: meta && typeof meta.hostAddr === "string" ? meta.hostAddr : null,
        }),
      );
      currentSessionId = key;
      pendingRun = null;
      notify();
      return key;
    },

    /** 删掉本地镜像（服务端删了会话）。 */
    dropSession(id) {
      if (!id) return false;
      const existed = sessions.delete(id);
      if (currentSessionId === id) currentSessionId = null;
      list = list.filter((item) => item.id !== id);
      notify();
      return existed;
    },

    /** 重命名后更新本地标题。 */
    renameSession(id, title) {
      if (!id || typeof title !== "string" || title.length === 0) return false;
      const session = sessions.get(id);
      if (session) session.title = title;
      list = list.map((item) => (item.id === id ? { ...item, title } : item));
      notify();
      return true;
    },

    /**
     * agent.attach 的结果回来了：确认服务端到底有没有在跑。
     * - "alive"：agent.state 已先到，onState 会把 status 定成 running/awaiting
     * - "gone"：服务端回 TASK_NOT_FOUND → 磁盘那条 open 是残留，收尾成 done
     */
    applyAttachResult(sessionId, kind) {
      const key = typeof sessionId === "string" ? sessionId : currentSessionId;
      const session = key ? sessions.get(key) : null;
      if (!session) return false;
      if (kind === "gone") {
        session.awaitingAttach = false;
        if (session.status === "running" || session.status === "awaiting") {
          // 服务端说没有在跑的任务 → 磁盘那条 open 是残留（进程重启 / 早就跑完了）。
          closeOpenSteps(session);
          session.pendingApprovals = [];
          session.reviewing = null;
          session.status = "done";
          notify();
          return true;
        }
        // 已经是 done/idle/stopped → 只清标记
        notify();
        return false;
      }
      session.awaitingAttach = false;
      notify();
      return true;
    },

    /** 清成空态（换任务或用户手动清空）。 */
    reset() {
      sessions = new Map();
      currentSessionId = null;
      pendingRun = null;
      notify();
    },

    setStatus(value) {
      const session = currentSession();
      if (!session) return;
      const next = STATUS_VALUES.has(value) ? value : session.status;
      if (session.status === next) return;
      session.status = next;
      notify();
    },
  };
}

// 终端右侧的 AI 气泡列（0.4.0 需求 4/5：过程要看得见，但别再弹浮层卡）。
//
// 这是抽屉**收起时**的轻量视图：只显示**最后一轮 + 当前会话的待确认**。
// 完整历史（每一轮、每一步的完整输出、审阅意见）仍然只在抽屉里 —— 这里刻意
// 不复刻，否则「关掉抽屉」就变成「换一种方式看全部」，用户反而更累。
// 气泡内容只放用户要重点看的必要信息：人说的话、执行了哪条命令（第一行）、
// 这一轮结论、出错原因、以及需要点一下的确认。**不放完整输出**。
//
// 三条约束（来自需求 4/5，写在这里防止后面的人改回去）：
//   1. 只读快照：不认识 agentStore、不认识 ws、不自己拼帧。审批仍然交给
//      app.js 注入的 onApprove（唯一实现 = approveAgent），与抽屉一条链路。
//   2. 抽屉开着就整列让位（抽屉里本来就有时间线与卡片，两层同时出现等于问两次）；
//      终端空态 / 没有当前会话时也不显示（没有过程可看）。
//   3. 宽度硬要求：静止四分之一终端宽，鼠标移上去才展开（见 components.css 的
//      气泡列段），所以正文字数在这里先截断，不靠 CSS 撑。
//
// 渲染方式是「整段重建」：与抽屉时间线同风格，节点少（最多 40 条），
// 简单可靠；重建前记住是否贴着底部，重建后还原滚动位置，避免每来一帧就把
// 用户手动滚上去的位置弹回底部。

/** 步骤状态符号（逐字与抽屉 ai-drawer.js 的 STEP_GLYPH 一致，不另造一套）。 */
const STATUS_GLYPH = {
  pending: "·",
  running: "◐",
  awaiting: "!",
  done: "✓",
  failed: "✗",
  denied: "✗",
  skipped: "–",
};

/** 最多渲染多少条气泡（超了从最早的丢；待确认永远在最后，所以不会被丢）。 */
const MAX_BUBBLES = 40;

/** 命令 / 步骤正文的截断长度（一行命令通常远小于这个值）。 */
const STEP_TEXT_LIMIT = 80;
/** 结论正文的截断长度（比命令宽一些，但绝不贴整段输出）。 */
const SUMMARY_TEXT_LIMIT = 240;

/** 谁说的一句话（气泡头左侧那一栏，只有两种）。 */
const WHO_HUMAN = "你";
const WHO_AI = "AI";

/** 气泡头右侧的小标签（可选，只给「需要动手」和「出事了」两类加）。 */
const TAG_APPROVAL = "要你确认";
const TAG_ERROR = "出错";

/** 审批帧没发出去时的提示（与 app.js 的 approveAgent 同一句话，逐字）。 */
const APPROVE_FAILED_TEXT = "审批没发出去：连接断了。点状态栏「重连」后重试。";

/** 极小的 DOM 工厂（同 command-orb / ai-drawer 的 el，不引依赖）。 */
function el(tag, attrs = {}, text) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null) continue;
    if (key === "className") node.className = value;
    else node.setAttribute(key, String(value));
  }
  if (text !== undefined) node.textContent = text;
  return node;
}

/** 任何值 → 去掉首尾空白的字符串（非字符串一律当空，不猜）。 */
function pickText(value) {
  if (typeof value !== "string") return "";
  return value.trim();
}

/** 命令的第一行（命令常是多行脚本，气泡里只给用户看第一行）。 */
function firstLine(value) {
  if (typeof value !== "string") return "";
  const line = value.split("\n")[0];
  return typeof line === "string" ? line.trim() : "";
}

/**
 * 创建终端右侧的气泡列。
 *
 * @param {object} [options]
 * @param {Element} options.mount 必需。挂载点（不传就返回空壳，绝不回落到页面根）
 * @param {(payload: {approvalId: string, approved: boolean, scope: "once"|"rest"}) => boolean} [options.onApprove]
 *   与抽屉**同一个** onApprove（app.js 里那份唯一实现，会发 agent.approve 帧）
 * @param {(text: string, tone: string) => void} [options.onNotice] 状态栏提示
 * @param {() => boolean} [options.isDrawerOpen] 抽屉是否打开（由 app.js 传，不猜 DOM 类名）
 * @returns {{ render(snapshot: object): object|null, destroy(): void, get element(): Element|null }}
 */
export default function createAgentBubbles(options = {}) {
  const {
    mount,
    onApprove = () => false,
    onNotice = () => {},
    isDrawerOpen: isDrawerOpenOption = () => false,
  } = options || {};

  // 没有挂载点 → 空壳。绝不回落到页面根：那样气泡会飘到整页底部（旧浮层卡的老毛病），
  // 而「挂在终端里」正是这一批要的语义。
  if (!mount) {
    return {
      render: () => null,
      destroy: () => {},
      get element() {
        return null;
      },
    };
  }

  /**
   * 抽屉开着吗？判断不了就当**开着**（少画一次，比画错一次安全）：
   * isDrawerOpen 由 app.js 读 session store 得到，正常不会抛。
   */
  const isDrawerOpen = () => {
    try {
      return isDrawerOpenOption() === true;
    } catch {
      return true;
    }
  };

  let destroyed = false;

  /* ---------------- DOM（根只建一次，气泡每次重建） ---------------- */

  const root = el("div", {
    "data-role": "agent-bubbles",
    className: "agent-bubbles",
    "data-visible": "false",
  });
  mount.appendChild(root);

  /* ---------------- 审批 ---------------- */

  function notice(text, tone) {
    try {
      onNotice(text, tone);
    } catch {
      // 提示失败不能把点击链炸掉。
    }
  }

  /**
   * 点「执行 / 跳过」的唯一出口：与抽屉完全同一条链路（app.js 的 approveAgent）。
   * onApprove 返回 false = 帧没发出去（连接断了），这里必须明说，不许假装成功。
   */
  function safeApprove(payload) {
    let ok = false;
    try {
      ok = onApprove(payload) === true;
    } catch {
      ok = false;
    }
    if (!ok) notice(APPROVE_FAILED_TEXT, "error");
    return ok;
  }

  /* ---------------- 造一条气泡 ---------------- */

  function buildBubble(spec) {
    const node = el("div", {
      className: "agent-bubble",
      "data-kind": spec.kind,
      ...(spec.status ? { "data-status": spec.status } : {}),
    });

    const head = el("div", { className: "bubble-head" });
    head.append(
      el("span", { className: "bubble-who" }, spec.who),
      el("span", { className: "bubble-glyph" }, spec.glyph || ""),
    );
    if (spec.tag) head.append(el("span", { className: "bubble-tag" }, spec.tag));

    const body = el("div", { className: "bubble-body" }, spec.body || "");
    node.append(head, body);

    // 只有确认卡气泡带按钮：动作永远只有「执行 / 跳过」两个（scope=once，与抽屉默认一致）。
    if (spec.kind === "approval") {
      const approvalId = spec.approvalId;
      const actions = el("div", { className: "bubble-actions" });
      const approve = el(
        "button",
        { type: "button", "data-role": "bubble-approve", className: "bubble-btn" },
        "执行",
      );
      const skip = el(
        "button",
        { type: "button", "data-role": "bubble-skip", className: "bubble-btn" },
        "跳过",
      );
      approve.addEventListener("click", () =>
        safeApprove({ approvalId, approved: true, scope: "once" }),
      );
      skip.addEventListener("click", () =>
        safeApprove({ approvalId, approved: false, scope: "once" }),
      );
      actions.append(approve, skip);
      node.append(actions);
      // 记住这条审批是谁：渲染与点击之间可能来新帧，靠它回传正确的 approvalId。
      if (approvalId) node.dataset.approvalId = String(approvalId);
    }

    return node;
  }

  /* ---------------- 渲染 ---------------- */

  /**
   * 画一遍（幂等；纯读 snapshot，不改任何状态）。
   * @param {object} [snapshot] agentStore.getSnapshot() 的形状
   * @returns {{visible: boolean, count: number}|null}
   */
  function render(snapshot) {
    if (destroyed) return null;
    const data = snapshot || {};

    // 可见性：抽屉关着 + 有当前会话 + 至少一轮。
    const visible =
      !isDrawerOpen() && data.currentSessionId && Array.isArray(data.turns) && data.turns.length > 0;
    root.dataset.visible = visible ? "true" : "false";
    if (!visible) {
      root.textContent = "";
      return { visible: false, count: 0 };
    }

    // 整段重建前先记「用户是不是贴着底部看」，重建后还原，避免每帧打断滚动。
    const atBottom = root.scrollTop + root.clientHeight >= root.scrollHeight - 24;
    root.textContent = "";

    const turns = Array.isArray(data.turns) ? data.turns : [];
    // 只看最后一轮：历史在抽屉里，这里不抢那份活。
    const turn = turns[turns.length - 1] || {};
    const bubbles = [];

    // 1) 人说的话
    const question = pickText(turn.question);
    if (question) {
      bubbles.push(
        buildBubble({ kind: "human", who: WHO_HUMAN, glyph: "", body: question }),
      );
    }

    // 2) AI 的每一步（命令第一行 / userText，最多 80 字）
    const steps = Array.isArray(turn.steps) ? turn.steps : [];
    for (const step of steps) {
      if (!step) continue;
      const status = typeof step.status === "string" && STATUS_GLYPH[step.status] ? step.status : "pending";
      const userText = pickText(step.userText);
      const body = (userText || firstLine(step.command)).slice(0, STEP_TEXT_LIMIT);
      bubbles.push(
        buildBubble({
          kind: "step",
          status,
          who: WHO_AI,
          glyph: STATUS_GLYPH[status],
          tag: status === "awaiting" ? TAG_APPROVAL : "",
          body,
        }),
      );
    }

    // 3) 这一轮的结论（最多 240 字）
    const summary = pickText(turn.summary);
    if (summary) {
      bubbles.push(
        buildBubble({
          kind: "summary",
          who: WHO_AI,
          glyph: STATUS_GLYPH.done,
          body: summary.slice(0, SUMMARY_TEXT_LIMIT),
        }),
      );
    }

    // 4) 出错（AI 内核的 userText 优先，没有才给 code —— 同样只说一句，不贴栈）
    if (data.error) {
      const body = pickText(data.error.userText) || pickText(data.error.code);
      bubbles.push(
        buildBubble({
          kind: "error",
          who: WHO_AI,
          glyph: STATUS_GLYPH.failed,
          tag: TAG_ERROR,
          body,
        }),
      );
    }

    // 5) 当前会话的待确认（永远排在最后：它们才是要用户动手的那几条）
    const pending = Array.isArray(data.sessionPending) ? data.sessionPending : [];
    for (const approval of pending) {
      if (!approval) continue;
      const body =
        pickText(approval.why) || firstLine(approval.command).slice(0, STEP_TEXT_LIMIT);
      bubbles.push(
        buildBubble({
          kind: "approval",
          status: "awaiting",
          who: WHO_AI,
          glyph: STATUS_GLYPH.awaiting,
          tag: TAG_APPROVAL,
          body,
          approvalId: approval.approvalId,
        }),
      );
    }

    // 最多 40 条：超了从最早的丢。
    const keep = bubbles.length > MAX_BUBBLES ? bubbles.slice(bubbles.length - MAX_BUBBLES) : bubbles;
    if (keep.length > 0) root.append(...keep);
    if (atBottom) root.scrollTop = root.scrollHeight;

    return { visible: true, count: keep.length };
  }

  return {
    render,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      root.remove();
    },
    /** 只读：给探针 / 调试用（不参与业务逻辑）。 */
    get element() {
      return root;
    },
  };
}

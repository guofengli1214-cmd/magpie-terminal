// toast 栈（TASK-V3-C §6.3）：右下角常驻不自动消失的「需要确认」通知。
//
// 规则（不许退化）：
// - 每条 pendingApproval 一条 toast，文案「需要确认：<command>」
// - **不自动消失**：用户点「去确认」或关闭才会消失
// - 「去确认」→ 打开抽屉 + 滚到审批卡 + 该条 toast 移除
// - 栈固定右下角，宽度 ≤ 360px，z-index 高于状态栏（见 layout.css）
//
// data-role：toast / toast-stack / toast-text / toast-action / toast-close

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

export default function createToastStack(elements) {
  const host = elements.host;
  const agentStore = elements.agentStore;
  const sessionStore = elements.sessionStore || null;
  const onGoConfirm =
    typeof elements.onGoConfirm === "function" ? elements.onGoConfirm : () => {};

  // approvalId -> 节点。按 id 复用，不重复插。
  const nodes = new Map();
  let unsubscribe = null;
  let unsubscribeSession = null;

  /* ------------------------- 0.5.0-X1：高度上报 -------------------------
   * 气泡列是 position:absolute 钉在右下角的，toast 栈（position:fixed，z-index 更高）
   * 一出来就压在确认卡上，"执行" 按钮点不到（1440×900 重叠 76%，380px 重叠 100%）。
   * 解决办法：这里把 toast 栈的实测高度写进 :root 的 --toast-stack-h，
   * 气泡列用 calc() 把自己整体抬上去（见 components.css 的 .agent-bubbles）。
   * 与 app/ui/file-panel.js 写 --file-panel-h 是同一套做法。 */
  let lastStackHeight = null; // null = 还没写过，首轮必写
  let resizeObserver = null;

  function publishStackHeight() {
    if (!host) return;
    let height = 0;
    try {
      height = Math.round(host.getBoundingClientRect().height) || 0;
    } catch {
      height = 0;
    }
    const value = height > 0 ? `${height}px` : "0px";
    if (value === lastStackHeight) return; // 值未变不重复写
    lastStackHeight = value;
    try {
      document.documentElement.style.setProperty("--toast-stack-h", value);
    } catch {
      // 忽略：拿不到 document.documentElement 时只是不上报，不影响 toast 本身。
    }
  }

  /** 下一帧再量：render 刚插完节点，本帧的 offsetHeight 还可能没结算。 */
  function publishStackHeightSoon() {
    if (!host) return;
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(publishStackHeight);
    else publishStackHeight();
  }

  function removeToast(approvalId) {
    const node = nodes.get(approvalId);
    if (!node) return;
    node.remove();
    nodes.delete(approvalId);
    // 0.5.0-X1：栈变矮/空了也要立刻把归位告诉气泡列（关闭按钮不经过 render）。
    publishStackHeightSoon();
  }

  function buildToast(approval) {
    const node = el("div", {
      "data-role": "toast",
      "data-approval-id": approval.approvalId,
      className: "toast",
      role: "alert",
    });

    const dot = el("span", { className: "toast-dot", "aria-hidden": "true" }, "!");
    node.appendChild(dot);

    const body = el("div", { className: "toast-body" });
    const text = el("div", { "data-role": "toast-text", className: "toast-text" });
    // 命令单独用 code 包一层，但整条文案仍然可读作「需要确认：xxx」。
    text.appendChild(document.createTextNode("需要确认："));
    text.appendChild(el("code", { className: "toast-command" }, approval.command || "（命令未提供）"));
    body.appendChild(text);

    if (approval.why) {
      body.appendChild(el("div", { className: "toast-why" }, approval.why));
    }
    node.appendChild(body);

    const actions = el("div", { className: "toast-actions" });
    const action = el("button", { type: "button", "data-role": "toast-action" }, "去确认");
    action.addEventListener("click", () => {
      onGoConfirm(approval.approvalId);
      removeToast(approval.approvalId);
    });
    const close = el(
      "button",
      { type: "button", "data-role": "toast-close", className: "toast-close", title: "关闭这条通知" },
      "×",
    );
    close.addEventListener("click", () => removeToast(approval.approvalId));
    actions.append(action, close);
    node.appendChild(actions);

    // 点 toast 本体也直接去确认（用户视角最顺的那条路）。
    body.addEventListener("click", () => {
      onGoConfirm(approval.approvalId);
      removeToast(approval.approvalId);
    });
    return node;
  }

  function clearAll() {
    for (const id of [...nodes.keys()]) removeToast(id);
  }

  function render(snapshot) {
    // 抽屉展开时用户就在会话区里看得到审批卡，不再弹右下角通知。
    // 只清空渲染出来的节点，agentStore 里的待确认数据原封不动；
    // 抽屉一关（sessionStore 订阅触发重渲染）就重新出现。
    if (snapshot.aiOpen === true) {
      clearAll();
      host.setAttribute("data-empty", "true");
      publishStackHeightSoon();
      return;
    }

    const pending = snapshot.pendingApprovals || [];
    const alive = new Set(pending.map((item) => item.approvalId));

    // 已被处理掉的（批准/拒绝/超时）→ 撤掉对应 toast。
    for (const id of [...nodes.keys()]) {
      if (!alive.has(id)) removeToast(id);
    }

    // 新增的 → 追加。
    for (const approval of pending) {
      if (nodes.has(approval.approvalId)) continue;
      const node = buildToast(approval);
      nodes.set(approval.approvalId, node);
      host.appendChild(node);
    }

    if (pending.length === 0) host.setAttribute("data-empty", "true");
    else host.removeAttribute("data-empty");

    publishStackHeightSoon();
  }

  /** agentStore 的快照不含 aiOpen：合并会话 store 的当前值后再渲染。 */
  function renderNow() {
    const snapshot = agentStore.getSnapshot();
    const aiOpen = sessionStore ? sessionStore.getSnapshot().aiOpen === true : false;
    render({ ...snapshot, aiOpen });
  }

  return {
    init() {
      // 先发布 0px：避免上一轮残留的值把气泡列顶在半空。
      publishStackHeight();
      if (host && typeof ResizeObserver === "function") {
        resizeObserver = new ResizeObserver(() => publishStackHeight());
        try {
          resizeObserver.observe(host);
        } catch {
          resizeObserver = null;
        }
      }
      // 视口变化时 toast 栈可能换行变高/变矮，兜底再量一次。
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("resize", publishStackHeight);
      }
      unsubscribe = agentStore.subscribe(renderNow);
      if (sessionStore && typeof sessionStore.subscribe === "function") {
        unsubscribeSession = sessionStore.subscribe(renderNow);
      }
      renderNow();
    },
    /** 供「去确认」之外的入口用（比如抽屉里批准后手动清）。 */
    clear(approvalId) {
      removeToast(approvalId);
    },
    dispose() {
      if (resizeObserver) {
        try {
          resizeObserver.disconnect();
        } catch {
          // 忽略。
        }
        resizeObserver = null;
      }
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("resize", publishStackHeight);
      }
      if (unsubscribe) unsubscribe();
      unsubscribe = null;
      if (unsubscribeSession) unsubscribeSession();
      unsubscribeSession = null;
      clearAll();
    },
  };
}

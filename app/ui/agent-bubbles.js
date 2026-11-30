// 终端右侧的 AI 气泡列（0.5.0 前端·气泡重写）。
//
// 用户定稿的交互（原话）：「鼠标不放过去只展示消息类型，不用展示内容，鼠标放过去
// 展示所有信息，包括卡片，确认卡，等等等等展示完整的信息，还有用户操作起来一定
// 要感到顺滑」。所以：
//
//   收起态（鼠标不在气泡列上）—— 每条气泡只露「谁说的 + 类型标签 + 状态符号」，
//     一个字正文都不露（`.bubble-body` 由 CSS `display:none` 藏起来，见
//     components.css 的气泡段）。高度约 18–22px。
//   展开态（`:hover` / `:focus-within`）—— 完整信息：命令全文、Markdown 正文、
//     diff 卡片、审阅角标与自动放行理由、确认卡（完整内容 + 执行 / 跳过）。
//
// 三条约束（写在这里防止后面的人改回去）：
//   1. 只读快照：不认识 agentStore、不认识 ws、不自己拼帧。审批仍然交给
//      app.js 注入的 onApprove（唯一实现 = approveAgent），与抽屉一条链路。
//   2. 抽屉开着就整列让位（抽屉里本来就有时间线与卡片，两层同时出现等于问两次）；
//      终端空态 / 没有当前会话时也不显示（没有过程可看）。
//   3. 顺滑：宽度/高度一律没有 transition / animation（见 components.css）；
//      整列 pointer-events:auto（鼠标落在气泡之间的缝隙里也不会「缩小」闪一下）；
//      滚动位置绝不被重建抹掉。
//
// 渲染方式是**增量**的（0.5.0 的根修）：维护 `rows`（key → 行），每帧只
//   ① 改变了内容的行（原地改文本节点，绝不 replaceChild 整条）；
//   ② 删掉列表里没有的行；
//   ③ 按顺序 insertBefore 补上新行。
// **render() 里绝不清空 root**：每帧把根节点掏空再建一遍，会把用户往上翻的滚动位置、
// 正在悬停展开的那一条全抹掉（0.4.0「滚不动」的根因）。清空只发生在 destroy() 里。
//
// 只渲染**最后一轮**也一并修掉（0.5.0）：所有轮次都画，超了 MAX_BUBBLES 才从最早的丢。

// 相对路径（不是 `/vendor/...`）：浏览器里解析成同一个 URL（静态服务前缀已放行
// `/vendor/`），而 `node --test` 直接 import 本文件时也能解析 —— 以 `/` 开头的路径在
// Node 里是文件系统根，会 ENOENT。
import { renderMarkdown } from "../vendor/markdown/markdown.js";

// 0.5.0：diff 卡片、审阅角标、自动放行理由都不重写 —— 抽屉里那套是唯一实现。
// 这三个都是 ai-drawer.js 的**模块级导出**（纯函数，不依赖 createAiDrawer 的闭包），
// 所以这里 import 不会把抽屉的 DOM 或状态一起拖进来。
import { buildDiffBlock, toReviewView, reviewHeadline } from "./ai-drawer.js";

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

/** markdown 渲染结果的小缓存上限（与 ai-drawer.js 的 MARKDOWN_CACHE_MAX 同值）。 */
const MARKDOWN_CACHE_MAX = 64;

/** 谁说的一句话（气泡头左侧那一栏，只有两种）。 */
const WHO_HUMAN = "你";
const WHO_AI = "AI";

/** 收起态显示的类型标签（逐字：用户看到的「消息类型」就是这几个词）。 */
const TAG_HUMAN = "你";
const TAG_STEP_COMMAND = "AI · 命令";
const TAG_STEP_EDIT = "AI · 改文件";
const TAG_STEP_NOTE = "AI · 说明";
const TAG_SUMMARY = "AI · 回复";
const TAG_ERROR = "出错";
const TAG_APPROVAL = "要你确认";
const TAG_APPROVAL_EDIT = "要你确认改文件";

/** 审阅四态（与抽屉的角标同一套取值；CSS 按它上色）。 */
const RISK_STATES = ["safe", "caution", "danger"];
const RISK_LABEL = {
  safe: "审阅：安全",
  caution: "审阅：需要注意",
  danger: "审阅：危险",
  none: "审阅：未审阅",
};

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

/** 对象/标量 → 稳定的签名字符串（只用于「这条要不要重画」的判断，不参与显示）。 */
function safeJson(value) {
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value);
  } catch {
    // 循环引用之类：宁可按「每次都要重画」处理，也不许抛。
    return "";
  }
}

/**
 * 一条气泡的「内容签名」。
 *
 * 刻意**不含 status**：状态每帧都可能从 running 变 done，那只需要改 `data-status`
 * 与符号一个字，正文不用重画（见 updateRow）。
 */
function signatureOf(spec) {
  return [
    spec.kind,
    spec.who,
    spec.tag,
    spec.heading,
    spec.bodyText,
    spec.md ? "md" : "text",
    safeJson(spec.diff),
    safeJson(spec.review),
    safeJson(spec.approval),
  ].join("\u0001");
}

/** 清空一个节点的子节点（只在「这条的内容真的变了」时用，不动节点本身）。 */
function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  node.textContent = "";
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

  /* ---------------- DOM（根只建一次，行由 rows 增量维护） ---------------- */

  const root = el("div", {
    "data-role": "agent-bubbles",
    className: "agent-bubbles",
    "data-visible": "false",
  });
  mount.appendChild(root);

  /** key → { node, head, who, glyph, tag, body, sig }。这是「不重建」的全部秘密。 */
  const rows = new Map();

  /**
   * markdown 渲染结果的小缓存（text → html|null），写法照抄 ai-drawer.js 的
   * markdownCache：命中直接用，超过 64 条就整块清掉（清空不会错，只是下次重算）。
   * 为什么要缓存：流式期间每来一个帧都会 render 一次，同一条结论会被反复渲染。
   */
  const markdownCache = new Map();

  /** 一段正文 → 安全 HTML；渲染不可用（返回 null）必须降级 textContent。 */
  function markdownOf(text) {
    if (typeof text !== "string") return null;
    if (markdownCache.has(text)) return markdownCache.get(text);
    const html = renderMarkdown(text);
    if (markdownCache.size >= MARKDOWN_CACHE_MAX) markdownCache.clear();
    markdownCache.set(text, html);
    return html;
  }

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

  /* ---------------- 审阅 / diff（都用抽屉那套现成的） ---------------- */

  /** 一句话审阅结论（自动放行理由就是它，逐字，不自己拼）。 */
  function headlineOf(review) {
    try {
      const text = reviewHeadline(review);
      return typeof text === "string" ? text : "";
    } catch {
      return "";
    }
  }

  /** 审阅四态（safe / caution / danger / none）。 */
  function riskOf(source) {
    let view = null;
    try {
      view = toReviewView(source);
    } catch {
      view = null;
    }
    const risk = view && view.risk;
    return RISK_STATES.includes(risk) ? risk : "none";
  }

  /** diff 对象 → `<details class="bubble-diff">` 卡（渲染器仍是抽屉的 buildDiffBlock）。 */
  function buildBubbleDiff(diff) {
    if (!diff || typeof diff !== "object") return null;
    try {
      const block = buildDiffBlock(diff);
      if (!block) return null;
      const box = el("details", { className: "bubble-diff" });
      const added = Number(diff.added) || 0;
      const removed = Number(diff.removed) || 0;
      box.appendChild(
        el("summary", { className: "bubble-diff-sum" }, `改动 +${added} −${removed}`),
      );
      box.appendChild(block);
      // 展开态本来就是「看全部」：差异直接摊开，不再多一次点击。
      box.open = true;
      return box;
    } catch {
      // 老服务端 / 老会话文件里的 diff 字段可能不完整：跳过，绝不许因此抛错。
      return null;
    }
  }

  /* ---------------- 造一条 / 更新一条 ---------------- */

  /** 正文里的「业务信息」块（命令、正文、diff、审阅、确认卡细节）。 */
  function fillBody(body, spec) {
    clearNode(body);

    // 命令 / 路径：等宽、换行、**不截断**（收起态整块被 CSS 藏起来，不用为长度牺牲信息）。
    if (spec.heading) {
      body.appendChild(el("pre", { className: "bubble-command" }, spec.heading));
    }

    // 正文：Markdown（summary / error / step.output）或纯文本（用户的话、why）。
    if (spec.md && spec.bodyText) {
      const md = el("div", { className: "bubble-md", "data-role": "bubble-md" });
      const html = markdownOf(spec.bodyText);
      if (html === null) {
        // 渲染不可用（库缺失 / 清洗判定危险）→ 降级纯文本，消息一字不少。
        md.textContent = spec.bodyText;
      } else {
        // html 已经过 DOMPurify（白名单标签/属性）+ 本项目的危险形态闸门。
        md.innerHTML = html;
      }
      body.appendChild(md);
    } else if (spec.bodyText) {
      body.appendChild(el("div", { className: "bubble-text" }, spec.bodyText));
    }

    // 已执行步骤的审阅角标：一句话（AI 自己放行 / 按你的授权放行 / 问过你）。
    if (spec.kind !== "approval" && spec.review) {
      const headline = headlineOf(spec.review);
      if (headline) {
        body.appendChild(
          el("div", { className: "bubble-review", "data-review": riskOf(spec.review) }, headline),
        );
      }
    }

    // 确认卡：风险角标 + 为什么问你 + 自动放行理由 + 审阅判断 + 元信息。
    if (spec.approval) {
      for (const node of approvalNodes(spec.approval)) body.appendChild(node);
    }

    const diffNode = buildBubbleDiff(spec.diff);
    if (diffNode) body.appendChild(diffNode);
  }

  /** 确认卡气泡里除了命令 / why / diff 之外的那些行。 */
  function approvalNodes(approval) {
    const out = [];
    let view = null;
    try {
      view = toReviewView(approval);
    } catch {
      view = null;
    }
    const risk = riskOf(approval);
    const effect = view && typeof view.effect === "string" ? view.effect : "";
    out.push(
      el(
        "div",
        { className: "bubble-review", "data-review": risk },
        effect ? `${RISK_LABEL[risk]} · ${effect}` : RISK_LABEL[risk],
      ),
    );
    // 「为什么问你」：toReviewView 已经把 confirmWhy / reason / reviewReason 归一。
    if (view && view.confirmWhy) {
      out.push(el("p", { className: "bubble-note" }, `为什么问你：${view.confirmWhy}`));
    }
    // 自动放行理由：逐字用 reviewHeadline 的返回串，**不自己拼**。
    const headline = headlineOf(approval);
    if (headline) {
      out.push(el("div", { className: "bubble-review", "data-review": risk }, headline));
    }
    if (view && view.justification) {
      out.push(el("p", { className: "bubble-note" }, `审阅判断：${view.justification}`));
    }
    const meta = [];
    if (view && view.reversible === true) meta.push("可回退");
    else if (view && view.reversible === false) meta.push("不可回退");
    if (view && view.reviewModel) meta.push(`审核 AI · ${view.reviewModel}`);
    if (meta.length > 0) out.push(el("p", { className: "bubble-meta" }, meta.join(" · ")));
    return out;
  }

  /**
   * 建一条新气泡。
   *
   * 结构：agent-bubble[data-kind][data-status?]
   *         → bubble-head（你/AI · 符号 · 类型标签）
   *         → bubble-body（正文，收起态由 CSS 藏起来）
   *         → bubble-actions（只有确认卡有：执行 / 剩下的都自动执行 / 跳过）
   */
  function buildBubble(spec) {
    const node = el("div", {
      className: "agent-bubble",
      "data-kind": spec.kind,
      ...(spec.status ? { "data-status": spec.status } : {}),
    });
    if (spec.title) node.setAttribute("title", spec.title);

    const head = el("div", { className: "bubble-head" });
    const who = el("span", { className: "bubble-who" }, spec.who);
    const glyph = el("span", { className: "bubble-glyph" }, spec.glyph || "");
    const tag = el("span", { className: "bubble-tag" }, spec.tag || "");
    head.append(who, glyph, tag);

    const body = el("div", { className: "bubble-body" });
    fillBody(body, spec);
    node.append(head, body);

    const row = { node, head, who, glyph, tag, body, sig: signatureOf(spec) };

    // 只有确认卡气泡带按钮：执行 / 剩下的都自动执行 / 跳过（与抽屉同一套 payload）。
    // 0.5.0 缺陷 Y：走查里用户在气泡上一条条点了 165 次，因为这里没有 rest。
    // 「执行」与「跳过」仍是 scope=once，与抽屉默认一致。
    if (spec.kind === "approval") {
      const approvalId = spec.approval ? spec.approval.approvalId : undefined;
      const actions = el("div", { className: "bubble-actions" });
      const approve = el(
        "button",
        { type: "button", "data-role": "bubble-approve", className: "bubble-btn" },
        "执行",
      );
      const rest = el(
        "button",
        { type: "button", "data-role": "bubble-rest", className: "bubble-btn" },
        "剩下的都自动执行",
      );
      const skip = el(
        "button",
        { type: "button", "data-role": "bubble-skip", className: "bubble-btn" },
        "跳过",
      );
      approve.addEventListener("click", () =>
        safeApprove({ approvalId, approved: true, scope: "once" }),
      );
      rest.addEventListener("click", () =>
        safeApprove({ approvalId, approved: true, scope: "rest" }),
      );
      skip.addEventListener("click", () =>
        safeApprove({ approvalId, approved: false, scope: "once" }),
      );
      // 顺序与抽屉一致：执行 / 剩下的都自动执行 / 跳过。
      actions.append(approve, rest, skip);
      node.append(actions);
      // 记住这条审批是谁：渲染与点击之间可能来新帧，靠它回传正确的 approvalId。
      if (approvalId) node.dataset.approvalId = String(approvalId);
    }

    return row;
  }

  /**
   * 原地刷新一条已经存在的行。
   *
   * 状态与符号每帧都对一次（便宜、只改一个属性 + 一个文本节点）；
   * 内容签名变了才动正文 —— 而且只清该行的 body，**不换整条节点**，
   * 所以悬停展开状态、用户正在看的滚动位置都不会跳。
   */
  function updateRow(row, spec) {
    if (spec.status) {
      if (row.node.dataset.status !== spec.status) row.node.dataset.status = spec.status;
      row.node.setAttribute("data-status", spec.status);
    } else if (row.node.getAttribute("data-status") !== null) {
      row.node.removeAttribute("data-status");
      delete row.node.dataset.status;
    }
    const glyphText = spec.glyph || "";
    if (row.glyph.textContent !== glyphText) row.glyph.textContent = glyphText;

    const sig = signatureOf(spec);
    if (sig === row.sig) return;
    row.sig = sig;
    if (row.who.textContent !== spec.who) row.who.textContent = spec.who;
    if (row.tag.textContent !== (spec.tag || "")) row.tag.textContent = spec.tag || "";
    if (spec.title) row.node.setAttribute("title", spec.title);
    fillBody(row.body, spec);
  }

  /* ---------------- specs（快照 → 要画什么） ---------------- */

  function roundOf(turn, index) {
    const round = Number(turn && turn.round);
    return Number.isFinite(round) ? round : index;
  }

  /** 一轮里 AI 的一步。 */
  function stepSpec(round, step) {
    const status =
      typeof step.status === "string" && STATUS_GLYPH[step.status] ? step.status : "pending";
    const kind = typeof step.kind === "string" ? step.kind : "";
    const tag =
      kind === "edit" ? TAG_STEP_EDIT : kind === "note" ? TAG_STEP_NOTE : TAG_STEP_COMMAND;
    // heading = AI 说的 userText，没有才用命令原文 / 改文件路径（**不截断**：
    // 收起态整块正文被 CSS 藏起来，展开态要看全文）。
    const heading =
      pickText(step.userText) ||
      (kind === "edit" ? pickText(step.editPath) : "") ||
      pickText(step.command);
    return {
      key: `${round}:step:${step.stepId || step.index}`,
      kind: "step",
      who: WHO_AI,
      tag,
      status,
      glyph: STATUS_GLYPH[status],
      title: tag,
      heading,
      // 完整输出（不是摘要）：展开态就该看到全部。
      bodyText: typeof step.output === "string" ? step.output : "",
      md: true,
      diff: step.diff && typeof step.diff === "object" ? step.diff : null,
      review: step.review && typeof step.review === "object" ? step.review : null,
      approval: null,
    };
  }

  /** 一条待确认（确认卡）。 */
  function approvalSpec(round, approval) {
    const approvalId = approval.approvalId;
    const tag = approval.kind === "edit" ? TAG_APPROVAL_EDIT : TAG_APPROVAL;
    const heading = pickText(approval.command) || pickText(approval.path) || pickText(approval.heading);
    return {
      key: `${round}:approval:${approvalId}`,
      kind: "approval",
      who: WHO_AI,
      tag,
      // 待确认没有 step.status：不写 data-status（颜色由 [data-kind="approval"] 给）。
      status: "",
      glyph: STATUS_GLYPH.awaiting,
      title: tag,
      heading,
      // why 也照实显示（确认卡第一句人话）。
      bodyText: pickText(approval.why),
      md: false,
      diff: approval.diff && typeof approval.diff === "object" ? approval.diff : null,
      review: approval,
      approval,
    };
  }

  /**
   * 快照 → specs（按轮次顺序 + 轮内顺序）。
   *
   * 顺序：每轮 human（question）→ 每步 step → summary（summary 优先，流式期间
   * 用 streamText）→ error → 该轮 sessionPending 里的审批。
   * key 是稳定串，所以同一份输入第二次 render 一行都不会换节点。
   */
  function buildSpecs(data) {
    const specs = [];
    const turns = Array.isArray(data.turns) ? data.turns : [];
    const pending = Array.isArray(data.sessionPending) ? data.sessionPending : [];
    const lastRound = turns.length > 0 ? roundOf(turns[turns.length - 1], turns.length - 1) : null;

    // 待确认按轮次分组（approval.round 服务端有就给；没有就挂到最后一轮）。
    const byRound = new Map();
    const loose = [];
    for (const approval of pending) {
      if (!approval) continue;
      const round = Number.isFinite(Number(approval.round)) ? Number(approval.round) : lastRound;
      if (round === null) {
        loose.push(approval);
        continue;
      }
      if (!byRound.has(round)) byRound.set(round, []);
      byRound.get(round).push(approval);
    }

    const seenRounds = new Set();
    turns.forEach((turn, index) => {
      if (!turn) return;
      const round = roundOf(turn, index);
      seenRounds.add(round);

      // 1) 人说的话（完整，不截断；收起态由 CSS 藏正文）
      const question = pickText(turn.question);
      if (question) {
        specs.push({
          key: `${round}:human`,
          kind: "human",
          who: WHO_HUMAN,
          tag: TAG_HUMAN,
          status: "",
          glyph: "",
          title: TAG_HUMAN,
          heading: "",
          bodyText: question,
          md: false,
          diff: null,
          review: null,
          approval: null,
        });
      }

      // 2) AI 的每一步
      const steps = Array.isArray(turn.steps) ? turn.steps : [];
      for (const step of steps) {
        if (!step) continue;
        specs.push(stepSpec(round, step));
      }

      // 3) 这一轮的结论（流式期间 streamText 就是当前的正文）
      const summary = pickText(turn.summary) || pickText(turn.streamText);
      if (summary) {
        specs.push({
          key: `${round}:summary`,
          kind: "summary",
          who: WHO_AI,
          tag: TAG_SUMMARY,
          status: "done",
          glyph: STATUS_GLYPH.done,
          title: TAG_SUMMARY,
          heading: "",
          bodyText: summary,
          md: true,
          diff: null,
          review: null,
          approval: null,
        });
      }

      // 4) 出错（data.error 是当前会话的错误，记在最后一轮上）
      if (data.error && round === lastRound) {
        const bodyText = pickText(data.error.userText) || pickText(data.error.code);
        specs.push({
          key: `${round}:error`,
          kind: "error",
          who: WHO_AI,
          tag: TAG_ERROR,
          status: "failed",
          glyph: STATUS_GLYPH.failed,
          title: TAG_ERROR,
          heading: "",
          bodyText,
          md: true,
          diff: null,
          review: null,
          approval: null,
        });
      }

      // 5) 这一轮的待确认（永远排在该轮最后：它们才是要用户动手的那几条）
      for (const approval of byRound.get(round) || []) specs.push(approvalSpec(round, approval));
    });

    // 轮次对不上的待确认不许丢：补在最后（它们仍然要用户点一下）。
    for (const [round, list] of byRound) {
      if (seenRounds.has(round)) continue;
      for (const approval of list) specs.push(approvalSpec(round, approval));
    }
    for (const approval of loose) specs.push(approvalSpec(lastRound === null ? 0 : lastRound, approval));

    return specs;
  }

  /* ---------------- 渲染 ---------------- */

  /**
   * 画一遍（幂等；纯读 snapshot，不改任何状态）。
   * @param {object} [snapshot] agentStore.getSnapshot() 的形状
   * @returns {{visible: boolean, count: number}|null}
   */
  function render(snapshot) {
    if (destroyed) return null;
    const data = snapshot && typeof snapshot === "object" ? snapshot : {};

    // 可见性：抽屉关着 + 有当前会话 + 至少一轮。
    const visible =
      !isDrawerOpen() && data.currentSessionId && Array.isArray(data.turns) && data.turns.length > 0;
    root.dataset.visible = visible ? "true" : "false";
    if (!visible) {
      // 不可见**不清空 DOM**：CSS 已经 display:none，留着下次直接恢复（滚动位置也留着）。
      const count = rows.size;
      root.dataset.count = String(count);
      return { visible: false, count };
    }

    // 用户是不是贴着底部看？（只在贴底时跟随到底，绝不主动改 scrollTop）
    const atBottom = root.scrollTop + root.clientHeight >= root.scrollHeight - 24;

    const specs = buildSpecs(data);
    // 最多 40 条：超了从**最早**的丢（最后那几条要用户动手的永远不会被丢）。
    const keep = specs.length > MAX_BUBBLES ? specs.slice(specs.length - MAX_BUBBLES) : specs;
    const wanted = new Set(keep.map((spec) => spec.key));

    // 1) 列表里没有的 key：删掉（DOM + Map）
    for (const [key, row] of rows) {
      if (wanted.has(key)) continue;
      row.node.remove();
      rows.delete(key);
    }

    // 2) 按顺序：已在的原位刷新（必要时挪位），新的 insertBefore 插进来
    let ref = root.firstChild || null;
    for (const spec of keep) {
      let row = rows.get(spec.key);
      if (!row) {
        row = buildBubble(spec);
        rows.set(spec.key, row);
        root.insertBefore(row.node, ref);
      } else {
        updateRow(row, spec);
        if (row.node !== ref) root.insertBefore(row.node, ref);
      }
      ref = row.node.nextSibling || null;
    }

    if (atBottom) root.scrollTop = root.scrollHeight;

    const count = keep.length;
    root.dataset.count = String(count);
    return { visible: true, count };
  }

  return {
    render,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      rows.clear();
      // destroy() 是**唯一**清空 DOM 的地方（组件都销毁了，滚动位置无需保留），
      // 而且走 clearNode：render() 里永远不许出现整段清空那一行。
      clearNode(root);
      root.remove();
    },
    /** 只读：给探针 / 调试用（不参与业务逻辑）。 */
    get element() {
      return root;
    },
  };
}

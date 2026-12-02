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

// 0.5.0 D6：气泡里的「放大」复用抽屉那套放大层（同一个模块，不同的挂载点）。
import createCardZoom from "./card-zoom.js";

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

/**
 * index.html 里的放大层宿主（`.main` 里、气泡列挂载点之后、把手之前）。
 *
 * 为什么模块自己找、而不要求 app.js 传：app.js 不在本卡的允许改动清单里
 * （0.5.0 R2 §3），而挂载点已经写进 index.html —— 组件找不到它才退化成「没有放大按钮」。
 * 找不到（测试 / 精简页面）时返回 null —— 绝不回落到页面根（`<body>`：
 * 那样放大层会飘到整页底部，正是旧浮层卡的老毛病）。
 */
function findZoomHost() {
  try {
    if (typeof document === "undefined" || !document || typeof document.querySelector !== "function") {
      return null;
    }
    return document.querySelector('[data-role="agent-card-zoom-host"]');
  } catch {
    return null;
  }
}

/** 气泡内放大按钮的标签（逐字，与抽屉一致）。 */
const ZOOM_BUTTON_LABEL = "放大查看这张卡片";
const ZOOM_BUTTON_GLYPH = "⤢";

/**
 * 展开 / 收起时把「用户正在读的那一条」钉在原位（0.5.0 D3）。
 *
 * 纯函数，不碰 DOM：给定锚点元素在**变化前**的视口 top、**变化后**的视口 top
 * 与变化前的 scrollTop，算出「要让锚点不动，scrollTop 该是多少」。
 *
 * 判定线与 CARD K1/K2 一致：位移 ≤ 1px 不算跳（亚像素与滚动条取整都会 ±1）；
 * 任何非有限值一律返回 null（调用方据此什么都不做，绝不把 scrollTop 写成 NaN）。
 *
 * @param {{anchorTop?: number, newTop?: number, scrollTop?: number}} input
 * @returns {number|null} 新的 scrollTop；不需要补偿时 null。
 */
export function computeExpandAnchor(input) {
  // `= {}` 只在 undefined 时生效，null 会直接炸 —— 调用方（探针 / 测试 / 事件边角）
  // 传 null 是很容易发生的，而这里「算不出来」的正确回话就是 null，不是抛。
  const source = input && typeof input === "object" ? input : {};
  const anchorTop = Number(source.anchorTop);
  const newTop = Number(source.newTop);
  const scrollTop = Number(source.scrollTop);
  if (!Number.isFinite(anchorTop) || !Number.isFinite(newTop) || !Number.isFinite(scrollTop)) {
    return null;
  }
  const delta = newTop - anchorTop;
  if (!Number.isFinite(delta) || Math.abs(delta) <= 1) return null;
  const next = scrollTop + delta;
  if (!Number.isFinite(next)) return null;
  // 浏览器会把越界的 scrollTop 自己夹回 [0, scrollHeight-clientHeight]，
  // 这里不预夹：夹了反而与真实滚动位置差一截（K2 要的是 ±2）。
  return next;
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
    zoomMount = null,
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
    // 0.5.0 N6：列容器可被**脚本**聚焦（Alt+Escape 之类不需要），但**不进 Tab 序列**。
    // 键盘入口是 Alt+B（见 onWindowKeyDown）：终端的 Tab 属于 shell 补全，绝不能抢。
    tabindex: "-1",
  });
  mount.appendChild(root);

  /**
   * 气泡里的放大层（0.5.0 D6）。
   *
   * 挂载点优先用注入的 zoomMount，其次自己找 index.html 里的
   * `[data-role="agent-card-zoom-host"]`（.main 里，气泡列之后、把手之前）——
   * **不能**挂进气泡列自己：列是 overflow-y:auto，绝对定位的遮罩会被裁在列宽 25% 里。
   * 两处都拿不到时 cardZoom 为 null，气泡就不画放大按钮（点了没反应比没有按钮更坏）。
   */
  const zoomHost = zoomMount || findZoomHost();
  const cardZoom = zoomHost ? createCardZoom({ mount: zoomHost }) : null;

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

  /* ---------------- 键盘路径（0.5.0 D4） ---------------- */

  /**
   * 切「固定展开」（`data-pinned`）。
   *
   * 收起态的正文只靠 `:hover` / `:focus-within` 打开 —— 而收起态里唯一能聚焦的
   * 就是气泡自己（按钮在 `display:none` 的 `.bubble-actions` 里），所以键盘用户
   * 必须能用一个键把这一条钉住，否则他一 Tab 过去正文就没了、按钮也摸不到。
   *
   * `aria-expanded` 同步，读屏用户才知道这条卡现在是展开的。
   */
  function setPinned(node, pinned) {
    if (!node) return;
    if (pinned) {
      node.dataset.pinned = "true";
      node.setAttribute("aria-expanded", "true");
    } else {
      delete node.dataset.pinned;
      node.removeAttribute("data-pinned");
      node.setAttribute("aria-expanded", "false");
    }
    // 0.5.0 N4：钉住态**同时**把整列撑到悬停态那么宽 —— 否则焦点一移开，列宽缩回
    // 25%，三个按钮被压成 31×33、「剩下的都自动执行」被裁（真浏览器实测）。
    syncPinnedState();
  }

  /**
   * 整列宽度的开关（0.5.0 N4）：只要列里**任意**一条被钉住，根节点就带上
   * `data-pinned="true"`（CSS 据此把 25% 换成 45%），一条都没有就删掉该属性。
   *
   * 为什么不用 CSS `:has(.agent-bubble[data-pinned="true"])`：本仓已有三处 `:has()`
   * 没有 @supports 兜底（D8 已知限制），别再增加。根节点上的数据属性用 JS 同步最稳，
   * 也顺便能挡住「气泡被丢弃 / 重建后钉住态留脏」这种情况。
   */
  function syncPinnedState() {
    let anyPinned = false;
    for (const row of rows.values()) {
      if (row && row.node && isPinned(row.node)) {
        anyPinned = true;
        break;
      }
    }
    if (anyPinned) root.dataset.pinned = "true";
    else delete root.dataset.pinned;
  }

  /** 当前是否「固定展开」。 */
  function isPinned(node) {
    return Boolean(node && (node.dataset.pinned === "true" || node.getAttribute("data-pinned") === "true"));
  }

  /**
   * 气泡上的键：Enter / Space 切固定展开（Space 要 preventDefault，否则会把列往下滚一屏）。
   *
   * 只处理「焦点就在气泡自己身上」的情形：焦点在里面的按钮 / 链接 / `<details>` 时必须
   * 留给它们（那些控件自己会吃 Enter / Space，冒泡到这里的才可能是误触）。
   */
  function onBubbleKeyDown(event) {
    if (!event) return;
    const key = event.key;
    if (key !== "Enter" && key !== " " && key !== "Spacebar") return;
    if (event.target !== event.currentTarget) return;
    if (event.preventDefault) event.preventDefault();
    if (event.stopPropagation) event.stopPropagation();
    setPinned(event.currentTarget, !isPinned(event.currentTarget));
  }

  /**
   * 放大按钮的内容：**克隆当前正文节点**（与卡片上看到的一模一样），
   * 并在点击那一刻才求值 —— 每帧 updateRow 会原地改写 body，提前克隆会失真。
   * 副本上的 `id` 全部去掉（避免与页面上那份重复）。
   */
  function zoomNodesOf(body) {
    const clone = body.cloneNode(true);
    clone.removeAttribute("id");
    const strip = (node) => {
      if (!node || !node.children) return;
      for (const child of node.children) {
        if (typeof child.removeAttribute === "function") child.removeAttribute("id");
        strip(child);
      }
    };
    strip(clone);
    return [clone];
  }

  /** 头右侧的「放大查看这张卡片」（最小 24×24 命中盒，样式在 components.css 的 .card-zoom-btn）。 */
  function buildBubbleZoom(body) {
    if (!cardZoom) return null;
    const button = el(
      "button",
      {
        type: "button",
        className: "card-zoom-btn",
        "data-role": "card-zoom-open",
        title: ZOOM_BUTTON_LABEL,
        "aria-label": ZOOM_BUTTON_LABEL,
      },
      ZOOM_BUTTON_GLYPH,
    );
    // 不用模块的 buildButton（它的 label / nodes 是固定入参），这里要的是
    // 「点击那一刻克隆**这一条**的正文」—— 同为 一个 open()，只是绑定更准。
    button.addEventListener("click", (event) => {
      if (event && event.stopPropagation) event.stopPropagation();
      cardZoom.open(ZOOM_BUTTON_LABEL, () => zoomNodesOf(body));
    });
    return button;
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
      // 0.5.0 D4：**每条**气泡都进 Tab 序列（只在可交互的气泡上加会导致
      // 「为什么这条能 Tab 那条不能」的疑惑；一致、简单，也是卡片明写推荐的做法）。
      tabindex: "0",
      "aria-expanded": "false",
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
    // 0.5.0 D6：确认卡与带 diff 的气泡在头右侧给一个放大入口（需求 8「点卡片放大」）。
    if (spec.kind === "approval" || spec.diff) {
      const zoom = buildBubbleZoom(body);
      if (zoom) head.appendChild(zoom);
    }
    node.append(head, body);
    node.addEventListener("keydown", onBubbleKeyDown);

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

  /* ---------------- 展开锚点补偿（0.5.0 D3） ---------------- */

  /**
   * 鼠标移进 / 移出时，把「用户正在读的那一条」钉在原来的位置。
   *
   * 为什么要这么做：宽度 25% → 45% 是瞬间切换（气泡段严禁 transition），重排会把
   * 每一条的位置全部重算。走查实测（probe-v09e-jump）：hover 后内容高从 1280px 长到
   * 3463px、scrollTop 仍在 611，用户盯着的那一条被顶出视口 1405px，确认卡上的按钮
   * 跑到视口下方 2174px —— 必须先滚一次才点得到。
   *
   * 为什么必须**提前记**几何：实测（.dispatch/0.5.0/r2/scratch/hover-layout.json）
   * Chrome 在派发 pointerenter **之前**就已完成样式重算与布局 —— 处理函数里
   * getBoundingClientRect() 拿到的已经是展开后的几何（列宽 344→619、目标气泡
   * top 93→505）。所以「变化前」的几何只能在上一次稳定时刻存下来：
   *   * 每次 render / 用户滚轮滚动 / 窗口尺寸变化之后；
   *   * 鼠标在列上移动时（节流到一帧）。
   * 存的是**整个列里每条气泡**的视口 top/bottom 与当时的 scrollTop —— 只有整列都记，
   * 才能回答「切换之前鼠标压着的是哪一条」（切换之后同一个坐标指向的是另一条）。
   *
   * 补偿只有一次同步的 `root.scrollTop = …`：不用 smooth，也不写任何过渡，
   * 用户看到的就是「位置没变」（没有可感知的滑动过程）。
   */
  /** 鼠标是不是在列上（pointerenter/leave 维护）。 */
  let pointerInside = false;
  /**
   * 0.5.0-X6：「指针当前指向的那一条气泡」（只它展开，其余仍只显示标签行）。
   *
   * 为什么不用 CSS `:hover`：`:hover` 只能挂在列上（`.agent-bubbles:hover` 会让
   * **整列 15 条一起展开**，目标条被挤走、按钮跑出屏幕，实测 dy 524 / approve
   * y=1487），而单条 `:hover` 又覆盖不到「鼠标压在气泡之间的缝隙里」这一情形。
   * 所以用 `pointerover` 在 JS 里挑出真正被指到的那一条，写到 `data-open` 上，
   * CSS 只认 `[data-open="true"]`。缝隙上的 pointerover 目标不是气泡 → 不动。
   */
  let openNode = null;
  /** 提前记下的一整列几何：{ positions: [{node, top, bottom}], scrollTop }。 */
  let anchorMemo = null;
  /** 已排队的补偿帧（连发 enter/leave 时只补一次，避免两次补偿叠加）。 */
  let anchorFrame = 0;
  /** 已排队的「重新记几何」帧（pointermove 可能每毫秒都来，不能每次都扫一遍）。 */
  let memoFrame = 0;
  /**
   * 0.5.0-X4：**指针手势进行中**（按下到抬起之间）。focusin 的滚动补偿据此让路。
   *
   * 为什么需要这个状态：鼠标点气泡头右侧的放大按钮时，浏览器的事件顺序是
   * `pointerdown → mousedown → focusin(按钮) → pointerup → click`。旧代码在 focusin
   * 里就同步改 `root.scrollTop`，内容整体上移，鼠标坐标没跟着变 —— pointerup 落在
   * 位移后的正文上，浏览器不认为按钮被点过，放大层打不开（X3AV-V07 实测
   * scrollJump 20 / 81 / 99px、realMouseOpened=false）。
   *
   * 清除时机（**这些事件里的任意一个**）：mouseup / pointercancel / touchcancel
   * （root 与 window 都挂 capture，鼠标在列外松开也算），以及**任何按键**
   * （见 onWindowKeyDown）—— 键盘用户 Tab 过来的那条路径必须照旧补偿，
   * 而「鼠标在窗口外松开」收不到这些时，靠按键兜底清掉，绝不会把键盘路径一起卡死。
   *
   * 为什么不是「按下置位、抬起清零」这么简单（**触屏实测**，见
   * .dispatch/0.5.0/x4/artifacts/touch-diag-*.json 的 D3_events）：
   * 触屏的合成鼠标事件顺序与鼠标不同 ——
   *   pointerdown(touch) → touchstart → pointerup → touchend → **mousedown → focusin**
   *   → mouseup → click
   * 也就是 **pointerup / touchend 都比 focusin 还早**。只在这两个上清，触屏点放大按钮时
   * focusin 会看到「手势已结束」，照旧把按钮搬走（X4 首轮触屏探针 C2 实测 opened=false、
   * 点后 scrollTop 从 0 跳到 216）。所以清除点必须落在 focusin **之后**：
   *   * 鼠标：mouseup（focusin 之后）→ 清；
   *   * 触屏：合成 mouseup（focusin 之后）→ 清；
   *   * 触屏被滚动接管 / 指针被取消：pointercancel / touchcancel → 清（这时没有 focusin 了）；
   *   * 兜底：任何按键 → 清。
   * 这在 fake DOM / 没有 window 的环境里同样成立（root 上的那几个监听不依赖 window）。
   */
  let pointerGesture = false;
  /**
   * 「展开之前」那一份几何 —— 专门留给**离开**时还原用。
   *
   * 为什么不能复用 anchorMemo：进入之后 anchorMemo 会被「展开后的几何」覆盖，
   * 而还原必须用展开前那一份才能精确回到原来的 scrollTop（推导见 applyAnchor 注释）。
   * 鼠标在展开态里移动 / 用户滚动都不会动这一份。
   */
  let preExpandMemo = null;
  /**
   * 「进入时鼠标压在哪一条」的视口 y —— 离开时必须用它来选锚点。
   *
   * pointerleave 的 clientY 是**鼠标离开那一刻旁边那个点**（实测：进入 99、
   * 离开 300），拿它去找锚点会钉到完全另一条气泡，scrollTop 就还原不回去。
   */
  let preExpandY = null;

  /** 扫一遍整列，记下每条气泡此刻的视口几何（= 「下一次变化之前」的那一份）。 */
  function recordGeometry() {
    const positions = [];
    for (const bubble of root.querySelectorAll(".agent-bubble")) {
      if (typeof bubble.getBoundingClientRect !== "function") continue;
      const box = bubble.getBoundingClientRect();
      const top = box ? Number(box.top) : NaN;
      if (!Number.isFinite(top)) continue;
      positions.push({ node: bubble, top, bottom: Number(box.bottom) });
    }
    anchorMemo = { positions, scrollTop: Number(root.scrollTop) };
    return anchorMemo;
  }

  /** 下一帧再记（pointermove 用；同帧多次调用只记一次）。 */
  function scheduleRecord() {
    if (memoFrame) return;
    // 有补偿在排队：那一帧补完会自己重记，这里再记一次反而会把新几何记成「变化前」。
    if (anchorFrame) return;
    const raf =
      typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
    memoFrame = raf(() => {
      memoFrame = 0;
      recordGeometry();
    });
  }

  /**
   * 在**提前记下的**几何里找「鼠标压着的那一条」。
   *
   * 顺序：包含 y 的那条 → 最近的那条（鼠标落在缝隙里）→ 视口内第一条完整可见的。
   * 拿不到（列是空的 / fake DOM 没有几何）就返回 null，调用方什么也不做。
   */
  function anchorFromMemo(y, source) {
    const memo = source || anchorMemo;
    if (!memo || memo.positions.length === 0) return null;
    if (Number.isFinite(y)) {
      const inside = memo.positions.find((item) => y >= item.top && y <= item.bottom);
      if (inside) return inside;
      let nearest = null;
      let best = Infinity;
      for (const item of memo.positions) {
        const distance = y < item.top ? item.top - y : y - item.bottom;
        if (distance < best) {
          best = distance;
          nearest = item;
        }
      }
      if (nearest) return nearest;
    }
    // 没有鼠标坐标：退化到「第一条完整可见的」。
    const h = typeof window !== "undefined" && Number.isFinite(window.innerHeight) ? window.innerHeight : 0;
    return (
      memo.positions.find((item) => item.top >= 0 && (h === 0 || item.bottom <= h)) ||
      memo.positions[0] ||
      null
    );
  }

  /**
   * 把锚点补回原位：拿「提前记的 top」与「现在的 top」比，差多少就补多少 scrollTop。
   *
   * 只做一次同步的 `root.scrollTop = …`（没有 smooth、没有过渡），补完立刻重记几何 ——
   * 下一次（离开 / 再进入）比对的就是这次补偿后的稳定状态，绝不会叠加补偿。
   *
   * 为什么「离开」要用展开前那一份：设展开前 scrollTop=S0、锚点在内容里的偏移 O_c
   * （收起态排布）、展开后变成 O_e。
   *   进入：T0=colTop+O_c−S0 → 补到 T1 不变 → S1=S0+(O_e−O_c)。
   *   离开：T1=colTop+O_e−S1 → 补到 T2=T1 → S2=S1+(O_c−O_e)=S0。
   * 所以只要「离开」时比的是**同一个锚点、同一份展开前几何**，scrollTop 就精确回到 S0
   * （K2 要的是 ±2）。用展开后那份几何去比，钉住的就是另一条气泡，会漂。
   *
   * @param {number} [clientY] 鼠标的视口 y（决定钉哪一条；不传就退化为「第一条完整可见」）
   * @param {{memo?: object}} [options] memo 指定用哪一份几何（默认 anchorMemo）
   * @returns {{applied: boolean, next: number|null, delta: number|null}} 给测试与探针的记账
   */
  function applyAnchor(clientY, options = {}) {
    const useMemo = options && options.memo ? options.memo : anchorMemo;
    const anchor = anchorFromMemo(clientY, useMemo);
    const memo = useMemo;
    if (!memo || !anchor || !anchor.node || typeof anchor.node.getBoundingClientRect !== "function") {
      // 没有可用的锚点：重记一份，下次还有机会。
      recordGeometry();
      return { applied: false, next: null, delta: null };
    }
    const box = anchor.node.getBoundingClientRect();
    const newTop = box ? Number(box.top) : NaN;
    const delta = newTop - anchor.top;
    // 输入是**当前**的 scrollTop（不是 memo 里记的那个）：把内容整体挪 −delta
    // 就能让这条回到 anchor.top。进入时两者相同（浏览器没动过滚动位置），
    // 离开时可能已经不同（尺寸缩回时 Chrome 自己会夹/调一次 scrollTop），
    // 用记下来的那个值会再多算一次差值、把位置补飞（实测 −338 而不是 0）。
    const next = computeExpandAnchor({
      anchorTop: anchor.top,
      newTop,
      scrollTop: Number(root.scrollTop),
    });
    if (next !== null) root.scrollTop = next;
    // 补完（或本来就不用补）立刻重记：这份新几何就是下一次的「变化前」。
    recordGeometry();
    return {
      applied: next !== null,
      next,
      delta: Number.isFinite(delta) ? delta : null,
    };
  }

  /** 排一帧后补偿：等布局稳定再一次性赋值 scrollTop（不要 smooth、不要过渡）。 */
  function scheduleAnchor(clientY, options = {}) {
    const memo = options && options.memo ? options.memo : anchorMemo;
    if (!memo) {
      // 还没有任何几何记录（比如列刚建出来就 hover）：记一份，这一轮不补。
      recordGeometry();
      return;
    }
    if (anchorFrame) {
      const cancel = typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : clearTimeout;
      try {
        cancel(anchorFrame);
      } catch {
        // 取消不了也没关系：下一帧只会补一次。
      }
    }
    if (memoFrame) {
      const cancel = typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : clearTimeout;
      try {
        cancel(memoFrame);
      } catch {
        // 同上。
      }
      memoFrame = 0;
    }
    const raf =
      typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
    const useMemo = memo;
    anchorFrame = raf(() => {
      anchorFrame = 0;
      applyAnchor(clientY, { memo: useMemo });
    });
  }

  /* ---------------- 监听（destroy 时要全部摘掉，不能把闭包留在页面上） ---------------- */

  function onPointerEnter(event) {
    pointerInside = true;
    const y = event && Number.isFinite(event.clientY) ? event.clientY : undefined;
    // 展开前的几何只能靠**提前记**（enter 派发时样式已经切完，现量是展开后的）。
    // render / scroll / pointermove 都会顺手记，所以 anchorMemo 就是最近一次收起态的几何。
    if (!anchorMemo) recordGeometry();
    preExpandMemo = anchorMemo;
    preExpandY = Number.isFinite(y) ? y : null;
    // 若这一份其实是展开态（上一次离开时补偿没记成），它仍然自洽：
    // 进入的补偿本身是幂等的（位置已经对了 → delta≈0 → 不赋值）。
    scheduleAnchor(y, { memo: preExpandMemo });
  }

  function onPointerLeave(event) {
    pointerInside = false;
    // 0.5.0-X6：先收回「单条展开」，再排锚点还原 —— 反过来的话还原那一帧会先把
    // 位置补回去，紧接着 reveal 又把展开的那条顶进来，用户看到的是列自己跳一下。
    clearOpenBubble();
    const leaveY = event && Number.isFinite(event.clientY) ? event.clientY : undefined;
    const restore = preExpandMemo;
    const restoreY = preExpandY;
    preExpandMemo = null;
    preExpandY = null;
    if (restore) {
      // 还原：用「展开前」那份几何 + **进入时**的 y（leave 的 y 已经指到别处了）
      // → 精确回到展开前的 scrollTop。
      scheduleAnchor(Number.isFinite(restoreY) ? restoreY : leaveY, { memo: restore });
      return;
    }
    scheduleAnchor(leaveY);
  }

  /** 指针按下：开始一次指针手势（capture 阶段，必须早于 focusin）。 */
  function onPointerDownCapture() {
    pointerGesture = true;
  }

  /**
   * 手势结束：整轮合成事件跑完 / 指针被取消 / 任何键盘输入 ——
   * 恢复「focusin 要补偿」的默认行为。
   *
   * 只挂在**focusin 之后**的节点上（mouseup / pointercancel / touchcancel）与键盘；
   * 特意**不**挂 pointerup / touchend —— 触屏上它们比 focusin 还早，在那清就等于没修
   * （见 pointerGesture 的注释与 touch-diag 的 D3_events）。
   */
  function clearPointerGesture() {
    pointerGesture = false;
  }

  /**
   * 焦点进来：**键盘**把这条气泡滚进列的可见区；**指针**点的则一动不动。
   *
   * 为什么要补偿（原意图，必须保留）：展开态整列内容能到 3000+px（40 条全展开），
   * 键盘用户从「底部那条」往前 Tab 时，焦点会落在视口外 —— 屏幕上什么都没发生，
   * 他只能盲按。这里用**自己算 scrollTop**，绝不用 scrollIntoView（那会连 `.main`
   * 一起横向滚，问题 7 的老坑）。
   *
   * 为什么指针手势中必须跳过（0.5.0-X4）：鼠标点放大按钮时 `pointerdown → mousedown →
   * focusin` 在同一个手势里，这里一改 scrollTop，按钮就在 pointerup 之前被搬走，
   * click 落在正文上 → 放大层打不开（见 pointerGesture 的注释与 X3AV-V07 证据）。
   * 指针路径本来就不需要补偿：用户点哪儿就看着哪儿。
   */
  /* ---------------- 单条展开（0.5.0-X6） ---------------- */

  function isPinned(node) {
    return !!node && node.dataset && node.dataset.pinned === "true";
  }

  /**
   * 扣上一条的展开态：`data-open` 与 `aria-expanded` 一起同步。
   *
   * 钉住的节点即使 `data-open` 被摘掉，也必须保持 `aria-expanded="true"` ——
   * 它视觉上仍然是展开的（pinned 那两条 CSS 压过收起态），说成 false 就是骗读屏用户。
   */
  function markExpanded(node, expanded) {
    if (!node) return;
    if (expanded) {
      node.dataset.open = "true";
      node.setAttribute("aria-expanded", "true");
      return;
    }
    delete node.dataset.open;
    node.removeAttribute("data-open");
    node.setAttribute("aria-expanded", isPinned(node) ? "true" : "false");
  }

  /**
   * 只展开指针指向的那一条（其余 14 条仍只显示标签行）。
   *
   * 同一时刻列里只允许一条带 `data-open`：旧的那条先收回去，新的那条再展开，
   * 然后把它滚进列的可视区（展开后它可能比列还高 / 落在列下沿之外）。
   */
  function setOpenBubble(node) {
    if (node === openNode) return;
    if (openNode) markExpanded(openNode, false);
    openNode = node || null;
    if (!openNode) return;
    markExpanded(openNode, true);
    scheduleReveal(openNode);
  }

  /** 指针离开列：所有 `data-open` 一律清掉，回到全部收起的标签态。 */
  function clearOpenBubble() {
    if (openNode) markExpanded(openNode, false);
    openNode = null;
  }

  /**
   * 把刚展开的那一条滚进列的可视区（**只**滚「刚好够看见」+8px 余量）。
   *
   * 绝不用 `scrollIntoView`：它会把 `.main` 一起横向滚（问题 7 的老坑，onFocusIn
   * 的注释里已经写过一次）。用 raf 等一帧，等展开后的布局稳定再量。
   */
  function scheduleReveal(node) {
    if (!node || typeof node.getBoundingClientRect !== "function") return;
    const raf =
      typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
    /**
     * 实测（x6/artifacts/dbg-frames.json）：一次指针进入会先派 `pointerover` 再派
     * `pointerenter`，于是 reveal 的帧 **排在** D3 锚点补偿帧**前面** —— 同一帧里
     * reveal 写 scrollTop=725，紧接着锚点补偿又写回 520，展开的那条就被顶到列外
     * （按钮 top=967 > root.bottom=810）。
     * 所以有补偿在排队时**让一帧**：等锚点先把它那把“位置不乱”扣好，下一帧再滚。
     * 鼠标下方本来就在列中段的那条不需要滚（P1 dy=0 靠的就是这个）。
     */
    const tick = () => {
      if (destroyed || openNode !== node) return;
      if (anchorFrame) {
        raf(tick);
        return;
      }
      if (typeof root.getBoundingClientRect !== "function") return;
      const nr = node.getBoundingClientRect();
      const rr = root.getBoundingClientRect();
      if (!nr || !rr) return;
      const height = Number(nr.height);
      if (!height) return;
      const bottom = Number(nr.bottom);
      const top = Number(nr.top);
      if (!Number.isFinite(bottom) || !Number.isFinite(top)) return;
      if (bottom > Number(rr.bottom) - 4) root.scrollTop += bottom - Number(rr.bottom) + 8;
      else if (top < Number(rr.top) + 4) root.scrollTop += top - Number(rr.top) - 8;
    };
    raf(tick);
  }

  /**
   * 指针进到列里：挑出**真正被指到的那一条**展开。
   *
   * 用 `pointerover`（不是 `pointermove`）：over 在「进入一个新元素」时才派发，
   * 拖选正文 / 在气泡内部移动都不会不断触发，不会把兄弟气泡抢着展开。
   * 目标不是气泡（= 排在缝隙 / 列 padding 上）时**什么都不做** —— 不抖、不清空。
   */
  function onPointerOver(event) {
    const target = event && event.target;
    if (!target || typeof target.closest !== "function") return;
    const bubble = target.closest(".agent-bubble");
    if (!bubble || !root.contains(bubble)) return;
    setOpenBubble(bubble);
  }

  function onFocusIn(event) {
    // 指针手势进行中 → 不搬滚动（否则会把刚按下的按钮搬离鼠标）。
    if (pointerGesture) return;
    const target = event && event.target;
    if (!target || typeof target.closest !== "function") return;
    const bubble = target.closest(".agent-bubble");
    if (!bubble || !root.contains(bubble)) return;
    if (typeof bubble.getBoundingClientRect !== "function" || typeof root.getBoundingClientRect !== "function") return;
    const rr = root.getBoundingClientRect();
    const br = bubble.getBoundingClientRect();
    if (!rr || !br || !Number.isFinite(br.top) || !Number.isFinite(br.bottom)) return;
    // 完整可见（留 4px 余量）就不动：键盘用户已经在看它了。
    if (br.top >= rr.top + 4 && br.bottom <= rr.bottom - 4) return;
    if (br.top < rr.top + 4) root.scrollTop += br.top - rr.top - 4;
    else root.scrollTop += br.bottom - rr.bottom + 4;
  }

  function onPointerMove() {
    // 鼠标在列里移动：几何不变，但「压着哪一条」变了 —— 下一个稳定时刻重记一份。
    if (!pointerInside) return;
    scheduleRecord();
  }

  /** 列表里最新的一条（= 列根的最后一个子节点；rows 的顺序不一定是视觉顺序）。 */
  function latestRow() {
    const kids = root.children;
    if (kids && kids.length > 0) {
      const last = kids[kids.length - 1];
      for (const row of rows.values()) {
        if (row && row.node === last) return row;
      }
    }
    let fallback = null;
    for (const row of rows.values()) {
      if (row && row.node) fallback = row;
    }
    return fallback;
  }

  /**
   * 0.5.0 N6：Alt+B —— 唯一显式的键盘入口，把焦点送进气泡列。
   *
   * 为什么不是抢 Tab：xterm 自己吃掉 Tab 是**终端的正确行为**（shell 补全要用它），
   * 走查实测（probe-d4-taborder）连按 12 次 Tab 都留在 xterm 里，只能 Shift+Tab 倒着
   * 绕 12 步才摸到气泡列。所以这里给一条独立快捷键，而不是去改 Tab 的语义。
   *
   * 列不可见（抽屉开着 / 没有会话 / 没有气泡）时**不拦截**：这时 Alt+B 属于浏览器或
   * 其它处理方，抢了就等于吞键。
   */
  function onWindowKeyDown(event) {
    if (!event) return;
    // 0.5.0-X4：只要是键盘在动，就说明「指针手势」即使残留也不该再挡补偿了
    // （鼠标在窗口外 / 别的应用里松开时收不到 pointerup）。放在最前面：连 Alt+B 之外
    // 的普通 Tab 也走这一行。
    clearPointerGesture();
    if (!event.altKey) return;
    // AltGr（Windows 上同时带 ctrlKey）是**打字用的**组合键，不能当 Alt+B 抢走：
    // 不然德语 / 波兰语等布局里打一个括号就把焦点跳进气泡列了。
    if (event.ctrlKey || event.metaKey) return;
    const key = typeof event.key === "string" ? event.key.toLowerCase() : "";
    if (key !== "b" && event.code !== "KeyB") return;
    if (root.dataset.visible === "false") return;
    const row = latestRow();
    if (!row) return;
    if (typeof event.preventDefault === "function") event.preventDefault();
    if (typeof row.node.focus === "function") row.node.focus();
  }

  /**
   * 0.5.0 N6：Escape —— 从气泡列回到终端。
   *
   * 只处理「焦点就在列里」的情形；stopPropagation 是为了别顺手把抽屉 / 放大层也关掉
   * （那两个各自有 Esc 语义，用户按一下只想走一步）。
   */
  function onColumnKeyDown(event) {
    if (!event || event.key !== "Escape") return;
    const active = typeof document !== "undefined" && document ? document.activeElement : null;
    if (typeof root.contains === "function" && !root.contains(active)) return;
    if (typeof event.stopPropagation === "function") event.stopPropagation();
    let terminal = null;
    try {
      if (document && typeof document.querySelector === "function") {
        terminal =
          document.querySelector(".xterm-helper-textarea") ||
          document.querySelector('[data-role="terminal-host"]');
      }
    } catch {
      terminal = null;
    }
    if (terminal && typeof terminal.focus === "function") terminal.focus();
  }

  /**
   * 滚动：不重新量（40 条 × getBoundingClientRect 每帧都做会掉帧），
   * 而是把记下的视口坐标按 ΔscrollTop 平移 —— 滚动不重排列表，平移是精确的。
   */
  function onScroll() {
    const now = Number(root.scrollTop);
    if (!anchorMemo) {
      scheduleRecord();
      return;
    }
    const delta = now - anchorMemo.scrollTop;
    if (!Number.isFinite(delta) || delta === 0) return;
    for (const item of anchorMemo.positions) {
      item.top -= delta;
      item.bottom -= delta;
    }
    anchorMemo.scrollTop = now;
  }

  function onResize() {
    // 尺寸变了：整列都会重排，旧坐标作废，下一帧重新量。
    if (anchorFrame) return;
    scheduleRecord();
  }

  root.addEventListener("pointerenter", onPointerEnter);
  root.addEventListener("pointerleave", onPointerLeave);
  root.addEventListener("pointermove", onPointerMove);
  // 0.5.0-X6：指针进了哪一条气泡 → 只展开那一条（缝隙上的目标不是气泡，什么也不做）。
  root.addEventListener("pointerover", onPointerOver);
  // 0.5.0-X4：指针手势的两个端点 —— 按下 capture 置位，整轮合成事件跑完再清。
  // 清除点必须**晚于 focusin**：触屏的 pointerup / touchend 都早于 focusin，在那清等于没修
  // （见 pointerGesture 的注释）。mouseup / pointercancel / touchcancel 都在 focusin 之后。
  root.addEventListener("pointerdown", onPointerDownCapture, true);
  root.addEventListener("mouseup", clearPointerGesture, true);
  root.addEventListener("pointercancel", clearPointerGesture, true);
  root.addEventListener("touchcancel", clearPointerGesture, true);
  root.addEventListener("focusin", onFocusIn);
  root.addEventListener("scroll", onScroll, { passive: true });
  // 0.5.0 N6：Escape 回终端（冒泡到列容器这一层）。
  root.addEventListener("keydown", onColumnKeyDown);
  if (typeof window !== "undefined" && window && typeof window.addEventListener === "function") {
    window.addEventListener("resize", onResize);
    // 0.5.0 N6：Alt+B 进气泡列。**capture** 阶段：xterm 对按键处理得很早，
    // 冒泡阶段容易被动过手脚的输入框吃掉，捕获阶段先看到最稳。
    window.addEventListener("keydown", onWindowKeyDown, true);
    // 0.5.0-X4：鼠标可能在列外（甚至别处）松开 —— window 上收尾，手势状态才不会卡住。
    // 与 root 上的三个保持同一套（同样都在 focusin 之后）。
    window.addEventListener("mouseup", clearPointerGesture, true);
    window.addEventListener("pointercancel", clearPointerGesture, true);
    window.addEventListener("touchcancel", clearPointerGesture, true);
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
      // 0.5.0 N4：列宽开关也顺手对一次（不可见时列宽对用户没意义，但状态不能留脏）。
      syncPinnedState();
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

    // 0.5.0-X6：行被丢弃 / 重建后，指针指向的那条可能已经不在 DOM 里。
    // 只把标记清掉（不碰 scrollTop）—— 下一次 pointerover 会重新置位。
    if (openNode && !root.contains(openNode)) openNode = null;

    // 0.5.0 N4：行增删之后对一次根节点的钉住开关 —— 被丢弃 / 重建的气泡不许把
    // 「整列 45%」这件事留脏（列宽 45% 但没有钉住的气泡就是纯亏）。
    syncPinnedState();

    // 0.5.0 D3：渲染之后几何变了，立刻重记一份（这就是下一次 hover 的「变化前」）。
    // 放在最后：atBottom 已经把 scrollTop 改到发生后的位置，两边对得上。
    recordGeometry();

    const count = keep.length;
    root.dataset.count = String(count);
    return { visible: true, count };
  }

  return {
    render,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      // 监听必须先摘：根节点会被移除，但闭包里的锚点 / 帧句柄也会跟着漏。
      root.removeEventListener("pointerenter", onPointerEnter);
      root.removeEventListener("pointerleave", onPointerLeave);
      root.removeEventListener("pointermove", onPointerMove);
      // 0.5.0-X6：单条展开的监听与状态一并清掉（闭包不留在页面上）。
      root.removeEventListener("pointerover", onPointerOver);
      openNode = null;
      root.removeEventListener("pointerdown", onPointerDownCapture, true);
      root.removeEventListener("mouseup", clearPointerGesture, true);
      root.removeEventListener("pointercancel", clearPointerGesture, true);
      root.removeEventListener("touchcancel", clearPointerGesture, true);
      root.removeEventListener("focusin", onFocusIn);
      root.removeEventListener("scroll", onScroll);
      root.removeEventListener("keydown", onColumnKeyDown);
      if (typeof window !== "undefined" && window && typeof window.removeEventListener === "function") {
        window.removeEventListener("resize", onResize);
        window.removeEventListener("keydown", onWindowKeyDown, true);
        window.removeEventListener("mouseup", clearPointerGesture, true);
        window.removeEventListener("pointercancel", clearPointerGesture, true);
        window.removeEventListener("touchcancel", clearPointerGesture, true);
      }
      // 0.5.0 N4：销毁时把列宽开关也清掉（节点马上会被移除，但状态别留在闭包外）。
      delete root.dataset.pinned;
      const cancel = typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : clearTimeout;
      for (const frame of [anchorFrame, memoFrame]) {
        if (!frame) continue;
        try {
          cancel(frame);
        } catch {
          // 忽略：帧已经跑过了。
        }
      }
      anchorFrame = 0;
      memoFrame = 0;
      anchorMemo = null;
      preExpandMemo = null;
      preExpandY = null;
      pointerInside = false;
      pointerGesture = false;
      if (cardZoom) cardZoom.close();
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
    /**
     * 测试钩子（fake DOM 里没有 requestAnimationFrame，也没有真 hover）：
     * `record()` 记一份当下几何、`apply(clientY?)` 按锚点补偿 scrollTop ——
     * 两半行为都能在 fake DOM 里单独验证（见 bubble-anchor.test.mjs）。
     */
    anchor: {
      record: () => recordGeometry(),
      apply: (clientY, options) => applyAnchor(clientY, options),
    },
    /** 测试钩子：键盘切固定展开时的唯一入口（与真实 keydown 走同一个函数）。 */
    setPinned: (node, pinned) => setPinned(node, pinned),
    /**
     * 0.5.0-X6 测试钩子：单条展开状态机的唯一入口（fake DOM 里没有真 hover）。
     * `set`/`clear` 与真实的 pointerover/pointerleave 走同一套函数。
     */
    open: {
      set: (node) => setOpenBubble(node),
      clear: () => clearOpenBubble(),
      get node() {
        return openNode;
      },
    },
  };
}

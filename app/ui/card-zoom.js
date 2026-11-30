// 卡片放大层（0.4.0 需求 9 的实现，0.5.0 从抽屉里抽出来成为独立模块）。
//
// 为什么要抽出来（0.5.0 缺陷 D6）：气泡列里也有确认卡 / diff 卡，用户看到的是
// 「点卡片放大」，但放大层原来建在抽屉根节点 `[data-role="ai-drawer"]` 里，
// 而且 layout.css 还有一条「抽屉收起就把放大层 display:none」的兜底 ——
// 结果抽屉不开就永远放不大。抽成独立模块后，两处各传自己的挂载点：
//   * 抽屉：`createCardZoom({ mount: host })`（host = 抽屉根节点，行为与原来一致）；
//   * 气泡列：`createCardZoom({ mount: [data-role="agent-card-zoom-host"] })`
//     （挂在 .main 里，抽屉收起也盖得住终端）。
//
// 契约（card-zoom.test.mjs 与既有抽屉测试都按它断言）：
//   * 放大层是 `div[data-role="agent-card-zoom"].card-zoom[role="dialog"][aria-modal]`，
//     建在传入的 mount 里；**不带 hidden 以外的内联样式**，显隐靠 `hidden` 属性
//     与 `data-open`（CSS: `.card-zoom[hidden]{display:none}`）。
//   * `buildButton(label, nodes)` → 卡片右上角的 `.card-zoom-btn`（24×24 命中盒），
//     点它打开放大层；`nodes` 可以是数组，也可以是「点击那一刻才求值」的函数
//     （气泡列用它克隆当前正文，保证放大看到的和卡片上的一模一样）。
//   * `open(title, nodes)` / `close()` / `isOpen()` / `element`。
//   * 打开时 `Escape` 关闭（抽屉自己还有一条 host 上的监听，两条都调 close()，幂等）；
//     关闭时把焦点还给打开它的元素（键盘用户不会掉到页面开头）。
//
// 颜色全部由 components.css 的 `.card-zoom*` 段给（只走 --term-* 变量）。

/** 极小的 DOM 工厂（同 ai-drawer / command-orb 的 el，不引依赖）。 */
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

/** 焦点操作：一律 preventScroll（同抽屉的规矩，裸 focus() 会把 .main 横向滚走）。 */
function focusQuietly(node) {
  if (!node || typeof node.focus !== "function") return;
  try {
    node.focus({ preventScroll: true });
  } catch {
    // 老内核不认 options：焦点不是安全边界，忽略。
  }
}

/**
 * 建一个放大层。
 *
 * @param {object} [options]
 * @param {Element} options.mount 必需。放大层挂在这个元素里（绝对定位 inset:0）。
 *   不传 → 返回一个只能建按钮、点了不放大的空壳（绝不回落到 document.body）。
 * @returns {{buildButton(label: string, nodes: Node[]|(() => Node[])): Element|null,
 *   open(title: string, nodes?: Node[]|(() => Node[])): void,
 *   close(): void, isOpen(): boolean, get element(): Element|null }}
 */
export default function createCardZoom(options = {}) {
  const { mount } = options || {};

  // 没有挂载点 → 空壳：button 仍然返回 null（调用方据此不画死按钮）。
  if (!mount) {
    return {
      buildButton: () => null,
      open: () => {},
      close: () => {},
      isOpen: () => false,
      get element() {
        return null;
      },
    };
  }

  const layer = el("div", {
    "data-role": "agent-card-zoom",
    className: "card-zoom",
    role: "dialog",
    "aria-modal": "true",
    hidden: "",
  });
  // 先落一个显式的 data-open=false：探针（与 CSS）都以它为准，
  // 而不是靠「hidden 有没有被删掉」这种副作用。
  layer.dataset.open = "false";

  const box = el("div", { className: "card-zoom-box" });
  const head = el("div", { className: "card-zoom-head" });
  const title = el("span", { className: "card-zoom-title", "data-role": "card-zoom-title" }, "");
  const closeButton = el(
    "button",
    { type: "button", className: "card-zoom-close", "aria-label": "关闭" },
    "✕",
  );
  const body = el("div", { className: "card-zoom-body", "data-role": "card-zoom-body" });
  head.append(title, closeButton);
  box.append(head, body);
  layer.appendChild(box);
  mount.appendChild(layer);

  /** 打开放大层时接管的 Esc 监听（关闭时摘掉，不常驻 document）。 */
  let escapeHandler = null;
  /** 打开放大层的那个元素：关闭后把焦点还回去。 */
  let opener = null;

  function resolveNodes(nodes) {
    if (typeof nodes === "function") {
      try {
        const out = nodes();
        return Array.isArray(out) ? out : [];
      } catch {
        return [];
      }
    }
    return Array.isArray(nodes) ? nodes : [];
  }

  function onDocumentKeyDown(event) {
    if (!event || event.key !== "Escape") return;
    // 放大层是模态：Esc 只该关它，不再往下传给输入框 / 菜单。
    if (typeof event.stopPropagation === "function") event.stopPropagation();
    if (typeof event.preventDefault === "function") event.preventDefault();
    close();
  }

  function open(zoomTitle, nodes) {
    try {
      opener =
        typeof document !== "undefined" && document && document.activeElement
          ? document.activeElement
          : null;
    } catch {
      opener = null;
    }
    title.textContent = typeof zoomTitle === "string" ? zoomTitle : "";
    body.textContent = "";
    const list = resolveNodes(nodes);
    if (list.length > 0) body.append(...list);
    layer.removeAttribute("hidden");
    layer.dataset.open = "true";
    if (!escapeHandler && typeof document !== "undefined" && document && document.addEventListener) {
      escapeHandler = onDocumentKeyDown;
      // 捕获阶段：抽屉里的输入框 / 菜单先看到 Esc 就会把事件吃掉。
      document.addEventListener("keydown", escapeHandler, true);
    }
    focusQuietly(closeButton);
  }

  function close() {
    if (!layer) return;
    layer.setAttribute("hidden", "");
    layer.dataset.open = "false";
    body.textContent = "";
    if (escapeHandler && typeof document !== "undefined" && document && document.removeEventListener) {
      document.removeEventListener("keydown", escapeHandler, true);
    }
    escapeHandler = null;
    const back = opener;
    opener = null;
    // 只在还连着文档时还焦点（气泡可能已经被下一次 render 删了）。
    if (back && back.isConnected !== false && typeof back.focus === "function") focusQuietly(back);
  }

  function isOpen() {
    return Boolean(layer && layer.dataset.open === "true");
  }

  /**
   * 卡片右上角的「放大」按钮。
   *
   * `nodes` 允许是函数：气泡列的正文每帧都可能被 updateRow 原地改写，
   * 点击那一刻再克隆才能保证放大看到的是当前内容。
   */
  function buildButton(label, nodes) {
    const button = el(
      "button",
      {
        type: "button",
        className: "card-zoom-btn",
        "data-role": "card-zoom-open",
        title: "放大看完整内容",
        "aria-label": "放大看完整内容",
      },
      "⤢",
    );
    button.addEventListener("click", (event) => {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      open(typeof label === "string" ? label : "", nodes);
    });
    return button;
  }

  closeButton.addEventListener("click", () => close());
  layer.addEventListener("click", (event) => {
    // 点遮罩关闭；点内容不关（用户要在里面滚动 / 选文字）。
    if (event.target === layer) close();
  });

  return {
    buildButton,
    open,
    close,
    isOpen,
    get element() {
      return layer;
    },
  };
}

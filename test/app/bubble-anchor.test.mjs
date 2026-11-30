// 0.5.0 R2 / D3：展开锚点补偿的纯函数 `computeExpandAnchor`（气泡的「顺滑」根修）。
//
// 为什么它必须是纯函数：补偿发生在 hover 状态切换的那一帧前后，任何一点
// 不确定性都会变成「内容跳一下」。把「差多少 / 要不要补」从 DOM 里摘出来，
// 就能把边界（NaN、亚像素、scrollTop=0）一条条钉死；真 DOM 那边只需要
// 「量两次 top、调一次、赋一次 scrollTop」。
//
// 另有两条**行为**断言（fake DOM）：气泡列真的会在 render 之后记几何、
// 并按锚点把 scrollTop 补回去 —— 不是只测一个孤立的算术函数。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");

const BUBBLES_JS = (await readFile(path.join(REPO, "app", "ui", "agent-bubbles.js"), "utf8")).replace(
  /\r\n/g,
  "\n",
);

/** 去掉注释行，只在真代码里断言（不匹配说明文字）。 */
const code = (source) =>
  source
    .split(/\r?\n/)
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");
const BUBBLES_CODE = code(BUBBLES_JS);

const MODULE_URL = pathToFileURL(path.join(REPO, "app", "ui", "agent-bubbles.js")).href;
let counter = 0;
/** 每次都用新的模块实例（避开 ESM 缓存；模块里没有可变全局，但这样最干净）。 */
async function loadModule() {
  counter += 1;
  return import(`${MODULE_URL}?anchor=${counter}`);
}

/* ============================================================ 纯函数：5 条 */

test("D3：computeExpandAnchor 是具名导出（纯函数，不碰 DOM）", async () => {
  assert.match(
    BUBBLES_CODE,
    /export function computeExpandAnchor\(input\)\s*\{/,
    "必须导出 computeExpandAnchor（卡里点名要求，探针与单测都用它）",
  );
  const mod = await loadModule();
  assert.equal(typeof mod.computeExpandAnchor, "function");
  // 纯：同样的入参两次调用给出同样的结果，且不改入参对象。
  const input = { anchorTop: 100, newTop: 260, scrollTop: 40 };
  const frozen = JSON.stringify(input);
  assert.equal(mod.computeExpandAnchor(input), mod.computeExpandAnchor(input));
  assert.equal(JSON.stringify(input), frozen, "不许改入参");
});

test("D3-1：正 delta（内容变长、锚点被往下推）→ scrollTop 加上差值", async () => {
  const { computeExpandAnchor } = await loadModule();
  // 走查实测的形状：展开前 top=93、展开后 top=505、scrollTop=611 → 补 1023。
  assert.equal(computeExpandAnchor({ anchorTop: 93, newTop: 505, scrollTop: 611 }), 611 + 412);
  assert.equal(computeExpandAnchor({ anchorTop: 100, newTop: 101.5, scrollTop: 0 }), 1.5);
});

test("D3-2：负 delta（内容变短、锚点往上跳）→ scrollTop 减去差值，可以到 0", async () => {
  const { computeExpandAnchor } = await loadModule();
  assert.equal(computeExpandAnchor({ anchorTop: 505, newTop: 93, scrollTop: 1023 }), 1023 - 412);
  // 减到负数就如实返回负数（浏览器自己夹回 0；这里不预夹，否则与真实滚动位置差一截）。
  assert.equal(computeExpandAnchor({ anchorTop: 300, newTop: 100, scrollTop: 50 }), -150);
});

test("D3-3：|delta| ≤ 1（亚像素 / 滚动条取整）→ 返回 null，一次 scrollTop 都不许写", async () => {
  const { computeExpandAnchor } = await loadModule();
  for (const newTop of [100, 100.4, 100.99, 101, 99.01, 99, 99.6]) {
    assert.equal(
      computeExpandAnchor({ anchorTop: 100, newTop, scrollTop: 250 }),
      null,
      `位移 ${newTop - 100}px 不该触发补偿`,
    );
  }
  // 刚好超过 1px 就要补（判定线是「>1」，不是「≥1」）。
  assert.equal(computeExpandAnchor({ anchorTop: 100, newTop: 101.01, scrollTop: 250 }), 251.01);
});

test("D3-4：任何非数字 / 缺字段 / null 入参 → 返回 null（绝不把 scrollTop 写成 NaN）", async () => {
  const { computeExpandAnchor } = await loadModule();
  const bad = [
    {},
    { anchorTop: 100, newTop: 300 },
    { anchorTop: 100, scrollTop: 40 },
    { newTop: 300, scrollTop: 40 },
    { anchorTop: NaN, newTop: 300, scrollTop: 40 },
    { anchorTop: 100, newTop: NaN, scrollTop: 40 },
    { anchorTop: 100, newTop: 300, scrollTop: NaN },
    { anchorTop: Infinity, newTop: 300, scrollTop: 40 },
    { anchorTop: undefined, newTop: undefined, scrollTop: undefined },
    null,
    undefined,
  ];
  for (const input of bad) {
    const out = computeExpandAnchor(input);
    assert.equal(out, null, `入参 ${JSON.stringify(input)} 必须返回 null`);
    assert.equal(Number.isNaN(out), false, "绝不许返回 NaN");
  }
  // 字符串数字是**有效**的（Number("100")=100）：调用方从 dataset 拿到的是字符串。
  // 这是有意的宽松：函数只负责「能不能算」，不负责校验来源类型。
  assert.equal(computeExpandAnchor({ anchorTop: "100", newTop: "300", scrollTop: "40" }), 240);
});

test("D3-5：scrollTop = 0 边界 —— 锚点在视口里往上跳时补成负数，往下掉时从 0 起算", async () => {
  const { computeExpandAnchor } = await loadModule();
  // 从顶部开始（scrollTop=0），锚点被往下推 → 直接补到位（不是 0）。
  assert.equal(computeExpandAnchor({ anchorTop: 40, newTop: 240, scrollTop: 0 }), 200);
  // 从顶部开始，锚点往上跳 → 负数（浏览器会夹成 0，用户看到的就是「已经在顶了」）。
  assert.equal(computeExpandAnchor({ anchorTop: 240, newTop: 40, scrollTop: 0 }), -200);
  // scrollTop=0 且不用补 → null。
  assert.equal(computeExpandAnchor({ anchorTop: 40, newTop: 40.5, scrollTop: 0 }), null);
});

/* ================================================== 行为：渲染后记几何 */

/**
 * 「够用」的 fake DOM：只实现气泡列用到的那几个 API。
 *
 * 与 agent-bubbles.test.mjs 里那份同思路，但额外支持 getBoundingClientRect
 * （锚点补偿必须能量几何）。
 */
function fakeElement(tag) {
  const attributes = {};
  const attrName = (prop) => `data-${String(prop).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
  const node = {
    tagName: String(tag || "").toUpperCase(),
    nodeType: 1,
    children: [],
    attributes,
    dataset: new Proxy(
      {},
      {
        get: (_, prop) => attributes[attrName(prop)],
        set: (_, prop, value) => {
          attributes[attrName(prop)] = String(value);
          return true;
        },
        deleteProperty: (_, prop) => {
          delete attributes[attrName(prop)];
          return true;
        },
        has: (_, prop) => attrName(prop) in attributes,
      },
    ),
    className: "",
    style: {},
    hidden: false,
    open: false,
    scrollTop: 0,
    clientHeight: 0,
    scrollHeight: 0,
    _rect: { top: 0, bottom: 0, height: 0, left: 0, right: 0, width: 0 },
    _text: "",
    _html: "",
    parentNode: null,
    get firstChild() {
      return this.children[0] || null;
    },
    get nextSibling() {
      const parent = this.parentNode;
      if (!parent) return null;
      const index = parent.children.indexOf(this);
      return index >= 0 ? parent.children[index + 1] || null : null;
    },
    set textContent(value) {
      this._text = value === undefined || value === null ? "" : String(value);
      this._html = "";
      for (const child of this.children) child.parentNode = null;
      this.children = [];
    },
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this.children.map((child) => child.textContent).join("");
    },
    set innerHTML(value) {
      this._html = value === undefined || value === null ? "" : String(value);
    },
    get innerHTML() {
      return this._html;
    },
    setAttribute(name, value) {
      attributes[name] = String(value);
      if (name === "class") this.className = String(value);
    },
    getAttribute(name) {
      return name in attributes ? attributes[name] : null;
    },
    removeAttribute(name) {
      delete attributes[name];
    },
    appendChild(child) {
      detach(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    append(...items) {
      for (const item of items) this.appendChild(item);
    },
    insertBefore(child, ref) {
      detach(child);
      child.parentNode = this;
      if (!ref) {
        this.children.push(child);
        return child;
      }
      const index = this.children.indexOf(ref);
      if (index < 0) this.children.push(child);
      else this.children.splice(index, 0, child);
      return child;
    },
    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) this.children.splice(index, 1);
      child.parentNode = null;
      return child;
    },
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    },
    addEventListener(type, fn) {
      this._listeners = this._listeners || {};
      (this._listeners[type] = this._listeners[type] || []).push(fn);
    },
    removeEventListener(type, fn) {
      const list = (this._listeners && this._listeners[type]) || [];
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    },
    dispatch(type, event = {}) {
      const list = (this._listeners && this._listeners[type]) || [];
      for (const fn of list.slice()) fn({ type, target: this, currentTarget: this, ...event });
    },
    getBoundingClientRect() {
      // 若父链上有 live 排布勾子（测试用），先让它按当前 heights 现算一遍 ——
      // 这样「render 之后立刻量」也能量到真几何（与实机一致）。
      let top = this.parentNode;
      while (top) {
        if (typeof top._live === "function") {
          top._live();
          break;
        }
        top = top.parentNode;
      }
      return { ...this._rect };
    },
    closest(selector) {
      const cls = String(selector).replace(/^\./, "");
      let node = this;
      while (node) {
        if (String(node.className || "").split(/\s+/).includes(cls)) return node;
        node = node.parentNode;
      }
      return null;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      const cls = String(selector).replace(/^\./, "");
      const out = [];
      const walk = (n) => {
        for (const child of n.children) {
          if (child.nodeType !== 1) continue;
          if (String(child.className || "").split(/\s+/).includes(cls)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    },
  };
  return node;

  function detach(child) {
    if (child && child.parentNode) child.parentNode.removeChild(child);
  }
}

function installFakeDocument() {
  const original = globalThis.document;
  globalThis.document = {
    createElement: (tag) => fakeElement(tag),
    createTextNode: (text) => ({ nodeType: 3, parentNode: null, textContent: String(text) }),
  };
  return {
    restore() {
      if (original === undefined) delete globalThis.document;
      else globalThis.document = original;
    },
  };
}

function installFakeFrame() {
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  const queue = [];
  globalThis.requestAnimationFrame = (fn) => {
    queue.push(fn);
    return queue.length;
  };
  globalThis.cancelAnimationFrame = (id) => {
    if (id > 0 && id <= queue.length) queue[id - 1] = null;
  };
  return {
    /** 跑掉当前排队的所有帧（一次）。 */
    flush() {
      const pending = queue.splice(0, queue.length);
      for (const fn of pending) if (fn) fn();
    },
    restore() {
      if (originalRaf === undefined) delete globalThis.requestAnimationFrame;
      else globalThis.requestAnimationFrame = originalRaf;
      if (originalCancel === undefined) delete globalThis.cancelAnimationFrame;
      else globalThis.cancelAnimationFrame = originalCancel;
    },
  };
}

/** 造一份 agentStore.getSnapshot() 形状的快照（n 轮 × 2 步）。 */
function snapshot(n = 4) {
  const turns = [];
  for (let r = 1; r <= n; r += 1) {
    turns.push({
      round: r,
      question: `第 ${r} 轮问题`,
      steps: [
        { stepId: `s-${r}-1`, index: 0, kind: "command", status: "done", command: `echo ${r}1`, output: "" },
        { stepId: `s-${r}-2`, index: 1, kind: "command", status: "done", command: `echo ${r}2`, output: "" },
      ],
      summary: `第 ${r} 轮完成`,
      error: null,
    });
  }
  return { currentSessionId: "s-anchor", status: "done", turns, sessionPending: [], error: null };
}

/**
 * 给整列摆一份几何（模拟「收起态 / 展开态」的排布）。
 *
 * 同时挂一个 live 模式：之后 `getBoundingClientRect()` 一律按「当前 heights」
 * 现算 —— 因为实机里几何是**随时**可量的（render 之后立刻量也是对的），
 * 只把 _rect 拷一份会让「render() 里记几何」记到全 0。
 */
function layoutAs(root, heights, scrollTop = 0) {
  const bubbles = root.querySelectorAll(".agent-bubble");
  const apply = () => {
    let cursor = 10;
    for (let i = 0; i < bubbles.length; i += 1) {
      const h = heights(i);
      bubbles[i]._rect = { ...bubbles[i]._rect, top: cursor, bottom: cursor + h, height: h };
      cursor += h + 4;
    }
  };
  apply();
  root.scrollTop = scrollTop;
  root._live = apply;
  return apply;
}

test("D3-行为：render 之后记整列几何，apply 用提前记的那份把 scrollTop 补到位", async () => {
  const fakeDoc = installFakeDocument();
  const fakeFrame = installFakeFrame();
  try {
    const factory = (await loadModule()).default;
    const mount = fakeElement("div");
    const bubble = factory({ mount });
    const root = bubble.element;
    bubble.render(snapshot(4));

    // 收起态：每条 20px + 4px 间隙、从 10px 排；用户滚到 100。
    layoutAs(root, () => 20, 100);
    const memo = bubble.anchor.record();
    // fake 快照每轮 3 条（human + summary + 2 step = 4 条）× 4 轮 = 16 条。
    assert.ok(memo && memo.positions.length === root.querySelectorAll(".agent-bubble").length, "record 必须扫到全部气泡");
    assert.equal(memo.scrollTop, 100, "记的 scrollTop 要照实");
    assert.equal(memo.positions[0].top, 10, "记的是视口 top（getBoundingClientRect）");
    assert.equal(memo.positions[1].top, 34, "20px 高 + 4px 间隙");

    // 位置没变 → 一次都不许写 scrollTop。
    const same = bubble.anchor.apply(11, { memo });
    assert.equal(same.applied, false);
    assert.equal(root.scrollTop, 100);

    // 内容长高把锚点往下顶：用**同一份** memo（top=10）对一份「锚点已到 310」的几何。
    // 先摘掉 live 排布（否则 getBoundingClientRect 会按 heights 立刻重排回 10）。
    delete root._live;
    const anchorNode = memo.positions[0].node;
    anchorNode._rect = { ...anchorNode._rect, top: 310, bottom: 430, height: 120 };
    const moved = bubble.anchor.apply(11, { memo: { positions: [{ node: anchorNode, top: 10, bottom: 30 }], scrollTop: 100 } });
    assert.equal(moved.applied, true, "锚点被顶走时必须补");
    assert.equal(moved.delta, 300, "310 - 10");
    assert.equal(root.scrollTop, 400, "100 + 300：把内容整体挪回去");

    // 一次同步赋值（没有过渡、没有 smooth）—— 只在上面那一行发生过写入。
    assert.equal(/scrollTo|behavior/.test(String(root.scrollTo)), false);
  } finally {
    fakeFrame.restore();
    fakeDoc.restore();
  }
});

test("D3-行为：pointerenter 排一帧后按「进入前记的几何」补偿", async () => {
  const fakeDoc = installFakeDocument();
  const fakeFrame = installFakeFrame();
  try {
    const factory = (await loadModule()).default;
    const mount = fakeElement("div");
    const bubble = factory({ mount });
    const root = bubble.element;
    bubble.render(snapshot(3));

    // hover 之前先让产品记一份几何：直接调 record 钩子（实机上这一步由
    // pointermove / render 完成，但那是异步排帧；测试里必须同步落地，
    // 否则展开后才跑，记下的就成了展开态几何）。
    layoutAs(root, () => 20, 60);
    bubble.anchor.record();
    // 样式切到展开态：每条 120px + 4px —— 第 2 条的 top 从 58 变成 258。
    layoutAs(root, () => 120, 60);
    // 鼠标压在第 2 条里（y=68 ∈ [58,78]）。enter 必须用上面那份挑锚点。
    root.dispatch("pointerenter", { clientY: 68 });
    fakeFrame.flush();
    assert.equal(root.scrollTop, 260, "进入：60 + (258 − 58)");
    // 补偿完之后几何已经变了，产品会重记一份（下一次「变化前」）。
    assert.equal(root.querySelectorAll(".agent-bubble")[2].getBoundingClientRect().top, 258);
  } finally {
    fakeFrame.restore();
    fakeDoc.restore();
  }
});

test("D3-行为：pointerleave 用「进入时」的坐标与「展开前」的几何精确还原", async () => {
  const fakeDoc = installFakeDocument();
  const fakeFrame = installFakeFrame();
  try {
    const factory = (await loadModule()).default;
    const mount = fakeElement("div");
    const bubble = factory({ mount });
    const root = bubble.element;
    bubble.render(snapshot(6));
    const bubbles = root.querySelectorAll(".agent-bubble");
    assert.ok(bubbles.length >= 6);

    // 进入：收起态记一份几何（第 0..2 条 = 10/34/58），然后切展开态（10/134/258），
    // 鼠标压在第 1 条里（y=40 ∈ [34,54]）→ 第 1 条 34 → 134，补 100。
    layoutAs(root, () => 20, 200);
    bubble.anchor.record();
    layoutAs(root, () => 120, 200);
    root.dispatch("pointerenter", { clientY: 40 });
    fakeFrame.flush();
    assert.equal(root.scrollTop, 300, "进入：200 + (134 − 34)");

    // 离开：先切回收起态（10/34/58），leave 的 y=650 指向第 27 条（远在下方）；
    // 若产品用 leaveY 就会钉错条 → scrollTop 会被算成另一个值。
    layoutAs(root, () => 20, 300);
    root.dispatch("pointerleave", { clientY: 650 });
    fakeFrame.flush();
    // 锚点是第 1 条：记的 34、现在 34 → delta=0 → 不写。这一条证明「用的是进入时的 y」
    // 而不是 leave 的 650（那个会选到一条 top≈658 的，delta 也就不同）。
    assert.equal(root.scrollTop, 300, "离开：锚点没动 → 一次都不许写（且钉的是同一条）");
  } finally {
    fakeFrame.restore();
    fakeDoc.restore();
  }
});

test("D3：模块里没有用 scrollTo / smooth（补偿必须一次同步赋值）", () => {
  assert.equal(/scrollTo\s*\(/.test(BUBBLES_CODE), false, "不许用 scrollTo({behavior:'smooth'})");
  assert.equal(/behavior\s*:\s*["']smooth["']/.test(BUBBLES_CODE), false, "不许有 smooth 滚动");
  assert.equal(/scrollIntoView/.test(BUBBLES_CODE), false, "不许用 scrollIntoView（会连 .main 一起滚）");
  // 唯一的补偿写法就是给 scrollTop 赋一次值。
  assert.ok(
    /root\.scrollTop\s*=\s*next;/.test(BUBBLES_CODE),
    "补偿必须是 `root.scrollTop = next` 这一种同步赋值",
  );
});

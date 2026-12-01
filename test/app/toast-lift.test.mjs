// 0.5.0-X1 / X3：toast 弹出时气泡列上移让位；≤480px 收起态列宽 40%。
//
// 本仓库没有 jsdom（见 download-dir-ui.test.mjs 的说明），探针的真浏览器数字
// 落在 .dispatch/0.5.0/x1/probe-*.log 与结果 JSON 里；这里按本仓风格做**纯字符串
// 断言**，把「源码里必须存在的那几处契约」钉住，防止被后来的改动悄悄抹掉：
//
//   X1  气泡列 bottom / max-height 都带 --toast-stack-h；toast.js 负责实测并写入
//   X3  文件末尾有 @media (max-width: 480px)，收起 40% / 展开 60%
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");

async function read(rel) {
  // Windows 上 core.autocrlf=true 的检出会写成 CRLF；统一成 \n 再断言。
  const text = await readFile(path.join(REPO, rel), "utf8");
  return text.replace(/\r\n/g, "\n");
}

const TOAST_JS = await read("app/ui/toast.js");
const COMPONENTS_CSS = await read("app/styles/components.css");

/** 去注释：只看真代码/真声明（说明文字里提到变量不算数）。 */
const TOAST_CODE = TOAST_JS.split(/\r?\n/)
  .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
  .join("\n");
const CSS_STRIPPED = COMPONENTS_CSS.replace(/\/\*[\s\S]*?\*\//g, "");

/** 取 `.selector { ... }` 的声明块（同一选择器多条规则拼起来）。 */
function blockOf(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matches = [...css.matchAll(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\}`, "g"))].map((m) => m[1]);
  return matches.join("\n");
}

/** 气泡列段的正文（段头逐字，与 agent-bubbles.test.mjs 同一套边界）。 */
const SECTION_MARKER =
  "/* =====================================================================\n * 气泡列（0.4.0 需求 4/5：抽屉收起时 AI 过程贴终端右侧显示）";

function bubbleSectionCode() {
  const start = COMPONENTS_CSS.indexOf(SECTION_MARKER);
  assert.ok(start >= 0, "「气泡列」段头必须逐字存在");
  const headEnd = COMPONENTS_CSS.indexOf("*/", start + SECTION_MARKER.length);
  assert.ok(headEnd > start, "段头注释必须闭合");
  const after = headEnd + 2;
  const next = COMPONENTS_CSS.indexOf(
    "/* =====================================================================",
    after,
  );
  const section = COMPONENTS_CSS.slice(after, next > after ? next : COMPONENTS_CSS.length);
  return section.replace(/\/\*[\s\S]*?\*\//g, "");
}

/* ============================================ X1：CSS 侧让位 */

test("X1：.agent-bubbles 主块的 bottom 与 max-height 都让出 --toast-stack-h", () => {
  const rootBlock = blockOf(CSS_STRIPPED, ".agent-bubbles");
  assert.ok(rootBlock.length > 0, "缺少 .agent-bubbles 规则");
  assert.match(
    rootBlock,
    /bottom:\s*calc\(16px \+ 38px \+ 10px \+ var\(--toast-stack-h, 0px\)\)/,
    "toast 在场时整列必须上移（bottom 加 var）",
  );
  assert.match(
    rootBlock,
    /max-height:\s*calc\(100% - 110px - var\(--toast-stack-h, 0px\)\)/,
    "上移后高度上限也要同步扣掉，否则顶部会被裁掉",
  );
  // 默认 0px：没有 toast 时行为与改前逐字一致。
  assert.match(rootBlock, /--toast-stack-h, 0px/);
});

test("X1：hover / focus-within 块的 max-height 同样扣掉 --toast-stack-h（≥2 处）", () => {
  const hoverBlock = blockOf(CSS_STRIPPED, ".agent-bubbles:hover,\n.agent-bubbles:focus-within");
  assert.ok(hoverBlock.length > 0, "缺少 hover / focus-within 放大规则");
  assert.match(hoverBlock, /max-height:\s*calc\(100% - 110px - var\(--toast-stack-h, 0px\)\)/);

  const occurrences = [
    ...CSS_STRIPPED.matchAll(/max-height:\s*calc\(100% - 110px - var\(--toast-stack-h, 0px\)\)/g),
  ].length;
  assert.ok(occurrences >= 2, `主块 + hover 至少两处，实际 ${occurrences}`);
});

test("X1：文件面板展开的让位规则也带 --toast-stack-h（两个偏移量叠加）", () => {
  const filesOpen = blockOf(CSS_STRIPPED, 'html[data-files-open="true"] .agent-bubbles');
  assert.ok(filesOpen.length > 0, "缺少文件面板展开时的让位规则");
  assert.match(
    filesOpen,
    /bottom:\s*calc\(var\(--file-panel-h, 224px\) \+ 16px \+ 38px \+ 10px \+ var\(--toast-stack-h, 0px\)\)/,
    "面板高度与 toast 高度必须一起让位",
  );
});

/* ============================================ X1：toast.js 侧上报 */

test("X1：toast.js 实测并写入 --toast-stack-h", () => {
  assert.ok(TOAST_CODE.includes("--toast-stack-h"), "必须写 --toast-stack-h 这个变量");
  assert.match(TOAST_CODE, /style\.setProperty\(\s*"--toast-stack-h"/, "必须真的写到 documentElement 上");
  assert.match(TOAST_CODE, /getBoundingClientRect\(\)\s*\.height/, "高度必须是实测，不是猜的");
  assert.match(TOAST_CODE, /Math\.round\(/, "取整，避免亚像素抖动反复写");
  // 值未变不重复写。
  assert.match(TOAST_CODE, /if\s*\(value === last[A-Za-z]*StackHeight\)\s*return/, "值未变不许重复写");
});

test("X1：render 结束按帧发布；init 立刻发 0px 并挂 ResizeObserver + resize", () => {
  assert.match(TOAST_CODE, /requestAnimationFrame\(/, "render 后要等下一帧再量");
  assert.match(TOAST_CODE, /typeof requestAnimationFrame === "function"/, "没有 rAF 要能同步降级");

  // init 里：先发一次，再挂 observer 与 resize 监听。
  const initAt = TOAST_CODE.indexOf("init()");
  assert.ok(initAt > 0, "找不到 init()");
  const initBody = TOAST_CODE.slice(initAt, initAt + 1200);
  assert.match(initBody, /publishStackHeight\(\)/, "init 时立刻发布一次（0px）");
  assert.match(initBody, /typeof ResizeObserver === "function"/, "ResizeObserver 要能力探测");
  assert.match(initBody, /new ResizeObserver\(/, "必须真的建 observer");
  assert.match(initBody, /\.observe\(host\)/, "观察的必须是 toast 栈本身");
  assert.match(initBody, /addEventListener\("resize"/, "还要跟视口变化");
});

test("X1：dispose 断开 observer 并摘掉 resize 监听", () => {
  const disposeAt = TOAST_CODE.indexOf("dispose()");
  assert.ok(disposeAt > 0, "找不到 dispose()");
  const disposeBody = TOAST_CODE.slice(disposeAt, disposeAt + 800);
  assert.match(disposeBody, /\.disconnect\(\)/, "dispose 必须断开 observer");
  assert.match(disposeBody, /removeEventListener\("resize"/, "dispose 必须摘掉 resize 监听");
});

test("X1：host 为空时全部跳过，不许抛错", () => {
  // 三个入口都要有 host 守卫（publishStackHeight / Soon / init 的 observe）。
  assert.match(TOAST_CODE, /function publishStackHeight\(\)\s*\{\s*if \(!host\) return;/, "publishStackHeight 要先判 host");
  assert.match(TOAST_CODE, /if \(!host\) return;/, "至少有一处 host 守卫");
  const observeGuard = /if \(host && typeof ResizeObserver === "function"\)/.test(TOAST_CODE);
  assert.ok(observeGuard, "observer 只在 host 存在时挂");
  // 写 :root 失败也只是不上报，不许把 toast 本身搞挂。
  assert.match(TOAST_CODE, /setProperty\("--toast-stack-h", value\)[\s\S]{0,80}catch/, "写变量要 try/catch");
});

/* ============================================ X3：≤480px 列宽 40% */

test("X3：CSS 含 @media (max-width: 480px)，收起 40% / hover·钉住 60%", () => {
  const at = CSS_STRIPPED.indexOf("@media (max-width: 480px)");
  assert.ok(at >= 0, "必须有 480px 断点");

  // 从断点往后找齐这一段的 body（配对花括号），别把后面的规则算进来。
  let depth = 0;
  let end = -1;
  for (let i = CSS_STRIPPED.indexOf("{", at); i < CSS_STRIPPED.length; i += 1) {
    if (CSS_STRIPPED[i] === "{") depth += 1;
    else if (CSS_STRIPPED[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  assert.ok(end > at, "断点块必须闭合");

  // 全文件里两处 480px 断点：气泡段里那处管按钮排布，末尾这处管列宽。
  const blocks = [];
  let from = 0;
  for (;;) {
    const hit = CSS_STRIPPED.indexOf("@media (max-width: 480px)", from);
    if (hit < 0) break;
    blocks.push(hit);
    from = hit + 1;
  }
  assert.ok(blocks.length >= 2, `420/480 两个断点都要在，实际 ${blocks.length}`);

  // 挑出含 [data-role="agent-bubbles"] 的那个 480px 块。
  const lift = blocks.find((pos) => {
    const slice = CSS_STRIPPED.slice(pos, pos + 400);
    return slice.includes('[data-role="agent-bubbles"]');
  });
  assert.ok(lift !== undefined, "480px 断点里必须有 [data-role=\"agent-bubbles\"] 的列宽规则");

  let d = 0;
  let blockEnd = -1;
  for (let i = CSS_STRIPPED.indexOf("{", lift); i < CSS_STRIPPED.length; i += 1) {
    if (CSS_STRIPPED[i] === "{") d += 1;
    else if (CSS_STRIPPED[i] === "}") {
      d -= 1;
      if (d === 0) {
        blockEnd = i;
        break;
      }
    }
  }
  const body = CSS_STRIPPED.slice(CSS_STRIPPED.indexOf("{", lift) + 1, blockEnd);

  assert.match(body, /\[data-role="agent-bubbles"\]\s*\{[^}]*width:\s*40%/, "收起态 40%");
  assert.match(
    body,
    /\[data-role="agent-bubbles"\]:hover[\s\S]*?width:\s*60%/,
    "hover 态 60%",
  );
  assert.match(body, /\[data-role="agent-bubbles"\]:focus-within/, "键盘展开也要 60%");
  assert.match(body, /\[data-role="agent-bubbles"\]\[data-pinned="true"\]/, "钉住的也要 60%");
  // 25% / 45% 的基准值不许被顺手改掉。
  assert.match(blockOf(CSS_STRIPPED, ".agent-bubbles"), /width:\s*25%/, "基准 25% 保持");
  assert.match(
    blockOf(CSS_STRIPPED, ".agent-bubbles:hover,\n.agent-bubbles:focus-within"),
    /width:\s*45%/,
    "基准 45% 保持",
  );
});

test("X3：窄窗列宽规则放在文件末尾，且没在气泡段里再造一个 .agent-bubbles 字面量块", () => {
  const tail = CSS_STRIPPED.slice(-600);
  assert.match(tail, /\[data-role="agent-bubbles"\]/, "新段追加在文件末尾");

  const section = bubbleSectionCode();
  // 气泡段里 .agent-bubbles 字面量块只能有主块 + hover + pinned 这三处（alta 断言）。
  const literals = [...section.matchAll(/(^|\})\s*(\.agent-bubbles[^{}]*)\{/g)].map((m) => m[2].trim());
  for (const selector of literals) {
    assert.ok(
      !/\[data-role="agent-bubbles"\]/.test(selector),
      `媒体查询不许放进气泡段（会污染 blockOf 断言）：${selector}`,
    );
  }
});

test("X3：列宽规则里仍然不许出现 min-width（沿用既有约束，防硬撑列宽）", () => {
  // 既有约束的对象是**列本身**（R7 / R2-D4 两处断言都是量 .agent-bubbles 主块）：
  // 「不许用 min-width 把气泡列撑超过 25%」。段内 `.bubble-btn { min-width: 0 }` 是
  // 收缩护栏（防按钮溢出），不是撑列宽，不在此列。
  const rootBlock = blockOf(CSS_STRIPPED, ".agent-bubbles");
  assert.equal(/min-width/.test(rootBlock), false, ".agent-bubbles 主块里不许有 min-width");

  // 新加的 480px 列宽规则同理：只许写 width，不许用 min-width 绕过百分比。
  const at = CSS_STRIPPED.indexOf('@media (max-width: 480px) {\n  [data-role="agent-bubbles"]');
  if (at >= 0) {
    const slice = CSS_STRIPPED.slice(at, at + 400);
    assert.equal(/min-width/.test(slice), false, "窄窗列宽规则也不许用 min-width 硬撑");
  }

  // 兜底：整个气泡段里 min-width 只许出现在按钮上（且只能是 0）。
  const section = bubbleSectionCode();
  for (const m of section.matchAll(/min-width:\s*([^;]+);/g)) {
    assert.equal(m[1].trim(), "0", `气泡段只剩 .bubble-btn 的 min-width:0，实际 ${m[1]}`);
  }
});

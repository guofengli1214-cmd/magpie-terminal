// 0.4.0 需求 8：AI 会话与终端绑定（切会话先切终端，不再跨终端续会话）的源码级契约。
//
// 为什么是源码级断言而不是 DOM 单测：本仓没有 jsdom（见 download-dir-ui.test.mjs 的说明），
// 这三处接线都发生在 app.js 的装配层（下拉回调 / 发帧前校验 / 切标签订阅），
// 只有真浏览器才能点出来。这里锁死「别人把顺序改回去会当场红」的那几条源码事实，
// 状态机那一半由 test/ai/agent-store.test.mjs 的行为测试覆盖。
//
// 本文件断言的是 onSelectSession 走的**这一条**路：
//   先 selectSession 再把 lastFocusedTerminalId 预置成目标终端，然后 setActive。
// 原因：session-store 的 notify 走 queueMicrotask，订阅在下一拍才跑；订阅里
// 「活动标签变了就 focusTerminalSession()」会把当前会话重置成该终端最新那条，
// 所以必须先 select 再用 lastFocusedTerminalId 把订阅里那个判断挡掉。
// 如果哪天改成「先 setActive 再 select」，第 1 条断言的 lastFocusedTerminalId 下标会先红。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");

async function read(rel) {
  // Windows 上 core.autocrlf=true 的检出会把源文件写成 CRLF，按 `\n` 做的
  // 精确 indexOf 在 CRLF 下恒为 -1，所以先归一化。
  const text = await readFile(path.join(REPO, rel), "utf8");
  return text.replace(/\r\n/g, "\n");
}

const APP_JS = await read("app/app.js");
const AGENT_STORE_JS = await read("app/core/agent-store.js");

/** 去掉注释行，只在真代码里断言（不匹配说明文字）。 */
const code = (source) =>
  source
    .split(/\r?\n/)
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");

const APP_CODE = code(APP_JS);

/**
 * 从 `startMarker` 起把整段函数切出来（含标记本身）。
 *
 * 函数体的起点不是「标记后面第一个 {」：askAgent 的形参里就有 `{ openDrawer }`，
 * 那样会在形参对象处就收尾。所以先扫括号深度，取**圆括号归零后**的第一个 `{`。
 *
 * 为什么不用正则 `[\s\S]*?\n  \},`：函数体里嵌套的 `},` 太多了（对象字面量、
 * 回调），正则会截短，截短后「下标比较」这类断言会假绿。
 */
function blockAfter(source, startMarker, label) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `没找到${label}的起点（源码被改名/删掉了？）：${startMarker}`);
  let parens = 0;
  let braceStart = -1;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "(") parens += 1;
    else if (ch === ")") parens -= 1;
    else if (ch === "{" && parens === 0) {
      braceStart = i;
      break;
    }
  }
  assert.notEqual(braceStart, -1, `${label}起点后面没有函数体：${startMarker}`);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  assert.fail(`${label}的大括号没有闭合（源码可能被截断）：${startMarker}`);
}

const ON_SELECT_MARKER = "onSelectSession: (sessionId) => {";
const ON_SELECT_BODY = blockAfter(APP_CODE, ON_SELECT_MARKER, "onSelectSession");
const ASK_AGENT_BODY = blockAfter(APP_CODE, "function askAgent(payload", "askAgent");
const TERMINAL_OF_MARKER = "function terminalOfAiSession(sessionId) {";
const TERMINAL_OF_BODY = blockAfter(APP_CODE, TERMINAL_OF_MARKER, "terminalOfAiSession");

/** 断言 needle 在 haystack 里出现，失败时给人话。 */
function has(haystack, needle, why) {
  assert.ok(haystack.includes(needle), `缺少 ${needle}：${why}`);
}

/** 断言 a 出现在 b 之前（都必须在场，否则先触发上面的 has）。 */
function before(haystack, a, b, why) {
  const ia = haystack.indexOf(a);
  const ib = haystack.indexOf(b);
  assert.notEqual(ia, -1, `缺少 ${a}：${why}`);
  assert.notEqual(ib, -1, `缺少 ${b}：${why}`);
  assert.ok(ia < ib, `${a} 必须出现在 ${b} 之前（当前 ${ia} vs ${ib}）：${why}`);
}

test("需求8：下拉点会话 → 先切终端标签再切会话（切标签前先把 lastFocusedTerminalId 预置）", () => {
  has(ON_SELECT_BODY, "terminalOfAiSession(", "要先算出这条会话属于哪个终端");
  has(ON_SELECT_BODY, "store.setActive(", "属于别的终端时要把标签切过去");
  has(ON_SELECT_BODY, "agentStore.selectSession(", "标签切完才能真正切会话");
  // 本文件按「select 先、setActive 后、lastFocusedTerminalId 预置挡订阅」这条路断言。
  before(
    ON_SELECT_BODY,
    "lastFocusedTerminalId = ",
    "store.setActive(",
    "订阅是下一拍跑的无条件 focusTerminalSession()，不先预置就会把用户点的那条覆盖成该终端最新那条",
  );
  before(ON_SELECT_BODY, "store.setActive(", "agentStore.selectSession(", "selectSession 必须在 setActive 之后，否则会被切标签带出的 focusTerminal 覆盖");
});

test("需求8：terminalOfAiSession 从会话列表找 terminalId，再回终端 store 取活会话", () => {
  has(TERMINAL_OF_BODY, "sessions.find(", "会话归属来自服务端会话列表（带 terminalId）");
  has(TERMINAL_OF_BODY, "store.getSession(", "要确认这个 terminalId 对应的标签还活着");
});

test("需求8：askAgent 发帧前校验 sessionId 属于活动终端，不匹配就地纠正", () => {
  has(ASK_AGENT_BODY, "currentTerminalId", "要拿当前 AI 会话的归属终端比一比");
  has(ASK_AGENT_BODY, "!== active.id", "归属终端和活动终端不一致就是串台");
  has(ASK_AGENT_BODY, "agentStore.focusTerminal(active.id", "不匹配时改按 active.id 续会话");
});

test("需求8：askAgent 里归属校正在 frame.sessionId 赋值之前", () => {
  before(
    ASK_AGENT_BODY,
    "focusTerminal(active.id",
    "frame.sessionId = aiSessionId",
    "校验必须在把 sessionId 塞进 frame 之前，否则已经发出去别的终端的会话了",
  );
});

test("需求8：focusTerminal 的「list 按 updatedAt 降序」依赖写在注释里", () => {
  // 这条要看**原始源码**（注释已被 code() 洗掉了），否则永远匹配不到。
  const target = "切终端要落到该终端";
  assert.ok(AGENT_STORE_JS.includes(target), `agent-store.js 的 focusTerminal 里缺少注释「${target}」：排序依赖必须写清楚，不然没人知道 find 为什么能当「最新」用`);
  const focusBody = blockAfter(AGENT_STORE_JS, "focusTerminal(terminalId, meta) {", "focusTerminal");
  assert.ok(focusBody.includes(target), `注释「${target}」必须写在 focusTerminal 里面（现在跑到别处去了）`);
});

test("需求8（反向）：不许把 currentServerSessionId() 直接塞进 frame.sessionId", () => {
  assert.doesNotMatch(
    APP_CODE,
    /frame\.sessionId\s*=\s*agentStore\.currentServerSessionId\(\)/,
    "这等于不校验归属就发 sessionId，串台就是这样来的：必须先过 active.id 那道校验",
  );
});

test("回归（反向）：app.js 不许往 document.body 挂东西，也不许用 window.confirm", () => {
  assert.ok(!APP_CODE.includes("document.body.appendChild"), "app.js 又出现了 document.body.appendChild（旧的挂载错误）");
  assert.ok(!APP_CODE.includes("window.confirm"), "app.js 出现了 window.confirm（阻塞式弹窗在沙箱里会挂）");
});

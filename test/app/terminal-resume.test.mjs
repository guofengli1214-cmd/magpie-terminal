// 0.5.0 D2 的前端接线契约：整页刷新后要把终端标签接回来。
//
// 为什么要源码级断言：真正的缺陷在装配层 —— 刷新后 store 是空的，
// handleWsStatus 的 open 分支遍历 snapshot.sessions 零次迭代，一个 pty.attach
// 都不发，服务端 ORPHAN_GRACE_MS（10 秒）一到就回收 PTY，AI 那边在跑的命令
// probe 不到回显（EXEC_UNSUPPORTED）。这一整条路径只有真浏览器按 F5 才点得出来。
//
// 写法照 test/app/agent-attach-wiring.test.mjs（读源码 + code() 去注释 + blockAfter 取体）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");

async function read(rel) {
  // Windows 上 core.autocrlf=true 的检出会把源文件写成 CRLF，精确 indexOf 会恒为 -1。
  const text = await readFile(path.join(REPO, rel), "utf8");
  return text.replace(/\r\n/g, "\n");
}

const APP_JS = await read("app/app.js");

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
 * 先扫圆括号到归零，再取第一个 `{`，然后按大括号深度收尾 —— 正则截短会让
 * 下面「下标比大小」的断言假绿。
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

/** 同一个标记可能出现多次（store.subscribe 在 init 里挂了不止一次）：把每段体都收回来。 */
function allBlocksAfter(source, startMarker) {
  const bodies = [];
  let from = 0;
  for (;;) {
    const start = source.indexOf(startMarker, from);
    if (start === -1) break;
    bodies.push(blockAfter(source.slice(start), startMarker, "store.subscribe 回调"));
    from = start + startMarker.length;
  }
  return bodies;
}

const SEND_PTY_ATTACH_DECL = "function sendPtyAttach(id) {";
const HANDLE_WS_STATUS_DECL = "function handleWsStatus(status) {";
const REMEMBER_TERMINALS_DECL = "function rememberTerminals() {";
const RECALL_TERMINALS_DECL = "function recallTerminals() {";

/* ---------------------------------------------------------------- 1 */

test("D2：pty.attach 全仓恰好 1 处，且落在 sendPtyAttach 的函数体内", () => {
  const hits = [...APP_CODE.matchAll(/type:\s*"pty\.attach"/g)].length;
  assert.equal(hits, 1, `app.js 里 type: "pty.attach" 必须恰好 1 处，实际 ${hits} 处`);
  // 唯一那一处必须在统一发送点里：open 分支与补发都走它，才能共用去重/回滚。
  const body = blockAfter(APP_CODE, SEND_PTY_ATTACH_DECL, "sendPtyAttach");
  assert.ok(
    body.includes('type: "pty.attach"'),
    "pty.attach 必须从 sendPtyAttach 里发出去（唯一发送点）",
  );
});

/* ---------------------------------------------------------------- 2 */

test("D2：sendPtyAttach 有去重登记与发送失败回滚", () => {
  const body = blockAfter(APP_CODE, SEND_PTY_ATTACH_DECL, "sendPtyAttach");
  assert.ok(
    body.includes("resumePendingIds.has(id)"),
    "已发过（还在等 session.resumed / SESSION_GONE）的 id 不许重发",
  );
  assert.ok(body.includes("resumePendingIds.add(id)"), "发之前要登记，否则重连会重复 attach");
  assert.ok(
    body.includes("resumePendingIds.delete(id)"),
    "ws 没连上时要把登记回滚，否则断线期间这条 id 就永远发不出去了",
  );
  // 回滚必须在「发送失败」的分支上（不是无条件 delete）。
  const rollbackAt = body.indexOf("resumePendingIds.delete(id)");
  const sentAt = body.indexOf("wsClient.send(");
  assert.notEqual(sentAt, -1, "sendPtyAttach 里必须真的发帧");
  assert.ok(sentAt < rollbackAt, "先发帧、失败再回滚：顺序反了等于永远不回滚");
});

/* ---------------------------------------------------------------- 3 */

test("D2：handleWsStatus 的 open 分支读记录并补发 attach", () => {
  const body = blockAfter(APP_CODE, HANDLE_WS_STATUS_DECL, "handleWsStatus");
  assert.ok(
    body.includes("recallTerminals()"),
    "刷新后 store 是空的，open 分支必须从 localStorage 把上一页的终端 id 读回来",
  );
  assert.ok(body.includes("sendPtyAttach(session.id)"), "重连（store 里还有 id）逐条认领");
  assert.ok(body.includes("sendPtyAttach(id)"), "刷新（store 为空）按记录逐条补发");
  assert.ok(
    body.includes("terminalsRecallDone = true"),
    "记录读完并派发完之后要把「可以回写」的开关打开，否则 rememberTerminals 永远不落盘",
  );
});

/* ---------------------------------------------------------------- 4 */

test("D2：handleWsStatus 里不再手发 pty.attach（统一走 sendPtyAttach）", () => {
  const body = blockAfter(APP_CODE, HANDLE_WS_STATUS_DECL, "handleWsStatus");
  assert.equal(
    body.includes('wsClient.send({ type: "pty.attach"'),
    false,
    "open 分支不许再手写 pty.attach：去重与回滚都在 sendPtyAttach 里",
  );
  assert.ok(body.includes("sendPtyAttach("), "必须通过 sendPtyAttach 发");
});

/* ---------------------------------------------------------------- 5 */

test("D2：rememberTerminals 开头有 terminalsRecallDone 守卫（否则刷新即自毁记录）", () => {
  const body = blockAfter(APP_CODE, REMEMBER_TERMINALS_DECL, "rememberTerminals");
  const lines = body.split("\n").map((line) => line.trim()).filter(Boolean);
  // lines[0] 是函数声明那一行，lines[1] 才是函数体第一条语句。
  assert.equal(lines[0], "function rememberTerminals() {");
  assert.equal(
    lines[1],
    "if (!terminalsRecallDone) return;",
    `rememberTerminals 的第一条语句必须是 if (!terminalsRecallDone) return;，实际「${lines[1]}」`,
  );
  // 守卫要早于写盘：先看 guard 下标再看 setItem 下标。
  const guardAt = body.indexOf("if (!terminalsRecallDone) return;");
  const writeAt = body.indexOf("window.localStorage.setItem(");
  assert.notEqual(writeAt, -1, "rememberTerminals 必须真的写盘");
  assert.ok(guardAt < writeAt, "守卫必须在写盘之前：刷新瞬间 store 是空的，写了就把记录抹掉了");
});

/* ---------------------------------------------------------------- 6 */

test("D2：recallTerminals / rememberTerminals 都用 TERM_LAST_KEY 且各自兜住异常", () => {
  const remember = blockAfter(APP_CODE, REMEMBER_TERMINALS_DECL, "rememberTerminals");
  const recall = blockAfter(APP_CODE, RECALL_TERMINALS_DECL, "recallTerminals");
  assert.ok(remember.includes("TERM_LAST_KEY"), "写盘要用终端专用的 key");
  assert.ok(recall.includes("TERM_LAST_KEY"), "读盘要用同一个 key");
  assert.ok(
    remember.includes("catch"),
    "localStorage 在沙箱 / 无痕里会抛，写盘失败不许掀翻页面",
  );
  assert.ok(
    recall.includes("catch"),
    "坏数据（手改过的 JSON）也会抛，读盘失败一律当空",
  );
  // 读回来的结构要带 ids 与 activeId 两个字段（activeId 是「刷新前选中的那个」）。
  assert.match(recall, /ids/, "recallTerminals 必须返回 ids");
  assert.match(recall, /activeId/, "recallTerminals 必须返回 activeId（刷新前选中的标签）");
});

/* ---------------------------------------------------------------- 7 */

test("D2：init 的 store.subscribe 回调里回写记录", () => {
  const bodies = allBlocksAfter(APP_CODE, "store.subscribe((snapshot) => {");
  assert.ok(bodies.length > 0, "没找到 store.subscribe((snapshot) => {");
  const withRemember = bodies.filter((body) => body.includes("rememberTerminals()"));
  assert.equal(
    withRemember.length,
    1,
    `必须恰好有一个 store.subscribe 回调调 rememberTerminals()（标签新建/关闭/切换都要落盘），实际 ${withRemember.length} 个`,
  );
  // 那个回调必须是 init 里管标签栏 / AI 开关的那一个（同一块）。
  assert.ok(
    withRemember[0].includes("applyAiOpen("),
    "落盘点应挂在 init 里那个同步 data-ai-open 的回调末尾",
  );
});

/* ---------------------------------------------------------------- 8 */

test('D2：case "session.resumed" 恢复刷新前选中的标签', () => {
  const at = APP_CODE.indexOf('case "session.resumed":');
  assert.notEqual(at, -1, '缺少 case "session.resumed"：补发的 attach 回来了没人处理');
  const body = blockAfter(APP_CODE.slice(at), 'case "session.resumed": {', "session.resumed 分支");
  assert.ok(
    body.includes("lastActiveTerminalId"),
    "刷新后要回到刷新前选中的那个标签，而不是「谁先回来算谁」",
  );
  assert.ok(body.includes("store.setActive(id)"), "恢复焦点还是靠 store.setActive(id)");
  // 顺序：先 replay 再切焦点之外的兜底那句 —— 记忆命中时先切（赋值在前）。
  const rememberAt = body.indexOf("lastActiveTerminalId && lastActiveTerminalId === id");
  const fallbackAt = body.indexOf("if (!store.getSnapshot().activeId ||");
  assert.notEqual(rememberAt, -1, "缺了 lastActiveTerminalId === id 的命中判断");
  assert.notEqual(fallbackAt, -1, "原来的兜底那句（重连 / 首标签）不许删");
  assert.ok(
    rememberAt < fallbackAt,
    "记忆命中的判断要排在兜底之前（否则焦点已经被「谁先回来」抢走了）",
  );
});

/* ---------------------------------------------------------------- 9 */

test("D2：补齐的 SESSION_GONE 分支仍能自愈（移除标签并提示）", () => {
  const at = APP_CODE.indexOf('case "pty.error":');
  assert.notEqual(at, -1, '缺少 case "pty.error"');
  const body = blockAfter(APP_CODE.slice(at), 'case "pty.error": {', "pty.error 分支");
  const goneAt = body.indexOf('frame.code === "SESSION_GONE"');
  assert.notEqual(goneAt, -1, "SESSION_GONE 是补发死 id 的唯一收尾信号，不许删");
  assert.ok(
    body.includes("store.removeSession(frame.id)"),
    "服务端说会话没了就要把标签删掉，否则界面永远转圈 / 留一个死标签",
  );
  assert.ok(
    body.includes("这个标签的会话已经结束，已移除该标签。"),
    "要明确告诉用户「这个标签的会话已经结束」，而不是静默消失",
  );
  assert.ok(
    body.includes("resumePendingIds.delete(frame.id)"),
    "收尾时要把 pending 登记清掉，否则同一个 id 再也 attach 不回来",
  );
});

/* ---------------------------------------------------------------- 10 */

test("D2：AI 与终端的记录是两个不同的 key", () => {
  const aiKey = /const AI_LAST_SESSION_KEY = "([^"]+)"/.exec(APP_CODE);
  const termKey = /const TERM_LAST_KEY = "([^"]+)"/.exec(APP_CODE);
  assert.ok(aiKey, "AI_LAST_SESSION_KEY 的声明不见了（那是 0.5.0 F3 的地盘）");
  assert.ok(termKey, "TERM_LAST_KEY 的声明不见了");
  assert.notEqual(
    aiKey[1],
    termKey[1],
    "AI 会话 id 与终端 id 不是一回事，混成一个 key 会互相覆盖",
  );
  assert.equal(
    aiKey[1],
    "magpie.term.aiLastSession",
    "AI 那个 key 不许被本卡顺手改名（已有测试与旧数据都指着它）",
  );
  assert.equal(termKey[1], "magpie.term.lastTerminals", "终端记录用 magpie.term.lastTerminals");
});

// 0.4.0 需求 6 的前端接线的源码契约：`agent.attach` / `agent.state` / TASK_NOT_FOUND。
//
// 为什么是源码级断言而不是 DOM 单测：这三处都发生在 app.js 的装配层
// （handleWsStatus 的 open 分支、handleFrame 的 case 分支），只有真浏览器
// 才能「断线一次再连回来」点出来。状态机那一半由 test/ai/agent-store.test.mjs
// 的 onState 行为测试覆盖，队列那一半由 ws-client-queue.test.mjs 覆盖。
//
// 写法照 test/app/session-isolation-wiring.test.mjs（读源码 + code() 去注释 + 断言）。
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
const WS_CLIENT_JS = await read("app/core/ws-client.js");

/** 去掉注释行，只在真代码里断言（不匹配说明文字）。 */
const code = (source) =>
  source
    .split(/\r?\n/)
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");

const APP_CODE = code(APP_JS);
const WS_CODE = code(WS_CLIENT_JS);

/**
 * 从 `startMarker` 起把整段函数切出来（含标记本身）。
 *
 * 与 session-isolation-wiring.test.mjs 同一套：先扫圆括号到归零，再取第一个 `{`，
 * 然后按大括号深度收尾 —— 正则截短会让下面「下标比大小」的断言假绿。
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

/* ---------------------------------------------------------------- AC2 */

test("需求6：agent.attach 只在 handleWsStatus 里发（且只发一次）", () => {
  const handleWsStatus = blockAfter(APP_CODE, "function handleWsStatus(status) {", "handleWsStatus");
  assert.ok(
    handleWsStatus.includes("sendAgentAttach("),
    "handleWsStatus 里必须发 agent.attach：服务端 F2 做到了断线不杀任务，前端不发就永远接不回来",
  );
  assert.ok(
    handleWsStatus.includes("agentStore.currentServerSessionId()"),
    "只认当前会话的已落盘 id（草稿 draft: 服务端不认识，别发）",
  );
  // 0.5.0 F3：整页刷新后 store 是空的，currentServerSessionId() 必为 null ——
  // 只能靠 localStorage 里记着的「上次落盘的会话 id」补发，两个候选都要试。
  assert.ok(
    handleWsStatus.includes("recallAiSession()"),
    "刷新后 store 是空的，open 分支必须也试 recallAiSession()（否则正在跑的任务永远接不回来）",
  );
  assert.ok(
    handleWsStatus.includes("sendAgentAttach"),
    "要有一个统一的 attach 发送点（三处登记一起做，否则每次 open 都会重发）",
  );
  // 整个 app.js 里恰好一处（别的分支不许偷偷再发一份）。
  const hits = [...APP_CODE.matchAll(/type:\s*"agent\.attach"/g)].length;
  assert.equal(hits, 1, `app.js 里 type: "agent.attach" 必须恰好 1 处，实际 ${hits} 处`);
});

/* ---------------------------------------------------------------- AC3 */

test('需求6：case "agent.state" 走 agentStore.onState（不许当成 agent.start）', () => {
  const at = APP_CODE.indexOf('case "agent.state":');
  assert.notEqual(at, -1, '缺少 case "agent.state"：重连后服务端回的接管快照没人处理');
  const hits = [...APP_CODE.matchAll(/case "agent\.state":/g)].length;
  assert.equal(hits, 1, `case "agent.state" 必须恰好 1 处，实际 ${hits} 处`);

  const body = blockAfter(APP_CODE.slice(at), 'case "agent.state": {', "agent.state 分支");
  assert.ok(body.includes("agentStore.onState("), "必须调用 store 的续接方法 agentStore.onState(");
  assert.equal(body.includes("agentStore.onStart("), false, "不许当成 agent.start（那会凭空开一轮）");
  // 0.5.0 F3：回应到了要把三处登记一起清（resumePendingAgentAttach / pendingAttachIds /
  // aiAttachWait），都收在 settleAgentAttach 里 —— 所以这里断言的是它，而不是
  // 只删 pending 集合的那一行（那样定时器和 FIFO 队列会漏下来）。
  assert.ok(
    body.includes("settleAgentAttach("),
    "收到 agent.state 就要把该 id 从 pending 集合与 attach 等待队列里删掉",
  );
});

/* ---------------------------------------------------------------- AC3（续） */

test("需求6：TASK_NOT_FOUND 的静默分支在 agentStore.onError 之前", () => {
  const at = APP_CODE.indexOf('case "agent.error":');
  assert.notEqual(at, -1, '缺少 case "agent.error"');
  const body = blockAfter(APP_CODE.slice(at), 'case "agent.error": {', "agent.error 分支");
  const guardAt = body.indexOf("TASK_NOT_FOUND");
  assert.notEqual(
    guardAt,
    -1,
    "agent.attach 撞上「任务已跑完」是每天都发生的正常情况，必须静默丢弃，不许画成红框错误",
  );
  const onErrorAt = body.indexOf("agentStore.onError(");
  assert.notEqual(onErrorAt, -1, "agent.error 必须仍然落到 agentStore.onError(");
  assert.ok(
    guardAt < onErrorAt,
    `TASK_NOT_FOUND 的静默分支必须出现在 agentStore.onError( 之前（当前 ${guardAt} vs ${onErrorAt}）`,
  );
  // 静默条件必须是「code 对上 + 没有 requestId」两条同时成立。
  // 从分支开头切（不是从 TASK_NOT_FOUND 那个字串切 —— 那样会把 `code ===` 切掉）。
  const guard = body.slice(0, onErrorAt);
  assert.match(guard, /code\s*===\s*"TASK_NOT_FOUND"/);
  assert.match(guard, /!frame\.requestId/, "服务端用 requestId:\"\" 标记它不是任何 agent.run 的失败");
  assert.match(guard, /return;/, "命中就必须直接 return，不许继续往下走");
  // 0.5.0 F3：TASK_NOT_FOUND 不再一律静默 —— 服务端这帧不带 aiSessionId，
  // 只能按 FIFO 从 pendingAttachIds 认领一条刚发出去的 attach 并收尾成 done。
  assert.ok(guard.includes("pendingAttachIds"), "TASK_NOT_FOUND 要认领一条等待中的 attach（否则刷新后永远停在「在跑」）");
  assert.ok(guard.includes("applyAttachResult("), "认领到就调 applyAttachResult(id, \"gone\") 收尾");
});

/* ---------------------------------------------------------------- AC4 */

test("需求6：QUEUEABLE_FRAME_TYPES 只含 agent.run / agent.approve / agent.stop", () => {
  const at = WS_CODE.indexOf("QUEUEABLE_FRAME_TYPES");
  assert.notEqual(at, -1, "ws-client.js 必须导出 QUEUEABLE_FRAME_TYPES");
  const decl = /QUEUEABLE_FRAME_TYPES\s*=\s*new Set\(\[([\s\S]*?)\]\)/.exec(WS_CODE);
  assert.ok(decl, "QUEUEABLE_FRAME_TYPES 必须是 new Set([...]) 的形式（要能一眼看出白名单）");
  const members = [...decl[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(
    members.sort(),
    ["agent.approve", "agent.run", "agent.stop"],
    `白名单必须恰好是这三个，实际 ${JSON.stringify(members)}`,
  );
  assert.equal(members.includes("pty.input"), false, "pty.input 绝不能补发（重连后灌字符＝背着用户执行）");
  // 反向：整个文件里 pty.input 一次都不许出现在这个集合内。
  assert.equal(/QUEUEABLE_FRAME_TYPES[\s\S]{0,200}pty\.input/.test(WS_CODE), false);
});

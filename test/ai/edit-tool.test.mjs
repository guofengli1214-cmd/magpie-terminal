// `edit_file` 的行为锁（0.4.0 需求 8：AI 直接改文件 + 改前展示 diff）。
//
// 这里把 SFTP 换成假的（`createAgentRunner({ fs })` 的注入点）：单测不能连真主机。
// 关注三件事：
//   1. 用户不同意就一个字都不写（writeRemoteFile 零次调用）；
//   2. 确认卡里必须带 diff（用户点「同意」之前就能看到要改什么）；
//   3. 审阅结论与 diff 都要落盘（重开会话还能看到放行理由）。

import test from "node:test";
import assert from "node:assert/strict";

import { createAgentRunner } from "../../src/ai/agent.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeSend() {
  const frames = [];
  const send = (frame) => frames.push(frame);
  send.frames = frames;
  send.ofType = (type) => frames.filter((frame) => frame.type === type);
  send.first = (type) => frames.find((frame) => frame.type === type) || null;
  return send;
}

async function waitForFrame(send, type, count = 1, timeoutMs = 5000) {
  const started = Date.now();
  for (;;) {
    const frames = send.ofType(type);
    if (frames.length >= count) return frames;
    if (Date.now() - started > timeoutMs) return frames;
    await sleep(10);
  }
}

async function waitUntil(fn, timeoutMs = 3000) {
  const started = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - started > timeoutMs) return false;
    await sleep(15);
  }
}

function fakeRunner() {
  return {
    calls: [],
    async run(input) {
      this.calls.push(input);
      return { ok: true, exitCode: 0, output: "", truncated: false, durationMs: 1 };
    },
    async probe() {
      return true;
    },
    dispose() {},
  };
}

/** 假远端文件系统：记录读写，内容可预设。 */
function fakeFs({ content = "a\nb\nc", readError = null } = {}) {
  const reads = [];
  const writes = [];
  return {
    reads,
    writes,
    async readRemoteFile(hostId, path) {
      reads.push({ hostId, path });
      if (readError) throw readError;
      return { path, content };
    },
    async writeRemoteFile(hostId, path, data) {
      writes.push({ hostId, path, data });
      return { size: typeof data === "string" ? data.length : 0 };
    },
    async statRemote() {
      return { type: "file", size: 0 };
    },
  };
}

const autoJudge = async () => ({
  decision: "auto",
  reason: "内置只读白名单",
  hit: null,
  risk: null,
  reviewModel: null,
});

const REMOTE_TERMINAL = {
  id: "pty-remote-1",
  kind: "remote",
  shell: "ssh deploy@10.0.4.21",
  hostId: "h-abc",
  hostName: "prod-web-01",
  hostAddr: "10.0.4.21",
};

/** 造一个 generateText：按剧本调 edit_file，最后给一句话。 */
function scriptedEdit(plan, { text = "改好了。" } = {}) {
  const calls = [];
  const fn = async (args) => {
    calls.push(args);
    const tools = args.tools || {};
    for (const item of plan) {
      calls.push({ returned: await tools.edit_file.execute(item, { toolCallId: `call_edit_${calls.length}` }) });
    }
    return { text, steps: [] };
  };
  fn.calls = calls;
  return fn;
}

function startEdit({ plan, send, fs, sessions, text }) {
  const agent = createAgentRunner({
    log: () => {},
    runner: fakeRunner(),
    sessions: sessions || null,
    fs,
    generateText: scriptedEdit(plan, { text }),
    judgeFn: autoJudge,
  });
  const task = agent.start({
    requestId: "r-edit",
    question: "把这个文件改一下",
    sessionId: REMOTE_TERMINAL.id,
    terminal: REMOTE_TERMINAL,
    socket: { marker: "sock-edit" },
    send,
    config: { autonomy: "balanced", allowlist: [] },
  });
  return { agent, task };
}

// ------------------------------------------------------------------ 1. 同意后写入

test("同意后：writeRemoteFile 被调用一次，写入内容等于替换后的文本", async () => {
  const send = makeSend();
  const fs = fakeFs({ content: "a\nb\nc" });
  const { agent } = startEdit({
    plan: [{ path: "/home/deploy/notes.txt", why: "把 b 改成 B", oldText: "b", newText: "B" }],
    send,
    fs,
  });

  const approvals = await waitForFrame(send, "agent.approval");
  assert.equal(approvals.length, 1, "改文件必须先弹确认卡");
  const approval = approvals[0];
  assert.equal(fs.writes.length, 0, "用户点同意之前绝不能写盘");
  assert.equal(approval.kind, "edit");
  assert.equal(approval.path, "/home/deploy/notes.txt");
  assert.ok(approval.diff && Array.isArray(approval.diff.hunks), "确认卡里必须带 diff");

  agent.resolveApproval({ approvalId: approval.approvalId, approved: true });
  await waitForFrame(send, "agent.done");
  await waitUntil(() => fs.writes.length > 0);

  assert.equal(fs.writes.length, 1, `应该只写一次，实际 ${fs.writes.length}`);
  assert.equal(fs.writes[0].hostId, "h-abc");
  assert.equal(fs.writes[0].path, "/home/deploy/notes.txt");
  assert.equal(fs.writes[0].data, "a\nB\nc");

  const step = send.ofType("agent.step").find((frame) => frame.kind === "edit" && frame.status === "done");
  assert.ok(step, "要有一条 kind=edit 的 done 步骤");
  assert.ok(step.diff.added >= 1, `diff.added 应 >= 1，实际 ${step.diff && step.diff.added}`);
});

// ------------------------------------------------------------------ 2. 拒绝

test("拒绝时：writeRemoteFile 零次调用，帧里 status 是 denied", async () => {
  const send = makeSend();
  const fs = fakeFs({ content: "a\nb\nc" });
  const { agent } = startEdit({
    plan: [{ path: "/home/deploy/notes.txt", why: "改掉 b", oldText: "b", newText: "B" }],
    send,
    fs,
  });
  const approval = (await waitForFrame(send, "agent.approval"))[0];
  agent.resolveApproval({ approvalId: approval.approvalId, approved: false });
  await waitForFrame(send, "agent.done");
  await sleep(20);

  assert.equal(fs.writes.length, 0, "被拒绝的改动绝不能写盘");
  const denied = send.ofType("agent.step").find((frame) => frame.status === "denied");
  assert.ok(denied, "要有一条 denied 的步骤");
  assert.equal(denied.kind, "edit");
  assert.ok(denied.userText.includes("拒绝"));
});

// ------------------------------------------------------------------ 3. AMBIGUOUS

test("oldText 在文件里出现两次 → AMBIGUOUS，writeRemoteFile 零次、不弹确认", async () => {
  const send = makeSend();
  const fs = fakeFs({ content: "dup\na\ndup\n" });
  const generateText = async (args) => {
    const returned = await args.tools.edit_file.execute(
      { path: "/home/deploy/x.txt", why: "改 dup", oldText: "dup", newText: "DUP" },
      { toolCallId: "c-ambiguous" },
    );
    assert.equal(returned.error, "AMBIGUOUS");
    return { text: "这段原文不唯一，我再看看。" };
  };
  const agent = createAgentRunner({
    log: () => {},
    runner: fakeRunner(),
    fs,
    generateText,
    judgeFn: autoJudge,
  });
  agent.start({
    requestId: "r-amb",
    question: "改一下",
    sessionId: REMOTE_TERMINAL.id,
    terminal: REMOTE_TERMINAL,
    socket: { marker: "sock-amb" },
    send,
    config: {},
  });
  await waitForFrame(send, "agent.done");
  assert.equal(fs.writes.length, 0);
  assert.equal(agent.pendingCount(), 0, "参数有问题的调用不该进入确认流程");
  assert.equal(send.ofType("agent.approval").length, 0);
});

// ------------------------------------------------------------------ 4. 保护路径

test("保护路径：直接 PROTECTED_PATH，不弹确认（pendingCount 保持 0）", async () => {
  const send = makeSend();
  const fs = fakeFs();
  const returns = [];
  const generateText = async (args) => {
    // `C:/Windows/x.ini` 命中子树表；`/etc` 命中只保护本身的那一张
    // （`/etc/passwd` 有意不在表里：用户自己的文件要能改）。
    for (const path of ["C:/Windows/x.ini", "/etc"]) {
      returns.push(
        await args.tools.edit_file.execute(
          { path, why: "改系统文件", content: "x" },
          { toolCallId: `c-protected-${path}` },
        ),
      );
    }
    return { text: "系统目录我不改。" };
  };
  const agent = createAgentRunner({
    log: () => {},
    runner: fakeRunner(),
    fs,
    generateText,
    judgeFn: autoJudge,
  });
  agent.start({
    requestId: "r-prot",
    question: "改系统文件",
    sessionId: REMOTE_TERMINAL.id,
    terminal: REMOTE_TERMINAL,
    socket: { marker: "sock-prot" },
    send,
    config: {},
  });
  await waitForFrame(send, "agent.done");

  assert.equal(returns.length, 2);
  for (const item of returns) assert.equal(item.error, "PROTECTED_PATH");
  assert.equal(agent.pendingCount(), 0, "受保护路径不许弹确认卡");
  assert.equal(send.ofType("agent.approval").length, 0);
  assert.equal(fs.writes.length, 0);
  assert.equal(fs.reads.length, 0, "硬拒在读盘之前，连读都不该发生");
});

// ------------------------------------------------------------------ 5. 内容一样

test("内容与原文一致 → unchanged:true，writeRemoteFile 零次", async () => {
  const send = makeSend();
  const fs = fakeFs({ content: "a\nb\nc" });
  const returns = [];
  const generateText = async (args) => {
    returns.push(
      await args.tools.edit_file.execute(
        { path: "/home/deploy/same.txt", why: "确认一下", oldText: "b", newText: "b" },
        { toolCallId: "c-unchanged" },
      ),
    );
    return { text: "内容本来就是这样。" };
  };
  const agent = createAgentRunner({
    log: () => {},
    runner: fakeRunner(),
    fs,
    generateText,
    judgeFn: autoJudge,
  });
  agent.start({
    requestId: "r-same",
    question: "保持不变",
    sessionId: REMOTE_TERMINAL.id,
    terminal: REMOTE_TERMINAL,
    socket: { marker: "sock-same" },
    send,
    config: {},
  });
  await waitForFrame(send, "agent.done");
  assert.equal(returns[0].unchanged, true);
  assert.equal(fs.writes.length, 0);
  assert.equal(send.ofType("agent.approval").length, 0);
  assert.equal(send.ofType("agent.step").length, 0, "没改动不该落步骤");
});

// ------------------------------------------------------------------ 6. 审阅落盘

test("review 落盘：最后一次 upsert 里 review.decision 与 diff.added 都在", async () => {
  const send = makeSend();
  const fs = fakeFs({ content: "a\nb\nc" });
  const upserts = [];
  const store = {
    upsertStep: async (_id, step) => {
      upserts.push(step);
      return null;
    },
    getSession: async () => null,
    findByTerminal: async () => null,
    createSession: async () => ({ id: "s-edit-1", title: "" }),
    appendMessage: async () => null,
    setStatus: async () => null,
    markBusy: () => {},
    flush: async () => {},
  };
  const { agent } = startEdit({
    plan: [{ path: "/home/deploy/notes.txt", why: "把 b 改成 B", oldText: "b", newText: "B" }],
    send,
    fs,
    sessions: store,
  });

  const approval = (await waitForFrame(send, "agent.approval"))[0];
  agent.resolveApproval({ approvalId: approval.approvalId, approved: true });
  await waitForFrame(send, "agent.done");
  await waitUntil(() => upserts.some((step) => step.status === "done"));

  const final = upserts.find((step) => step.status === "done");
  assert.ok(final, `要有一次 done 的落盘，实际 ${JSON.stringify(upserts.map((s) => s.status))}`);
  assert.ok(final.review && typeof final.review === "object", "done 那次 upsert 必须带 review");
  assert.equal(final.review.decision, "confirm", "用户点了确认 → decision 是 confirm");
  assert.equal(final.review.tier, "edit");
  assert.equal(typeof final.review.reason, "string");
  assert.ok(final.review.reason.length > 0, "放行理由必须写下来");
  assert.equal(final.editPath, "/home/deploy/notes.txt");
  assert.ok(final.diff && final.diff.added >= 1, "diff 也要落盘");
  // 初始那次 upsert 同样要带 review（自动放行时也能回答「为什么没问我」）。
  assert.ok(upserts[0].review && upserts[0].review.decision === "confirm");
});

// ------------------------------------------------------------------ 7. autoRest

// 0.4.0 b10fix 缺陷 3：用户点过「剩下的都自动执行」之后，edit 路径也自动放行，
// 但以前没写 review.forcedBy —— 前端 reviewHeadline 判 `view.forcedBy === "autoRest"`
// 不成立，落到 decision === "auto" 那一支，把用户自己的授权显示成
// 「AI 自己放行了：用户已选择剩下的都自动执行」（自相矛盾）。
// 命令路径（run_command）早就写了，这里要求 edit 路径与它对齐。
test("autoRest：第二次改文件自动放行时 review.forcedBy === autoRest（与命令路径对齐）", async () => {
  const send = makeSend();
  const fs = fakeFs({ content: "a\nb\nc" });
  const upserts = [];
  const store = {
    upsertStep: async (_id, step) => {
      upserts.push(step);
      return null;
    },
    getSession: async () => null,
    findByTerminal: async () => null,
    createSession: async () => ({ id: "s-edit-autorest", title: "" }),
    appendMessage: async () => null,
    setStatus: async () => null,
    markBusy: () => {},
    flush: async () => {},
  };
  const { agent } = startEdit({
    plan: [
      { path: "/home/deploy/notes.txt", why: "把 b 改成 B", oldText: "b", newText: "B" },
      // 假 fs 不落盘（读永远返回预置内容），所以第二处用原文里还在的 c。
      { path: "/home/deploy/notes.txt", why: "再把 c 改成 C", oldText: "c", newText: "C" },
    ],
    send,
    fs,
    sessions: store,
    text: "改了两处。",
  });

  // 第一处：弹确认卡，用户点「同意」并选 scope=rest（剩下的都自动执行）。
  const approval = (await waitForFrame(send, "agent.approval"))[0];
  agent.resolveApproval({ approvalId: approval.approvalId, approved: true, scope: "rest" });
  await waitForFrame(send, "agent.done");
  await waitUntil(() => upserts.filter((step) => step.status === "done").length >= 2);

  // 第二处不该再问用户。
  assert.equal(send.ofType("agent.approval").length, 1, "scope=rest 之后不许再弹确认卡");

  const steps = send.ofType("agent.step").filter((frame) => frame.kind === "edit");
  const autoStep = steps.find((frame) => frame.review && frame.review.decision === "auto");
  assert.ok(autoStep, `要有一步被自动放行，实际 ${JSON.stringify(steps.map((frame) => frame.review && frame.review.decision))}`);
  assert.equal(autoStep.review.forcedBy, "autoRest", "edit 路径必须写 forcedBy=autoRest（否则前端说是 AI 自己放行的）");
  assert.equal(autoStep.review.tier, "edit-auto", "tier 仍是 edit-auto");
  assert.equal(autoStep.review.reason, "用户已选择剩下的都自动执行");

  // 落盘那份（recordStep → upsertStep）同样要带 forcedBy。
  const persisted = upserts.filter((step) => step.review && step.review.decision === "auto");
  assert.ok(persisted.length > 0, "自动放行也要落盘");
  for (const step of persisted) {
    assert.equal(step.review.forcedBy, "autoRest", "落盘的 review 也要有 forcedBy");
    assert.equal(step.review.tier, "edit-auto");
  }
  // 缺陷 2 顺带：改文件步骤的「为什么」也要落盘。
  assert.ok(
    persisted.every((step) => step.why === "再把 c 改成 C"),
    `落盘的 why 应为「再把 c 改成 C」，实际 ${JSON.stringify(persisted.map((step) => step.why))}`,
  );
});

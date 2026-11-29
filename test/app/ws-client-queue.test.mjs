// 0.4.0 需求 6：`ws-client.send` 在断线期间不许丢「用户明确按下的」关键帧。
//
// 用户感受到的「AI 长任务经常中断」有一半来自这里：用户点「执行」的瞬间正好断线，
// 旧实现 send() 直接 return false，那条 agent.approve 就**永久消失**，服务端空等
// 到 10 分钟超时。本文件锁住六条边界：
//   1. 断线时 agent.approve 排队并返回 true（排队成功 ≠ 没发出去）；
//   2. pty.input 绝不排队（重连后补发敲键＝背着用户执行）；
//   3. open 后按原顺序补发，内容与入队时一致；
//   4. 超过 SEND_QUEUE_MAX 丢最旧的、保留最新的，droppedFrames 上报一次；
//   5. close() 清空 outbox，之后 open 不补发；
//   6. 已连上时 send 立即发出、不进队列。
//
// 假 WebSocket 的思路照抄 test/app/ws-client-stale-token.test.mjs 的
// installFakeWebSocket（那个文件没有导出，所以这里复制一份独立的）。
import test from "node:test";
import assert from "node:assert/strict";

import createWsClient, { QUEUEABLE_FRAME_TYPES, SEND_QUEUE_MAX } from "../../app/core/ws-client.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function installFakeWebSocket() {
  const sockets = [];
  const original = globalThis.WebSocket;
  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;

    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.CONNECTING;
      this.listeners = new Map();
      /** 所有真正 send 出去的字符串（断言补发顺序与内容用）。 */
      this.sent = [];
      sockets.push(this);
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }

    emit(type) {
      if (type === "close") this.readyState = 3;
      for (const fn of this.listeners.get(type) || []) fn({});
    }

    open() {
      this.readyState = FakeWebSocket.OPEN;
      this.emit("open");
    }

    send(data) {
      if (this.readyState !== FakeWebSocket.OPEN) throw new Error("not open");
      this.sent.push(String(data));
    }

    close() {
      this.readyState = 3;
      this.emit("close");
    }
  }
  globalThis.WebSocket = FakeWebSocket;
  return {
    sockets,
    restore() {
      globalThis.WebSocket = original;
    },
  };
}

/** 起一个客户端：假 socket + 收集 onStatus。 */
function makeClient() {
  const fake = installFakeWebSocket();
  const statuses = [];
  const client = createWsClient({
    port: 3795,
    onFrame: () => {},
    onStatus: (status) => statuses.push(status),
    fetchImpl: async () => ({ status: 200 }),
    locationRef: { href: "http://127.0.0.1:3795/", search: "" },
    reload: () => {},
  });
  client.connect();
  return {
    fake,
    client,
    statuses,
    socket: () => fake.sockets[fake.sockets.length - 1],
    restore() {
      client.close();
      fake.restore();
    },
  };
}

test("需求6：未连上时 agent.approve 入队并返回 true（排队成功 ≠ 没发出去）", () => {
  const { client, restore } = makeClient();
  try {
    const frame = { type: "agent.approve", requestId: "r-1", approvalId: "a-1", approved: true, scope: "once" };
    assert.equal(client.send(frame), true, "关键帧必须被接收（排队），返回 false 会让 app.js 提示用户「没发出去」");
    assert.equal(client.outboxSize(), 1);
  } finally {
    restore();
  }
});

test("需求6：未连上时 pty.input 返回 false 且不进队列（敲键绝不补发）", () => {
  const { client, restore } = makeClient();
  try {
    assert.equal(client.send({ type: "pty.input", id: "pty-a", data: "rm -rf /" }), false);
    assert.equal(client.outboxSize(), 0, "pty.input 绝不能排队：重连后补发就是背着用户执行");
    assert.equal(QUEUEABLE_FRAME_TYPES.has("pty.input"), false, "pty.input 不许出现在 QUEUEABLE_FRAME_TYPES 里");
  } finally {
    restore();
  }
});

test("需求6：open 之后按原顺序补发，每条内容与入队时一致", async () => {
  const { client, socket, restore } = makeClient();
  try {
    const frames = [
      { type: "agent.run", requestId: "r-1", question: "看看目录" },
      { type: "agent.approve", requestId: "r-1", approvalId: "a-1", approved: true, scope: "rest" },
      { type: "agent.stop", requestId: "r-1" },
    ];
    for (const frame of frames) assert.equal(client.send(frame), true);
    assert.equal(client.outboxSize(), 3);

    const ws = socket();
    ws.open();
    await sleep(10);

    assert.equal(client.outboxSize(), 0, "补发完队列必须清空");
    assert.deepEqual(ws.sent.map((raw) => JSON.parse(raw)), frames, "顺序与内容必须与入队时逐字一致");
  } finally {
    restore();
  }
});

test("需求6：队列超过上限丢最旧、保留最新，droppedFrames 上报一次", async () => {
  const { client, socket, statuses, restore } = makeClient();
  try {
    const total = SEND_QUEUE_MAX + 3;
    for (let i = 0; i < total; i += 1) {
      assert.equal(client.send({ type: "agent.run", requestId: `r-${i}` }), true);
    }
    assert.equal(client.outboxSize(), SEND_QUEUE_MAX, "队列长度必须被上限卡住");

    const ws = socket();
    ws.open();
    await sleep(10);

    const sentIds = ws.sent.map((raw) => JSON.parse(raw).requestId);
    assert.equal(sentIds.length, SEND_QUEUE_MAX);
    // 丢掉的是最旧的 3 条，最后一条一定还在（用户刚按的那一下最不能丢）。
    assert.deepEqual(
      sentIds.slice(0, 1),
      ["r-3"],
      `最旧的几条必须被丢弃（实际首条 ${sentIds[0]}）`,
    );
    assert.equal(sentIds[sentIds.length - 1], `r-${total - 1}`, "最新入队的必须保留");

    const dropped = statuses.filter((status) => status.droppedFrames !== undefined);
    assert.equal(dropped.length, 1, "droppedFrames 必须上报一次（多了会刷屏）");
    assert.equal(dropped[0].state, "open");
    assert.equal(dropped[0].droppedFrames, 3);
  } finally {
    restore();
  }
});

test("需求6：close() 清空 outbox，之后 open 不补发", async () => {
  const { client, socket, restore } = makeClient();
  try {
    assert.equal(client.send({ type: "agent.stop", requestId: "r-1" }), true);
    assert.equal(client.outboxSize(), 1);

    client.close();
    assert.equal(client.outboxSize(), 0, "close() 之后不许再补发");

    // 就算再冒出一个 open（旧 socket 的迟到事件），队列里也什么都没有。
    const ws = socket();
    ws.open();
    await sleep(10);
    assert.deepEqual(ws.sent, [], "close() 之后 open 不许补发任何帧");
  } finally {
    restore();
  }
});

test("需求6：已连上时 send 立即发出且不进队列", async () => {
  const { client, socket, restore } = makeClient();
  try {
    const ws = socket();
    ws.open();
    await sleep(10);

    const frame = { type: "agent.run", requestId: "r-live" };
    assert.equal(client.send(frame), true);
    assert.equal(client.outboxSize(), 0, "连着的时候不许攒队列");
    assert.deepEqual(JSON.parse(ws.sent[0]), frame);

    // 非关键帧连着时也必须发得出去（pty.input 只在断线时才被拒）。
    assert.equal(client.send({ type: "pty.input", id: "pty-a", data: "ls\n" }), true);
    assert.deepEqual(JSON.parse(ws.sent[1]), { type: "pty.input", id: "pty-a", data: "ls\n" });
  } finally {
    restore();
  }
});

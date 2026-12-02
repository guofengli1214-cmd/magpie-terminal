// 远程 cwd 探测改成 SFTP realpath 的行为锁（TASK-20261202-CWDPROBE）。
//
// **不打真网络**：`client` / `sftp` 都是假对象（只实现用到的那几个回调式方法）。
// 真连接验收留给探针脚本（.dispatch/0.5.0/cwdprobe/probe-cwd.mjs）。
//
// 锁的事：
// - `realpath(".")` 的返回值归一化：OpenSSH for Windows 的 `/C:/…` 去掉前导斜杠，
//   POSIX 的 `/home/user` 原样，UNC（`//server/share`）认不出 → null
// - 尾部斜杠 / CRLF / 空白都去掉
// - SFTP 打不开、realpath 报错、超时 → 一律 null，**绝不抛**（调用方没有 try/catch）
// - 一次探测只开一条 SFTP 通道，且必需 `end()`（不漏通道）
// - 探测过程**不调用 client.exec**（这是本卡的存在理由：exec 会在 Windows 远端
//   起 cmd.exe，终端宿主接管失败就弹 0x800700e8 错误框）

import test from "node:test";
import assert from "node:assert/strict";
import { realpathViaClient, normalizeRemotePath } from "../../src/ssh/sftp.mjs";
import { CWD_PROBE_TIMEOUT_MS, probeRemoteCwd } from "../../src/ssh/registry.mjs";

/**
 * 假 SFTP 通道。
 * @param {{realpath?: (p:string, cb:Function)=>void}} [behaviour]
 */
function fakeSftp(behaviour = {}) {
  const sftp = {
    ended: 0,
    end() {
      sftp.ended += 1;
    },
  };
  sftp.realpath = behaviour.realpath || ((p, cb) => cb(null, "/home/probe"));
  return sftp;
}

/**
 * 假 SSH 连接。记录 exec 是否被调用（本卡要求它一次都不能被调）。
 * @param {{sftp?:(cb:Function)=>void, sftpObject?:object}} [opts]
 */
function fakeClient(opts = {}) {
  const client = {
    execCalls: 0,
    sftpCalls: 0,
    exec(...args) {
      client.execCalls += 1;
      const cb = args[args.length - 1];
      if (typeof cb === "function") setImmediate(() => cb(new Error("exec must not be called")));
      return client;
    },
    sftp(cb) {
      client.sftpCalls += 1;
      if (opts.sftp) return opts.sftp(cb);
      const channel = opts.sftpObject || fakeSftp();
      client.lastSftp = channel;
      setImmediate(() => cb(null, channel));
      return client;
    },
  };
  return client;
}

test("远程 cwd 探测组（SFTP realpath）", async (t) => {
  await t.test("normalizeRemotePath：OpenSSH for Windows 的 /C:/… 去掉前导斜杠", () => {
    // OpenSSH for Windows 实测给的就是这个形态（多一个前导斜杠）。
    assert.equal(normalizeRemotePath("/C:/Users/x"), "C:/Users/x");
    // 反斜杠写法收敛成正斜杠，结果与上面一致。
    assert.equal(normalizeRemotePath("/C:\\Users\\x"), "C:/Users/x");
    // 已经是干净形态的，原样。
    assert.equal(normalizeRemotePath("C:/Users/x"), "C:/Users/x");
    assert.equal(normalizeRemotePath("C:\\Users\\x"), "C:/Users/x");
  });

  await t.test("normalizeRemotePath：POSIX 路径原样返回（不动）", () => {
    assert.equal(normalizeRemotePath("/home/user"), "/home/user");
    assert.equal(normalizeRemotePath("/root"), "/root");
    assert.equal(normalizeRemotePath("/home/deploy"), "/home/deploy");
    assert.equal(normalizeRemotePath("/"), "/");
  });

  await t.test("normalizeRemotePath：UNC / 认不出的形态 → null（宁可不设 cwd）", () => {
    assert.equal(normalizeRemotePath("//server/share"), null);
    assert.equal(normalizeRemotePath("\\\\server\\share"), null);
    // 相对路径：realpath 不该给这种东西，给了也不认。
    assert.equal(normalizeRemotePath("relative/path"), null);
    // 裸盘符 `C:`（没有分隔符）不是绝对路径，不能给下游。
    assert.equal(normalizeRemotePath("C:"), null);
    // 非字符串 / 空串 / 纯空白。
    assert.equal(normalizeRemotePath(""), null);
    assert.equal(normalizeRemotePath("   "), null);
    assert.equal(normalizeRemotePath(null), null);
    assert.equal(normalizeRemotePath(undefined), null);
    assert.equal(normalizeRemotePath(42), null);
  });

  await t.test("normalizeRemotePath：尾部斜杠 / CRLF / 空白都去掉（保留根）", () => {
    assert.equal(normalizeRemotePath("/home/user/"), "/home/user");
    assert.equal(normalizeRemotePath("/home/user///"), "/home/user");
    assert.equal(normalizeRemotePath("C:/Users/x/"), "C:/Users/x");
    assert.equal(normalizeRemotePath("C:\\Users\\x\\"), "C:/Users/x");
    assert.equal(normalizeRemotePath("/C:/Users/x/"), "C:/Users/x");
    assert.equal(normalizeRemotePath("  /home/user  "), "/home/user");
    assert.equal(normalizeRemotePath("/home/user\r\n"), "/home/user");
    assert.equal(normalizeRemotePath("/C:/Users/x\r\n"), "C:/Users/x");
    // 盘根与根不能被削成空。
    assert.equal(normalizeRemotePath("C:/"), "C:/");
    assert.equal(normalizeRemotePath("C:\\"), "C:/");
    assert.equal(normalizeRemotePath("/"), "/");
  });

  await t.test("realpathViaClient：成功返回原始字符串，并关掉 SFTP 通道", async () => {
    const sftp = fakeSftp({ realpath: (p, cb) => cb(null, "/C:/Users/24384") });
    const client = fakeClient({ sftpObject: sftp });
    const resolved = await realpathViaClient(client, ".");
    assert.equal(resolved, "/C:/Users/24384");
    assert.equal(client.execCalls, 0, "realpath 不该碰 exec");
    assert.equal(client.sftpCalls, 1);
    assert.equal(sftp.ended, 1, "通道必须 end()（一次调用一条）");
  });

  await t.test("realpathViaClient：SFTP 打不开 → reject SFTP_OPEN_FAILED", async () => {
    const client = fakeClient({ sftp: (cb) => setImmediate(() => cb(new Error("subsystem unavailable"))) });
    await assert.rejects(realpathViaClient(client, "."), (err) => {
      assert.equal(err.code, "SFTP_OPEN_FAILED");
      return true;
    });
  });

  await t.test("realpathViaClient：realpath 报错 → reject SFTP_REALPATH_FAILED，且仍然 end()", async () => {
    const sftp = fakeSftp({ realpath: (p, cb) => cb(Object.assign(new Error("nope"), { code: 2 })) });
    const client = fakeClient({ sftpObject: sftp });
    await assert.rejects(realpathViaClient(client, "."), (err) => {
      assert.equal(err.code, "SFTP_REALPATH_FAILED");
      return true;
    });
    assert.equal(sftp.ended, 1);
  });

  await t.test("probeRemoteCwd：OpenSSH for Windows → C:/Users/24384（非 /C:/… 形式）", async () => {
    const client = fakeClient({ sftpObject: fakeSftp({ realpath: (p, cb) => cb(null, "/C:/Users/24384") }) });
    const cwd = await probeRemoteCwd(client);
    assert.equal(cwd, "C:/Users/24384");
    assert.equal(client.execCalls, 0, "probeRemoteCwd 不允许用 exec 探测 cwd");
  });

  await t.test("probeRemoteCwd：POSIX → /home/deploy 原样", async () => {
    const client = fakeClient({ sftpObject: fakeSftp({ realpath: (p, cb) => cb(null, "/home/deploy") }) });
    assert.equal(await probeRemoteCwd(client), "/home/deploy");
    assert.equal(client.execCalls, 0);
  });

  await t.test("probeRemoteCwd：SFTP 打不开 → null，不抛", async () => {
    const client = fakeClient({ sftp: (cb) => setImmediate(() => cb(new Error("no sftp subsystem"))) });
    assert.equal(await probeRemoteCwd(client), null);
  });

  await t.test("probeRemoteCwd：realpath 报错 → null，不抛", async () => {
    const client = fakeClient({ sftpObject: fakeSftp({ realpath: (p, cb) => cb(new Error("failure")) }) });
    assert.equal(await probeRemoteCwd(client), null);
  });

  await t.test("probeRemoteCwd：realpath 给出 UNC → null（不给下游坏路径）", async () => {
    const client = fakeClient({ sftpObject: fakeSftp({ realpath: (p, cb) => cb(null, "//server/share") }) });
    assert.equal(await probeRemoteCwd(client), null);
  });

  await t.test("probeRemoteCwd：SFTP 卡住 → 超时后返回 null（不拖死建连）", async () => {
    // 这个测试要真等 CWD_PROBE_TIMEOUT_MS。
    const sftp = fakeSftp({ realpath: () => {} }); // 永不回调
    const client = fakeClient({ sftpObject: sftp });
    const started = Date.now();
    const cwd = await probeRemoteCwd(client);
    const elapsed = Date.now() - started;
    assert.equal(cwd, null);
    assert.ok(elapsed >= CWD_PROBE_TIMEOUT_MS - 100, `等了 ${elapsed}ms，应该至少 ${CWD_PROBE_TIMEOUT_MS}ms`);
    assert.ok(elapsed < CWD_PROBE_TIMEOUT_MS + 2000, `超时没生效：等了 ${elapsed}ms`);
    assert.equal(client.execCalls, 0);
  });

  await t.test("probeRemoteCwd：ssh 卡在 subsystem 握手（client.sftp 不回调）也超时 → null", async () => {
    // V06 自己挑出来的坑：sshd 不接受 sftp 请求时，`client.sftp()` 的回调
    // 可能永远不来。超时预算必须覆盖 open 这一步，否则建连会被挂死。
    const client = fakeClient({ sftp: () => {} }); // 永不回调
    const started = Date.now();
    const cwd = await probeRemoteCwd(client);
    const elapsed = Date.now() - started;
    assert.equal(cwd, null);
    assert.ok(elapsed >= CWD_PROBE_TIMEOUT_MS - 100, `等了 ${elapsed}ms，应该至少 ${CWD_PROBE_TIMEOUT_MS}ms`);
    assert.ok(elapsed < CWD_PROBE_TIMEOUT_MS + 2000, `超时没生效：等了 ${elapsed}ms`);
  });

  await t.test("realpathViaClient：超时后迟到的通道会被关掉（不漏 SFTP）", async () => {
    // 通道比超时晚到：必须在迟到时也被 end() 掉，不然一条卡住的主机会
    // 每次建连都攒一条野通道。
    const sftp = fakeSftp({ realpath: (p, cb) => cb(null, "/home/late") });
    const client = fakeClient({
      sftp: (cb) => setTimeout(() => cb(null, sftp), 250),
    });
    // 超时 → reject（这是 realpathViaClient 自己的契约：失败就 reject，
    // 吞掉并返回 null 是 probeRemoteCwd 的事）。
    await assert.rejects(realpathViaClient(client, ".", 50), (err) => {
      assert.equal(err.code, "SFTP_REALPATH_TIMEOUT");
      return true;
    });
    // 等迟到通道真的开出来，确认它被关掉。
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(sftp.ended, 1, "迟到的通道也必须 end() 一次");
  });

  await t.test("CWD_PROBE_TIMEOUT_MS 仍是 3000（建连不被拖延）", () => {
    assert.equal(CWD_PROBE_TIMEOUT_MS, 3000);
  });
});

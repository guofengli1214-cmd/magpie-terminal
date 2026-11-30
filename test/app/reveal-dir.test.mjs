// 0.5.0 F2：「打开所在文件夹」永远可用 —— 没有下载记录时打开下载目录本身。
//
// 用户实测反馈：「下载了文件，点『打开所在文件夹』没反应」。已查明服务端无罪
// （Bun 下 `explorer /select` 真开窗），问题全在前端：
//   1. 走浏览器兜底下载时从不记录落点 → `lastSavedPath` 永远是 null；
//   2. `revealSaved()` 在这种情况下只弹一句提示，不开窗；
//   3. 设置页 `revealExported()` 没有导出记录时**静默 return**（点了完全没反应）；
//   4. 前端没有「打开下载目录本身」的入口。
//
// 测试套路照抄 download-dir-ui.test.mjs / api-download-dir.test.mjs：
// 纯逻辑与请求形状用真跑（DOM 桩），UI 结构用源码级断言（仓里没有 jsdom）。

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");

async function readSource(rel) {
  return readFile(path.join(REPO, rel), "utf8");
}

/** 取函数体（按大括号配对算到函数真正结束），找不到就抛 —— 免得断言悄悄失效。 */
function bodyOf(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start > 0, `找不到 ${signature}`);
  // 跳过参数表里的默认值（`opts = {}` 里的 `{` 不能当成函数体开头）。
  let paren = source.indexOf("(", start);
  let parens = 0;
  let afterParams = -1;
  for (let i = paren; i < source.length; i += 1) {
    if (source[i] === "(") parens += 1;
    else if (source[i] === ")") {
      parens -= 1;
      if (parens === 0) {
        afterParams = i;
        break;
      }
    }
  }
  assert.ok(afterParams > 0, `${signature} 的参数表没闭合？`);
  const open = source.indexOf("{", afterParams);
  assert.ok(open > afterParams, `${signature} 没有函数体？`);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  assert.fail(`${signature} 的函数体没闭合？`);
}

/* ------------------------- 1. api.revealDownloadDir() ------------------------- */

test("F2-1：api.js 的 revealDownloadDir() 打 POST /api/fs/reveal 且请求体是 {}", async () => {
  const source = await readSource("app/core/api.js");
  assert.match(
    source,
    /revealDownloadDir\(\) \{\s*\n\s*return sendJson\("\/api\/fs\/reveal", "POST", \{\}\);/,
    "不带 path 才能让服务端打开下载目录本身",
  );
  // `revealPath` 必须原样保留（带 path 定位具体文件）。
  assert.match(source, /revealPath\(path\) \{\s*\n\s*return sendJson\("\/api\/fs\/reveal", "POST", \{ path \}\);/);
});

test("F2-1b：revealDownloadDir 真的发空对象（DOM 桩 + fetch 捕获）", async (t) => {
  // app/core/api.js 依赖 document 读注入的 token；与 api-download-dir.test.mjs 同一套桩。
  globalThis.document = { querySelector: () => ({ getAttribute: () => "test-token" }) };
  t.after(() => {
    delete globalThis.document;
    globalThis.fetch = original;
  });
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ ok: true, dir: "C:\\dl" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const api = (await import("../../app/core/api.js")).default;
  const result = await api.revealDownloadDir();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/fs/reveal");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), {}, "必须是空对象，不能带 path");
  assert.equal(result.ok, true);
});

/* --------------------- 2. revealSaved() 无落点时打开下载目录 --------------------- */

test("F2-2：revealSaved 无 lastSavedPath 时调 api.revealDownloadDir()，不再只弹提示", async () => {
  const source = await readSource("app/ui/file-panel.js");
  const body = bodyOf(source, "async function revealSaved() {");
  assert.match(body, /const targetPath = lastSavedPath;/, "入口还是看 lastSavedPath");
  assert.match(
    body,
    /if \(!api \|\| typeof api\.revealDownloadDir !== "function"\) \{[\s\S]*?api\.revealDownloadDir\(\)[\s\S]*?已打开下载目录/,
    "没落点 → 打开下载目录本身（0.5.0）",
  );
  assert.ok(
    body.indexOf("api.revealDownloadDir()") > body.indexOf("已打开所在文件夹：${dirOfEditorial(targetPath)}"),
    "带落点的分支在前，没落点的分支在后",
  );
  assert.ok(!body.includes("这次会话里还没下载过文件"), "旧提示必须删干净（AC3）");
  assert.match(body, /已打开所在文件夹：\$\{dirOfEditorial\(targetPath\)\}/, "有落点时仍定位到具体文件");
  assert.match(body, /这个版本的本地服务不支持打开下载目录。/, "老服务端要说不支持，而不是装死");
});

/* ------------------ 3. 工具栏里有常显的「下载目录」按钮 ------------------ */

test("F2-3：file-panel.js 有 [data-role=\"files-reveal-dir\"] 且创建处没有 hidden: true", async () => {
  const source = await readSource("app/ui/file-panel.js");
  assert.match(source, /"data-role": "files-reveal-dir"/, "需要独立的「下载目录」按钮");
  // 按钮必须进工具栏 tools，不能只活在默认 hidden 的 savedHint 里。
  const start = source.indexOf('"data-role": "files-reveal-dir"');
  const objectStart = source.lastIndexOf("const revealDirButton = el(", start);
  assert.ok(objectStart > 0, "按钮要用 el(...) 创建");
  const created = source.slice(objectStart, start + 40);
  assert.ok(!created.includes("hidden"), "常显按钮不许带 hidden（AC5）");
  assert.match(source, /revealDirButton\.addEventListener\("click", \(\) => void revealSaved\(\)\)/);
  assert.match(source, /tools\.appendChild\(revealDirButton\)/, "要挂进工具栏");
  // savedHint 里的 files-reveal 保留（下载到目录后定位到具体文件）。
  assert.match(source, /"data-role": "files-reveal"/);
  assert.match(source, /"data-role": "files-saved-hint"/);
});

/* ---------------------- 4. 设置页 revealExported 不静默 ---------------------- */

test("F2-4：settings-panel.js 的 revealExported 没有 `if (!lastExportedPath) return;`", async () => {
  const source = await readSource("app/ui/settings-panel.js");
  assert.ok(
    !source.includes("if (!lastExportedPath) return;"),
    "静默 return 必须删掉（AC4）—— 用户点了要有反应",
  );
  const body = bodyOf(source, "async function revealExported() {");
  assert.match(body, /if \(!lastExportedPath\) \{[\s\S]*?api\.revealDownloadDir\(\)/, "没导出记录 → 打开下载目录");
  assert.match(body, /已打开下载目录。/);
  assert.match(body, /这个版本的本地服务不支持打开下载目录。/, "老服务端要说明白");
  assert.match(body, /api\.revealPath\(lastExportedPath\)/, "有记录时仍定位到日志文件");
});

/* --------------------- 5. 设置页「打开下载目录」按钮常显 --------------------- */

test("F2-5：settings-panel.js 的 logRevealButton 创建处没有 hidden: true", async () => {
  const source = await readSource("app/ui/settings-panel.js");
  const start = source.indexOf('"data-role": "logs-reveal"');
  assert.ok(start > 0, "logs-reveal 按钮还在");
  const created = source.slice(start, source.indexOf(");", start) + 2);
  assert.ok(!created.includes("hidden"), `logs-reveal 不许默认隐藏（AC6）：${created}`);
  assert.ok(created.includes("打开下载目录"), "文案改成「打开下载目录」");
  // 导出成功后「显示按钮」的旧逻辑允许保留（初始就可见，设置成可见无害）。
  assert.match(source, /if \(logRevealButton\) logRevealButton\.hidden = false;/);
});

/* ----------------- 6. 浏览器兜底下载：说清楚去了哪个目录 ----------------- */

test("F2-6：legacyDownload 成功文案含「浏览器默认下载目录」且清掉落点", async () => {
  const source = await readSource("app/ui/file-panel.js");
  const body = bodyOf(source, "async function legacyDownload(entry, opts = {}) {");
  assert.match(
    body,
    /onNotice\(`已下载 \$\{entry\.name\}（\$\{formatSize\(blob\.size\)\}），在浏览器默认下载目录`, "ok"\)/,
    "用户得知道文件进了浏览器下载目录",
  );
  assert.match(body, /clearSavedHint\(\)/, "兜底下载没有可定位的本地路径 → 清掉落点，让按钮走「打开下载目录」");
  // 旧三行（anchor + download + click）必须原样保留：回落路径本身的语义不变。
  assert.match(body, /anchor\.download = entry\.name;/);
  assert.match(body, /anchor\.click\(\);/);
  // clearSavedHint 的实现：lastSavedPath = null + 收起回显行。
  const helper = bodyOf(source, "function clearSavedHint() {");
  assert.match(helper, /lastSavedPath = null;/);
  assert.match(helper, /savedHint\.hidden = true;/);
});

test("F2-6b：NO_DOWNLOAD_DIR 静默回落改成人话提示（不再假装存进了目录）", async () => {
  const source = await readSource("app/ui/file-panel.js");
  const body = bodyOf(source, "async function saveToDownloadDir(entry, opts = {}) {");
  assert.match(
    body,
    /if \(data\.code === "NO_DOWNLOAD_DIR"\) \{[\s\S]*?onNotice\("本机还没有可用的下载目录，请在设置里填一个。", "warn"\)[\s\S]*?return null;/,
    "要说明为什么没进目录，同时保留回落",
  );
  // 兜底顺序不变：先目录、失败再回落浏览器下载。
  const download = bodyOf(source, "async function downloadFile(entry, opts = {}) {");
  assert.match(download, /const saved = await saveToDownloadDir\(entry, opts\);/);
  assert.match(download, /if \(saved\) return saved;\s*\n\s*return legacyDownload\(entry, opts\);/);
});

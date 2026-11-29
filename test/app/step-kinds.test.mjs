// 0.4.0 需求 9：卡片按命令特征分型（读文件 / 看目录 / 搜索 / git / 改文件 / 跑命令）。
//
// 用户原话：「ai会话的卡片种类很少，看看还需要加一些什么类型的卡片」
//
// 为什么这些断言在**这里**：
//   * `app/ui/step-kinds.js` 是零 DOM 依赖的纯函数模块 → 直接 import 真跑，不靠正则猜；
//   * `ai-drawer.js` / `components.css` 没有 jsdom（见 download-dir-ui.test.mjs 的说明）
//     → 只用源码断言钉住「卡片真的用上了分型结果」与「新样式进对了段」。
//
// 实测口径（不装作处理了）：本模块**没有**做选项值的解析 —— `head -n 20 b.log`
// 的 subject 会是 `20`（第一个非 `-` 开头的参数），这是卡片那一步允许的、
// 也写在下面第 2 条测试里。引号会剥掉成对的一层：`rg "foo" .` → `foo`。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { classifyStep } from "../../app/ui/step-kinds.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");

async function read(rel) {
  // Windows 上 core.autocrlf=true 的检出会把源文件写成 CRLF；统一成 \n 再断言。
  const text = await readFile(path.join(REPO, rel), "utf8");
  return text.replace(/\r\n/g, "\n");
}

const DRAWER_JS = await read("app/ui/ai-drawer.js");
const DRAWER_CODE = DRAWER_JS.split(/\r?\n/)
  .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
  .join("\n");
const STEP_KINDS_JS = await read("app/ui/step-kinds.js");
const COMPONENTS_CSS = await read("app/styles/components.css");

/** 造一步命令（只要 command 字段，其余走默认）。 */
const cmd = (command, extra) => classifyStep({ kind: "command", command, ...extra });

/* ------------------------------------------------------------ 1. read */

test("1. cat a.txt → read，subject 是文件名", () => {
  assert.deepEqual(cmd("cat a.txt"), { view: "read", label: "读文件", subject: "a.txt" });
});

test("2. head -n 20 b.log → read；**实测** subject 是 20（没做选项值解析）", () => {
  const result = cmd("head -n 20 b.log");
  assert.equal(result.view, "read");
  assert.equal(result.label, "读文件");
  // 本模块只跳过 `-` 开头的参数，不跳过它的值：第一个非选项参数是 `20`。
  // 卡片那一步明确允许这个近似（“20 会被当成 subject 也可接受”），这里如实钉住。
  assert.equal(result.subject, "20", "没做选项值解析：第一个非 - 开头的参数就是 subject");
  // 换成没有选项值的写法，subject 就是文件（证明这条路径本身是对的）。
  assert.equal(cmd("head b.log").subject, "b.log");
});

/* ------------------------------------------------------------ 2. list */

test("3. ls -la /var/log → list，subject 是目录", () => {
  assert.deepEqual(cmd("ls -la /var/log"), { view: "list", label: "看目录", subject: "/var/log" });
});

test("4. ls（没有参数）→ list，subject 是 .", () => {
  assert.deepEqual(cmd("ls"), { view: "list", label: "看目录", subject: "." });
});

/* ------------------------------------------------------------ 3. search */

test("5. grep -rn TODO src → search，subject 是搜索词 TODO", () => {
  assert.deepEqual(cmd("grep -rn TODO src"), { view: "search", label: "搜索", subject: "TODO" });
});

test("6. rg \"foo\" . → search，subject 剥掉成对引号", () => {
  const result = cmd('rg "foo" .');
  assert.equal(result.view, "search");
  assert.equal(result.label, "搜索");
  assert.equal(result.subject, "foo", "成对引号是 shell 的，不是搜索词的一部分");
});

/* ------------------------------------------------------------ 4. git */

test("7. git status → git，subject 是 status，label 是 git status", () => {
  assert.deepEqual(cmd("git status"), { view: "git", label: "git status", subject: "status" });
});

test("8. git diff HEAD → git，subject 是 diff", () => {
  const result = cmd("git diff HEAD");
  assert.equal(result.view, "git");
  assert.equal(result.subject, "diff");
  assert.equal(result.label, "git diff");
});

test("9. git（光一个词）→ git，subject 是空串，label 不拼空格", () => {
  assert.deepEqual(cmd("git"), { view: "git", label: "git", subject: "" });
});

/* ------------------------------------------------------------ 5. 命令头归一 */

test("10. /usr/bin/ls → list（路径前缀被剥掉）", () => {
  assert.deepEqual(cmd("/usr/bin/ls -la"), { view: "list", label: "看目录", subject: "." });
  assert.equal(cmd("/usr/bin/ls home").subject, "home");
});

test("11. dir.exe → list（Windows 的 .exe 后缀被剥掉）", () => {
  assert.deepEqual(cmd("dir.exe"), { view: "list", label: "看目录", subject: "." });
  assert.equal(cmd("dir.exe C:\\tmp").view, "list");
});

/* ------------------------------------------------------------ 6. 管道只看第一段 */

test("12. echo hi | grep hi → command（只看管道的第一段）", () => {
  // 第一段是 `echo hi`，echo 不在任何表里 → 跑命令。规则如此，断言如实。
  assert.deepEqual(cmd("echo hi | grep hi"), { view: "command", label: "跑命令", subject: "" });
  // 反过来：第一段就是 grep 时才认成搜索。
  assert.equal(cmd("grep hi x.txt | head -3").view, "search");
  // 分号与 && 同理。
  assert.equal(cmd("ls; grep x").view, "list");
  assert.equal(cmd("cat a.txt && ls").view, "read");
});

/* ------------------------------------------------------------ 7. 坏输入不许抛 */

test("13. null / \"\" / 123 / 怪对象 → 一律 command，且不抛", () => {
  const inputs = [null, undefined, "", "   ", 123, NaN, true, [], {}, { command: 123 }, { command: null }];
  for (const input of inputs) {
    const result = classifyStep(input);
    assert.deepEqual(
      result,
      { view: "command", label: "跑命令", subject: "" },
      `classifyStep(${JSON.stringify(input)}) 必须兜底成 command`,
    );
  }
  // 没有参数的调用也不许抛。
  assert.deepEqual(classifyStep(), { view: "command", label: "跑命令", subject: "" });
});

/* ------------------------------------------------------------ 8. edit */

test("14. step.kind === \"edit\" → edit，subject 是 editPath", () => {
  assert.deepEqual(
    classifyStep({ kind: "edit", editPath: "app/ui/ai-drawer.js" }),
    { view: "edit", label: "改文件", subject: "app/ui/ai-drawer.js" },
  );
  // edit 步骤不带 command，editPath 缺失时 subject 是空串（不拿 undefined 冒充字符串）。
  assert.deepEqual(classifyStep({ kind: "edit" }), { view: "edit", label: "改文件", subject: "" });
  // kind 是 "note" 的老步骤仍按命令判（这里没命令 → command）。
  assert.equal(classifyStep({ kind: "note", command: "ls" }).view, "list");
});

/* ------------------------------------------------------------ 9. 纯函数（零 DOM） */

test("14b. step-kinds.js 零 DOM 依赖（不许碰 document / window / import 别的模块）", () => {
  const code = STEP_KINDS_JS.split(/\r?\n/)
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");
  assert.equal(/\bdocument\b/.test(code), false, "step-kinds.js 不许碰 document");
  assert.equal(/\bwindow\b/.test(code), false, "step-kinds.js 不许碰 window");
  assert.equal(/^\s*import\s/m.test(code), false, "step-kinds.js 不许 import 任何东西（零依赖）");
  assert.match(STEP_KINDS_JS, /export function classifyStep\(/, "必须导出 classifyStep");
});

/* ------------------------------------------------------------ 10. 抽屉真的用上了 */

test("15. ai-drawer.js 里 classifyStep 至少 2 处（import + 调用）", () => {
  const count = [...DRAWER_JS.matchAll(/classifyStep/g)].length;
  assert.ok(count >= 2, `classifyStep 至少 2 处（import + 调用），实际 ${count}`);
  assert.match(
    DRAWER_JS,
    /import \{ classifyStep \} from "\.\/step-kinds\.js";/,
    "必须是相对路径 import（`/ui/...` 在 node 里会 ENOENT）",
  );
  // 卡片头不再写死 run_command（真 bug 的回归断言）。
  assert.equal(
    /className: "tool-name" \}, "run_command"/.test(DRAWER_CODE),
    false,
    "卡片头的工具名不许再写死 run_command",
  );
  assert.match(
    DRAWER_CODE,
    /className: "tool-name" \}, view\.label\)/,
    "卡片头的工具名必须用 classifyStep 的 label",
  );
});

test("16. 卡片带 data-view，三种差异化渲染的钩子都在", () => {
  assert.match(DRAWER_CODE, /"data-view": view\.view,/, "卡片必须有 data-view 属性");
  assert.match(DRAWER_CODE, /className: `tool step-view-\$\{view\.view\}`/, "卡片必须有 step-view-<view> 类");
  // search 汇总行
  assert.match(DRAWER_CODE, /"data-role": "step-search-count"/, "搜索卡必须有命中行数的探针");
  assert.match(DRAWER_CODE, /命中 \$\{hits\} 行/, "有命中时显示「命中 N 行」");
  assert.match(DRAWER_CODE, /没有命中/, "没有命中时如实说没有命中");
  // git 逐行上色：不许用 innerHTML
  assert.match(DRAWER_CODE, /function buildGitOutputLines\(output\)/, "git 输出必须逐行建节点");
  assert.match(DRAWER_CODE, /className = "git-line git-add"/, "`+` 行加 git-add");
  assert.match(DRAWER_CODE, /className = "git-line git-del"/, "`-` 行加 git-del");
  const card = DRAWER_CODE.slice(
    DRAWER_CODE.indexOf("function buildToolCard(step, snapshot, index) {"),
    DRAWER_CODE.indexOf("function dotTone(status) {"),
  );
  assert.equal(/innerHTML/.test(card), false, "卡片渲染不许用 innerHTML");
  // 改文件卡要显示文件路径（edit 步骤没有 command，以前这张卡的命令区是空的）。
  assert.match(card, /step\.editPath/, "改文件卡必须把文件路径画出来");
  // 既有探针一个都不许动。
  for (const role of ["agent-step", "agent-step-cmd", "agent-step-out", "agent-step-out-toggle"]) {
    assert.ok(card.includes(`"data-role": "${role}"`), `卡片里必须还有 data-role="${role}"`);
  }
  assert.match(card, /out\.setAttribute\("data-collapsed", "true"\)/, "折叠仍是 data-collapsed");
});

/* ------------------------------------------------------------ 11. 样式 */

test("17. 新样式段在气泡列段之前，且没有颜色字面量", () => {
  const start = COMPONENTS_CSS.indexOf(" * 卡片分型（0.4.0 需求 9");
  assert.ok(start > 0, "缺少「卡片分型」样式段");
  const bubbles = COMPONENTS_CSS.indexOf(" * 气泡列（0.4.0 需求 4/5", start);
  assert.ok(bubbles > start, "卡片分型段必须在气泡列段之前（气泡列是最后一段）");
  const section = COMPONENTS_CSS.slice(start, bubbles);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(section), false, "新段不许写死十六进制颜色");
  assert.equal(/\brgba?\(/.test(section), false, "新段不许写死 rgb()/rgba()");

  const stripped = COMPONENTS_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  // git 的 +/- 与放大层的 diff 用同一套变量（同一视觉）。
  const gitAdd = /\.git-add\s*\{([^}]*)\}/.exec(stripped);
  const gitDel = /\.git-del\s*\{([^}]*)\}/.exec(stripped);
  assert.ok(gitAdd, "缺少 .git-add 规则");
  assert.ok(gitDel, "缺少 .git-del 规则");
  assert.match(gitAdd[1], /color:\s*var\(--term-ok\)/, "新增行用 --term-ok（与 .diff-add 同一套）");
  assert.match(gitDel[1], /color:\s*var\(--term-danger\)/, "删除行用 --term-danger（与 .diff-del 同一套）");
  // 搜索汇总行与 read 卡的样式钩子。
  assert.match(stripped, /\.step-search-count\s*\{/, "缺少 .step-search-count 规则");
  assert.match(stripped, /\.step-view-read \[data-role="agent-step-out"\]\s*\{/, "缺少 read 卡输出区规则");
});

/* ------------------------------------------------------------ 12. 真跑 git 逐行上色 */

/** 最小的 fake DOM（与 card-zoom.test.mjs 同一套思路，够 buildGitOutputLines 用）。 */
function fakeNode(tag) {
  return {
    tagName: String(tag || "").toUpperCase(),
    children: [],
    attributes: {},
    className: "",
    textContent: "",
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
  };
}

function installFakeDocument() {
  const original = globalThis.document;
  globalThis.document = {
    createElement: (tag) => fakeNode(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
  };
  return {
    restore() {
      if (original === undefined) delete globalThis.document;
      else globalThis.document = original;
    },
  };
}

test("18. buildGitOutputLines 真跑：+ 行 git-add、- 行 git-del，不用 innerHTML", async () => {
  const fake = installFakeDocument();
  try {
    const { buildGitOutputLines, countOutputLines } = await import("../../app/ui/ai-drawer.js");
    const box = buildGitOutputLines("+added line\n-removed line\n context line\n");
    assert.equal(box.tagName, "PRE");
    // 容器探针与折叠/展开约定一致（老测试靠它）。
    assert.equal(box.attributes["data-role"], "agent-step-out");
    assert.match(box.className, /tool-out/);
    const classes = box.children.map((child) => child.className);
    assert.deepEqual(classes, ["git-line git-add", "git-line git-del", "git-line", "git-line"]);
    assert.equal(box.children[0].textContent, "+added line");
    assert.equal(box.children[1].textContent, "-removed line");
    // 非字符串输入也不许抛（output 字段由服务端给，老会话可能是 undefined）。
    for (const input of [undefined, null, "", 42]) {
      assert.ok(buildGitOutputLines(input), `buildGitOutputLines(${String(input)}) 必须返回节点`);
    }
    // 命中行数：只数非空行。
    assert.equal(countOutputLines("a\nb\n\n  \nc"), 3);
    assert.equal(countOutputLines(""), 0);
    assert.equal(countOutputLines(undefined), 0);
  } finally {
    fake.restore();
  }
});

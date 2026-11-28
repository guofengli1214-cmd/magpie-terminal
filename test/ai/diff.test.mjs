// `lineDiff` 的行为锁（0.4.0 需求 8：改文件前先给用户看 diff）。
//
// 这一段输出会进 agent.step / agent.approval 帧与会话文件，
// 所以除了「差异对不对」，还锁三条退化规则：上下文压缩、hunks 上限、超长文件截断。

import test from "node:test";
import assert from "node:assert/strict";

import {
  DIFF_CONTEXT_LINES,
  DIFF_MAX_HUNKS,
  lineDiff,
} from "../../src/ai/diff.mjs";

const ops = (result) => result.hunks.map((item) => item.op);

test("完全相同：added/removed 都是 0，hunks 只有 ctx 或被压成一条", () => {
  const result = lineDiff("a\nb\nc", "a\nb\nc");
  assert.equal(result.added, 0);
  assert.equal(result.removed, 0);
  assert.equal(result.truncated, false);
  for (const item of result.hunks) assert.equal(item.op, "ctx");

  // 长文件（> 6 行）且完全相同 → 压成一条 `…`，前端不用画一整屏。
  const long = Array.from({ length: 50 }, (_v, index) => `line-${index}`).join("\n");
  const same = lineDiff(long, long);
  assert.equal(same.added, 0);
  assert.equal(same.removed, 0);
  assert.equal(same.hunks.length, 1);
  assert.equal(same.hunks[0].op, "ctx");
  assert.equal(same.hunks[0].text, "…");
});

test("纯新增（before 为空）：全部 add，added 等于行数", () => {
  const result = lineDiff("", "a\nb\nc");
  assert.equal(result.added, 3);
  assert.equal(result.removed, 0);
  assert.deepEqual(ops(result), ["add", "add", "add"]);
  assert.deepEqual(
    result.hunks.map((item) => item.newLine),
    [1, 2, 3],
  );
  assert.deepEqual(
    result.hunks.map((item) => item.oldLine),
    [null, null, null],
  );
  assert.deepEqual(
    result.hunks.map((item) => item.text),
    ["a", "b", "c"],
  );
});

test("纯删除（after 为空）：全部 del", () => {
  const result = lineDiff("a\nb\nc", "");
  assert.equal(result.added, 0);
  assert.equal(result.removed, 3);
  assert.deepEqual(ops(result), ["del", "del", "del"]);
  assert.deepEqual(
    result.hunks.map((item) => item.oldLine),
    [1, 2, 3],
  );
  assert.deepEqual(
    result.hunks.map((item) => item.newLine),
    [null, null, null],
  );
});

test("中间改一行：1 add + 1 del + 前后 ctx 各 3 行（行号对得上）", () => {
  const before = Array.from({ length: 20 }, (_v, index) => `l${index + 1}`).join("\n");
  const after = before.replace("l10", "L10");
  const result = lineDiff(before, after);
  assert.equal(result.added, 1);
  assert.equal(result.removed, 1);
  assert.equal(result.truncated, false);

  const del = result.hunks.filter((item) => item.op === "del");
  const add = result.hunks.filter((item) => item.op === "add");
  assert.equal(del.length, 1);
  assert.equal(add.length, 1);
  assert.equal(del[0].text, "l10");
  assert.equal(del[0].oldLine, 10);
  assert.equal(del[0].newLine, null);
  assert.equal(add[0].text, "L10");
  assert.equal(add[0].newLine, 10);
  assert.equal(add[0].oldLine, null);

  // 变化点前后各留 3 行真正的上下文（多余的被压成 `…`）。
  const beforeChange = result.hunks.slice(0, result.hunks.indexOf(del[0]));
  const afterChange = result.hunks.slice(result.hunks.indexOf(add[0]) + 1);
  assert.deepEqual(
    beforeChange.map((item) => item.text),
    ["…", "l7", "l8", "l9"],
  );
  assert.deepEqual(
    afterChange.map((item) => item.text),
    ["l11", "l12", "l13", "…"],
  );
  assert.equal(DIFF_CONTEXT_LINES, 3);
});

test("两处远离的改动：中间 ctx 被压成 `…`（两段各自带上下文）", () => {
  const before = Array.from({ length: 30 }, (_v, index) => `line-${index + 1}`).join("\n");
  const after = before.replace("line-3", "LINE-3").replace("line-25", "LINE-25");
  const result = lineDiff(before, after);
  assert.equal(result.added, 2);
  assert.equal(result.removed, 2);

  const texts = result.hunks.map((item) => item.text);
  assert.ok(texts.includes("line-3"), "第一处改动要在");
  assert.ok(texts.includes("LINE-25"), "第二处改动要在");
  // 两处改动之间那一大段 ctx 必须被压成一条 `…`。
  const ellipses = result.hunks.filter((item) => item.op === "ctx" && item.text === "…");
  assert.equal(ellipses.length, 1, `中间应正好一个省略标记，实际 ${ellipses.length}`);
  assert.equal(ellipses[0].oldLine, null);
  assert.equal(ellipses[0].newLine, null);
  // 第一处改动之后紧跟的 ctx 不超过 3 行。
  const firstAdd = result.hunks.findIndex((item) => item.op === "add" && item.text === "LINE-3");
  const ctxAfterFirst = result.hunks.slice(firstAdd + 1).findIndex((item) => item.text === "…");
  assert.ok(ctxAfterFirst > 0 && ctxAfterFirst <= DIFF_CONTEXT_LINES, `实际 ${ctxAfterFirst}`);
});

test("行首尾空白差异算改动（不做 trim 等价）", () => {
  const result = lineDiff("  a\nb\nc", "a\nb\nc");
  assert.equal(result.added, 1);
  assert.equal(result.removed, 1);
  const del = result.hunks.find((item) => item.op === "del");
  const add = result.hunks.find((item) => item.op === "add");
  assert.equal(del.text, "  a");
  assert.equal(add.text, "a");

  // 行尾空白同理。
  const tail = lineDiff("a \nb", "a\nb");
  assert.equal(tail.added, 1);
  assert.equal(tail.removed, 1);
});

test("大文件：truncated 置 true，中间用一条提示代替", () => {
  const before = Array.from({ length: 6000 }, (_v, index) => `row-${index + 1}`).join("\n");
  const after = before.replace("row-4500", "ROW-4500");
  const result = lineDiff(before, after);
  assert.equal(result.truncated, true);
  assert.equal(result.added, 1);
  assert.equal(result.removed, 1);
  const marker = result.hunks.find((item) => typeof item.text === "string" && item.text.includes("未展开"));
  assert.ok(marker, `应该有一条「中间 N 行未展开」的提示，实际 ${JSON.stringify(result.hunks.slice(0, 3))}`);
  assert.match(marker.text, /中间 \d+ 行未展开/);
  assert.equal(marker.op, "ctx");
  assert.equal(marker.oldLine, null);
  assert.equal(marker.newLine, null);
  // 改动落进「后 2000 行」那一段（row-4500 在 4001..6000 里），前后各 2000 行都参与 LCS。
  assert.ok(
    result.hunks.some((item) => item.op === "add" && item.text === "ROW-4500"),
    "后 2000 行里的改动要能找到",
  );
  // 改动之后只剩 3 行真正的上下文，尾部那段被压成 `…`。
  assert.deepEqual(
    result.hunks.slice(-4).map((item) => item.text),
    ["row-4501", "row-4502", "row-4503", "…"],
  );
});

test("hunks 上限 400：超出截断并置 truncated", () => {
  const before = Array.from({ length: 1000 }, (_v, index) => `x-${index}`).join("\n");
  const after = before.replace(/^x-/gm, "y-");
  const result = lineDiff(before, after);
  assert.equal(result.truncated, true);
  assert.equal(result.hunks.length, DIFF_MAX_HUNKS);
  assert.equal(result.added, 1000);
  assert.equal(result.removed, 1000);
});

test("空串 vs 空串：无变化且不抛异常", () => {
  const result = lineDiff("", "");
  assert.deepEqual(result, { hunks: [], added: 0, removed: 0, truncated: false });
  // 非字符串输入也按空串处理（工具层的 path/内容可能缺字段）。
  assert.deepEqual(lineDiff(undefined, undefined), { hunks: [], added: 0, removed: 0, truncated: false });
  assert.equal(lineDiff(null, "a").added, 1);
});

test("末尾换行不算改动；行号 1 起、text 不带行号前缀", () => {
  const result = lineDiff("a\nb\n", "a\nb");
  assert.equal(result.added, 0);
  assert.equal(result.removed, 0);

  const single = lineDiff("hello", "hello world");
  const add = single.hunks.find((item) => item.op === "add");
  assert.equal(add.text, "hello world", "text 里不许带 `+` / 行号前缀");
  assert.equal(add.newLine, 1);
});

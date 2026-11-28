// 行级差异（0.4.0 需求 8：AI 改文件前先给用户看 diff）。
//
// 纯函数、零 IO、不引第三方库：标准 LCS 动态规划。
//
// 这段输出要进 `agent.step` / `agent.approval` 帧，还要落进会话文件（单会话 512 KB），
// 所以三条退化上限都是硬编码的（超了就截断并把 truncated 置 true，前端据此提示）：
//   1. 任一侧超过 5000 行 → 只对「前 2000 行 + 后 2000 行」做 LCS，
//      中间用一条 `…（中间 N 行未展开）…` 代替；
//   2. 连续 ctx 超过 6 行 → 只留变化点前后各 3 行，中间压成一条 `…`
//      （前端气泡不用自己再裁）；
//   3. hunks 上限 400 条。
//
// 行尾信息不精确：统一按 `\n` 切、丢掉尾部换行产生的空元素（末尾换行不算改动）。
// `text` 里不带行号前缀 —— 行号在 oldLine / newLine 里（1 起）。

/** hunks 上限。 */
export const DIFF_MAX_HUNKS = 400;
/** 变化点前后保留的上下文行数。 */
export const DIFF_CONTEXT_LINES = 3;
/** 连续 ctx 超过这个条数就压缩成一条 `…`。 */
export const DIFF_CONTEXT_COLLAPSE = 6;
/** 单侧行数超过它就走「前后各 2000 行」的退化路径。 */
export const DIFF_LINE_LIMIT = 5000;
/** 退化路径里前后各保留的行数。 */
export const DIFF_KEEP_LINES = 2000;

const ELLIPSIS = "…";

/** 按 `\n` 切行；空串 → 空数组；尾部换行产生的多余空元素丢掉。 */
function splitLines(value) {
  const text = typeof value === "string" ? value : "";
  if (text.length === 0) return [];
  const lines = text.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function headOf(list, count) {
  return count > 0 ? list.slice(0, count) : [];
}

function tailOf(list, count) {
  return count > 0 ? list.slice(Math.max(list.length - count, 0)) : [];
}

/**
 * 对一段行做 LCS 并输出逐行操作。
 *
 * @param {string[]} a 旧行
 * @param {string[]} b 新行
 * @param {number} oldOffset 旧行的 0 基起始偏移（行号 = 偏移 + 下标 + 1）
 * @param {number} newOffset 新行的 0 基起始偏移
 */
function lcsOps(a, b, oldOffset, newOffset) {
  const out = [];
  let oldNo = oldOffset;
  let newNo = newOffset;
  const n = a.length;
  const m = b.length;

  if (n === 0 || m === 0) {
    for (const text of a) {
      oldNo += 1;
      out.push({ op: "del", oldLine: oldNo, newLine: null, text });
    }
    for (const text of b) {
      newNo += 1;
      out.push({ op: "add", oldLine: null, newLine: newNo, text });
    }
    return out;
  }

  // 表格只存 LCS 长度：(n+1) × (m+1)，LCS 最长不超过 min(n, m)。
  const Table = Math.min(n, m) > 65535 ? Uint32Array : Uint16Array;
  const width = m + 1;
  const table = new Table((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = i * width;
    const next = (i + 1) * width;
    for (let j = m - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) table[row + j] = table[next + j + 1] + 1;
      else {
        const down = table[next + j];
        const right = table[row + j + 1];
        table[row + j] = down >= right ? down : right;
      }
    }
  }

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      oldNo += 1;
      newNo += 1;
      out.push({ op: "ctx", oldLine: oldNo, newLine: newNo, text: a[i] });
      i += 1;
      j += 1;
      continue;
    }
    if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      oldNo += 1;
      out.push({ op: "del", oldLine: oldNo, newLine: null, text: a[i] });
      i += 1;
    } else {
      newNo += 1;
      out.push({ op: "add", oldLine: null, newLine: newNo, text: b[j] });
      j += 1;
    }
  }
  while (i < n) {
    oldNo += 1;
    out.push({ op: "del", oldLine: oldNo, newLine: null, text: a[i] });
    i += 1;
  }
  while (j < m) {
    newNo += 1;
    out.push({ op: "add", oldLine: null, newLine: newNo, text: b[j] });
    j += 1;
  }
  return out;
}

/**
 * 一段改动 → 逐行操作。先剥掉公共前后缀，只对真正不同的中段做 LCS：
 * 公共前后缀一定属于某个最长公共子序列，剥掉不影响结果，但能把表格缩到很小。
 */
function diffSegment(a, b, oldOffset, newOffset) {
  const out = [];
  const n = a.length;
  const m = b.length;

  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix += 1;

  let oldNo = oldOffset;
  let newNo = newOffset;
  for (let k = 0; k < prefix; k += 1) {
    oldNo += 1;
    newNo += 1;
    out.push({ op: "ctx", oldLine: oldNo, newLine: newNo, text: a[k] });
  }
  const midA = a.slice(prefix, n - suffix);
  const midB = b.slice(prefix, m - suffix);
  out.push(...lcsOps(midA, midB, oldNo, newNo));
  oldNo += midA.length;
  newNo += midB.length;
  for (let k = 0; k < suffix; k += 1) {
    oldNo += 1;
    newNo += 1;
    out.push({ op: "ctx", oldLine: oldNo, newLine: newNo, text: a[n - suffix + k] });
  }
  return out;
}

/**
 * 上下文压缩：连续 ctx 超过阈值时只留变化点前后各 3 行，中间压成一条 `…`。
 * 文件开头/结尾的那一段没有变化点，只留靠变化一侧的 3 行（另一侧是文件边界）。
 */
function clipContext(ops, contextLines, collapseThreshold) {
  const out = [];
  const marker = { op: "ctx", oldLine: null, newLine: null, text: ELLIPSIS };
  let index = 0;
  while (index < ops.length) {
    const item = ops[index];
    if (item.op !== "ctx") {
      out.push(item);
      index += 1;
      continue;
    }
    let end = index;
    while (end < ops.length && ops[end].op === "ctx") end += 1;
    const run = ops.slice(index, end);
    const atStart = index === 0;
    const atEnd = end === ops.length;
    if (run.length <= collapseThreshold) {
      out.push(...run);
    } else if (atStart && atEnd) {
      // 整份内容都没改：压成一条，前端不用画一整屏。
      out.push(marker);
    } else if (atStart) {
      out.push(marker, ...tailOf(run, contextLines));
    } else if (atEnd) {
      out.push(...headOf(run, contextLines), marker);
    } else {
      out.push(...headOf(run, contextLines), marker, ...tailOf(run, contextLines));
    }
    index = end;
  }
  return out;
}

/** 超长文件：只取前 keep 行与后 keep 行，中间被跳过的行数单独记。 */
function sliceSegments(lines, keep) {
  const limit = keep > 0 ? keep : DIFF_KEEP_LINES;
  if (lines.length <= limit * 2) {
    return { head: lines, tail: [], tailStart: lines.length, hidden: 0 };
  }
  return {
    head: lines.slice(0, limit),
    tail: lines.slice(lines.length - limit),
    tailStart: lines.length - limit,
    hidden: lines.length - limit * 2,
  };
}

/**
 * 行级差异。
 *
 * @param {string} before 改之前的内容
 * @param {string} after 改之后的内容
 * @param {object} [opts] 仅供测试/调参：maxHunks / contextLines / collapseThreshold / lineLimit / keepLines
 * @returns {{hunks: Array<{op:"ctx"|"add"|"del", oldLine:number|null, newLine:number|null, text:string}>,
 *            added:number, removed:number, truncated:boolean}}
 */
export function lineDiff(before, after, opts = {}) {
  const options = opts && typeof opts === "object" ? opts : {};
  const maxHunks = Number.isInteger(options.maxHunks) && options.maxHunks > 0 ? options.maxHunks : DIFF_MAX_HUNKS;
  const contextLines =
    Number.isInteger(options.contextLines) && options.contextLines >= 0 ? options.contextLines : DIFF_CONTEXT_LINES;
  const collapseThreshold =
    Number.isInteger(options.collapseThreshold) && options.collapseThreshold >= 0
      ? options.collapseThreshold
      : DIFF_CONTEXT_COLLAPSE;
  const lineLimit = Number.isInteger(options.lineLimit) && options.lineLimit > 0 ? options.lineLimit : DIFF_LINE_LIMIT;
  const keepLines = Number.isInteger(options.keepLines) && options.keepLines > 0 ? options.keepLines : DIFF_KEEP_LINES;

  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);

  let raw = [];
  let hunks = [];
  let truncated = false;

  if (beforeLines.length > lineLimit || afterLines.length > lineLimit) {
    // 退化：前后各 2000 行分别做 LCS（拼成一段等价，但行号不会在接缝处跳变），
    // 中间那条提示单独插在两者之间。
    const oldSeg = sliceSegments(beforeLines, keepLines);
    const newSeg = sliceSegments(afterLines, keepLines);
    const headOps = diffSegment(oldSeg.head, newSeg.head, 0, 0);
    const tailOps = diffSegment(oldSeg.tail, newSeg.tail, oldSeg.tailStart, newSeg.tailStart);
    raw = [...headOps, ...tailOps];
    const hidden = Math.max(oldSeg.hidden, newSeg.hidden);
    hunks = [
      ...clipContext(headOps, contextLines, collapseThreshold),
      ...(hidden > 0
        ? [{ op: "ctx", oldLine: null, newLine: null, text: `…（中间 ${hidden} 行未展开）…` }]
        : []),
      ...clipContext(tailOps, contextLines, collapseThreshold),
    ];
    truncated = true;
  } else {
    raw = diffSegment(beforeLines, afterLines, 0, 0);
    hunks = clipContext(raw, contextLines, collapseThreshold);
  }

  let added = 0;
  let removed = 0;
  for (const item of raw) {
    if (item.op === "add") added += 1;
    else if (item.op === "del") removed += 1;
  }

  if (hunks.length > maxHunks) {
    hunks = hunks.slice(0, maxHunks);
    truncated = true;
  }

  return { hunks, added, removed, truncated };
}

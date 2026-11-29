// 0.4.0 需求 9：按命令特征给「工具卡」分型。
//
// 用户原话：「ai会话的卡片种类很少，看看还需要加一些什么类型的卡片」
// 本轮不加服务端工具（服务端只有 run_command / edit_file），只在**前端**从命令
// 特征认出更具体的卡片种类：读文件 / 看目录 / 搜索 / git / 改文件 / 跑命令。
//
// 为什么单独一个文件：这是纯函数（不 import DOM、不 import store），
// `node --test` 可以直接 import 它做行为断言，不必装 jsdom。
// 命名注意：返回值里机器名用 `view`，不用 `kind` —— 调用方传进来的 step 自己
// 已经有一个 `kind`（"command" / "edit" / "note"），两个都叫 kind 会读错。

/** view → 给人看的中文名。改这里就是改卡片头那四个字。 */
const VIEW_LABEL = {
  edit: "改文件",
  read: "读文件",
  list: "看目录",
  search: "搜索",
  git: "git",
  command: "跑命令",
};

/** 读文件的命令头。 */
const READ_HEADS = new Set(["cat", "head", "tail", "less", "more", "type", "Get-Content", "bat"]);

/** 看目录的命令头。 */
const LIST_HEADS = new Set(["ls", "dir", "tree", "Get-ChildItem", "ll", "la"]);

/** 搜索的命令头。 */
const SEARCH_HEADS = new Set(["grep", "rg", "ag", "findstr", "Select-String", "ack"]);

/** 兜底：认不出来就是「跑命令」。 */
function fallback() {
  return { view: "command", label: VIEW_LABEL.command, subject: "" };
}

/**
 * 命令 → 分词数组。
 *
 * 只在**第一段**上判（管道 `|` / 分号 `;` / `&&` / `||` 之后是另一条命令，
 * 那条命令不决定这张卡是什么）。没做引号解析：`rg "foo" .` 会切出 `"foo"`，
 * 去掉引号就是搜索词，这就够了。
 */
function tokensOf(command) {
  if (typeof command !== "string") return [];
  const first = command.trim().split(/[|;\n]|&&|\|\|/)[0] || "";
  return first
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

/**
 * 第一个词 → 命令头：去掉路径前缀（`/bin/ls` → `ls`）与 Windows 的 `.exe` 后缀
 * （`dir.exe` → `dir`）。不做大小写归一：`Select-String` / `Get-Content` 的写法
 * 本身就是要识别的特征，靠 Set 精确匹配，猜大小写反而会误判。
 */
function headOf(token) {
  const bare = String(token || "")
    .split(/[\\/]/)
    .pop();
  return bare.replace(/\.exe$/i, "");
}

/** 选项：以 `-` 开头（`/x` 不算 —— Windows 绝对路径 `C:/x` 与 `Get-ChildItem` 的
 *  `/` 都出现在非选项位置，把 `/` 当选项前缀会误吃路径）。 */
function isOption(token) {
  return token.startsWith("-");
}

/** 第一个非选项参数（没有就返回 ""）。 */
function firstOperand(args) {
  for (const token of args) {
    if (!isOption(token)) return token;
  }
  return "";
}

/** 剥掉成对的引号（`"foo"` → `foo`）；不成对就不动。 */
function unquote(token) {
  const text = String(token || "");
  if (text.length < 2) return text;
  const first = text[0];
  if ((first === '"' || first === "'") && text[text.length - 1] === first) return text.slice(1, -1);
  return text;
}

/**
 * 把一步归类成一张卡片。
 *
 * @param {{kind?: string, command?: string, editPath?: string}} step
 * @returns {{view: string, label: string, subject: string}}
 *   view：机器名（edit/read/list/search/git/command）；label：卡片头上给人看的中文名；
 *   subject：这条命令针对的对象（文件路径 / 目录 / 搜索词 / git 子命令），取不到给 ""。
 */
export function classifyStep(step) {
  try {
    if (!step || typeof step !== "object") return fallback();
    // 改文件是服务端给的 kind，不靠命令猜：edit 步骤本来就不带 command。
    if (step.kind === "edit") {
      return {
        view: "edit",
        label: VIEW_LABEL.edit,
        subject: typeof step.editPath === "string" ? step.editPath : "",
      };
    }
    const tokens = tokensOf(step.command);
    if (tokens.length === 0) return fallback();
    const head = headOf(tokens[0]);
    if (!head) return fallback();
    const args = tokens.slice(1);

    if (READ_HEADS.has(head)) {
      return { view: "read", label: VIEW_LABEL.read, subject: firstOperand(args) };
    }
    if (LIST_HEADS.has(head)) {
      return { view: "list", label: VIEW_LABEL.list, subject: firstOperand(args) || "." };
    }
    if (SEARCH_HEADS.has(head)) {
      // grep / rg 的第一个非选项参数就是搜索词（pattern）。
      // 命令行上常写成 `rg "foo" .`，引号是 shell 的，不是搜索词的一部分 —— 剥掉成对的引号。
      return { view: "search", label: VIEW_LABEL.search, subject: unquote(firstOperand(args)) };
    }
    if (head === "git") {
      const sub = args.length > 0 && !isOption(args[0]) ? args[0] : args.find((t) => !isOption(t)) || "";
      return {
        view: "git",
        label: sub ? `git ${sub}` : VIEW_LABEL.git,
        subject: sub,
      };
    }
    return fallback();
  } catch {
    // 规矩：不许抛。前端每次重画都会走这里，一个坏 step 不能白掉整条时间线。
    return fallback();
  }
}

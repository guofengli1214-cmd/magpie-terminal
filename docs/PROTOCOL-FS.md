# `/api/fs` 协议（本机文件侧）

0.3.0 起本机文件面板已删：`/api/fs/*` 只剩 `POST /api/fs/reveal` 一个接口，其余 action
一律 404 `NOT_FOUND`（文案「没有这个文件接口（本机文件面板已删）。」）。文件读写全部走
`/api/hosts/:id/fs/*`（远程）。

本文件只写 reveal 的契约。鉴权与其他 `/api/*` 一致：需要 `x-magpie-term-token`（没有 → 403）。

---

## 1. `POST /api/fs/reveal`

在用户的文件管理器里定位到下载目录里的某个文件 / 文件夹，或者（不带 `path` 时）
**直接打开下载目录本身**。实现见 `src/server/routes/fs.mjs` 的 `handleReveal()` /
`revealDownloadDir()`，argv 计算在 `src/fs/reveal.mjs` 的 `revealArgv()`。

### 1.1 请求体

```ts
// 形形 1：定位一个文件 / 文件夹（0.4.0 的旧行为，0.5.0 一字未改）
{ path: string }        // 绝对路径，且必须落在当前生效的下载目录内

// 形形 2：什么都不带（0.5.0 新增）
{}                      // 或空 body、或合法 JSON 但不是对象（null / 数组 / 数字）
```

**关键区分（0.5.0）**：以前「合法 JSON 但没有 `path`」和「不是合法 JSON」都是
400 `BAD_BODY`，前端在没下载过文件时点「打开所在文件夹」完全没反应。现在：

| 请求体 | 行为 |
|---|---|
| `{}` / 空 body / `null` / 数组 / 非对象 | 打开**下载目录本身** |
| JSON 语法坏（如 `"{bad"`） | 400 `BAD_BODY`，`userText` 是「请求体不是合法的 JSON。」 |
| `{path: "…"}` | 走旧的「必须在下载目录内」判定 |

实现上用 `parseJsonBody(buffer)` 区分两种失败（`{ok:true,value}` / `{ok:false}`）；
老的 `parseJson()` 对外行为不变（仍然把两种失败都压成 `null`）。

### 1.2 响应

| 情况 | 状态码 | body |
|---|---|---|
| 打开成功 | 200 | `{ ok: true, revealed: true }` |
| 下载目录拿不到（`readDownloadDir()` 返回 null） | 503 | `{ ok: false, code: "DOWNLOAD_DIR_UNAVAILABLE", userText: "本机还没有可用的下载目录。" }` |
| 下载目录不存在 | 自动 `mkdir(recursive)` 后继续；建不出来 → 503 | `{ ok: false, code: "DOWNLOAD_DIR_UNAVAILABLE", userText: "下载目录建不出来：<原因>" }` |
| 下载目录存在但不是目录 | 503 | `{ ok: false, code: "DOWNLOAD_DIR_UNAVAILABLE", userText: "下载目录不是一个文件夹。" }` |
| 带 `path` 但不在下载目录内 | 400 | `{ code: "REVEAL_OUT_OF_SCOPE", userText: "只能打开下载目录里的文件或文件夹。" }` |
| 带 `path` 但路径不合法（相对路径 / 空 / 超长 / 含 `\0`） | 400 | `{ code: "INVALID_PATH", … }` |
| 带 `path` 但目标不存在 | 400 | `{ code: "NOT_FOUND", … }` |
| 系统没有打开文件夹的程序（`ENOENT`） | 500 | `{ ok: false, code: "REVEAL_NO_COMMAND", … }` |
| 命令以非 0 退出（win32 + explorer.exe 的 0/1 除外） | 500 | `{ ok: false, code: "REVEAL_EXIT", … }` |
| 不是合法 JSON | 400 | `{ code: "BAD_BODY", userText: "请求体不是合法的 JSON。" }` |

`statusOf()` 的映射里 `DOWNLOAD_DIR_UNAVAILABLE → 503`（0.5.0 补的）。

### 1.3 argv（按宿主平台）

| 平台 | 文件 | 目录 |
|---|---|---|
| win32 | `explorer.exe` + `/select,<文件>` | `explorer.exe` + `<目录>` |
| darwin | `open` + `-R <文件>` | `open` + `<目录>` |
| 其它 | `xdg-open` + `<文件所在目录>` | `xdg-open` + `<目录>` |

「打开下载目录本身」永远走**目录**那一列（`isDirectory: true`，不带 `/select,`）。

`revealPath()` 是 async 且**如实回报**结果（0.4.0 E2）：它会等 `'error'` / `'exit'`，
不会无条件回 200。`explorer.exe` 的退出码 0 与 1 都算成功；等 `REVEAL_WAIT_MS`
（1500ms）还没退出也按成功算（它可能把请求转交给已有实例后自己挂着）。

日志只记 basename 与命令，不记完整路径（`REVEAL_OPENED` / `REVEAL_FAILED`）。

---

## 2. 落盘相关

`POST /api/hosts/:id/fs/save`（远程文件保存到下载目录）仍然是：未设置目录时
返回 200 + `{ok:false, code:"NO_DOWNLOAD_DIR"}`（前端据此回落浏览器下载）。
`GET /api/config` 的 `downloadDir` / `downloadDirDefault` / `downloadDirEffective` 语义
见 `docs/PROTOCOL-AGENT.md` §1。

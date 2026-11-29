// 长任务不中断的关键：替掉 Node 内置 fetch 的 300 秒 bodyTimeout。
//
// 为什么需要这个文件：
//   Node 24 内置的 fetch 是 undici 实现，它对**响应体两次数据块之间的最大间隔**
//   硬编码了默认 `bodyTimeout = 300_000 ms`（不是请求总时长）。AI 在终端里跑一条长
//   命令时，整个 SSE 流完全静止不发数据；一旦静默超过 300 秒，连接被 undici 自己掐断，
//   报 `TypeError: terminated` + `cause.code = UND_ERR_BODY_TIMEOUT`。
//   实测（.dispatch/0.4.0/probe-fetch-timeout.mjs，服务器发完 SSE 头后静默 380 秒）：
//     [server] 306.7s client connection closed (elapsed 306.7s)
//     [test] 306.7s FETCH FAILED after 306.7s
//     [test] message=terminated
//     [test] cause=UND_ERR_BODY_TIMEOUT
//     [test] VERDICT: 300 秒断点，与 undici bodyTimeout 默认值吻合 —— 根因确认
//   放宽应用层的 MAX_STEPS / 命令超时 / 静默阈值治不了这个——断的是 HTTP 连接本身。
//
// 做法：用 node:http / node:https 自造一个签名等于 `typeof globalThis.fetch` 的函数，
// 不设任何 socket / body 空闲超时，返回包着 ReadableStream 的
// 标准 `Response`。AI SDK 的 provider 通过 `fetch` 选项透传（FetchFunction =
// typeof globalThis.fetch），所以 `createOpenAICompatible({ ..., fetch })` 直接能用。
//
// 不是所有请求都自己接管：只有「我们自己能安全接管」的请求才走 node:http，
// 其余（非 http(s) 协议、非字符串 body、认不出的 input）一律转给原生 fetch。

import http from "node:http";
import https from "node:https";

/**
 * 把 fetch 的 `input` 压成 URL 字符串；认不出来返回 null（交给原生）。
 * 支持：字符串、URL、带 `url` 的 Request 形状。
 * @param {unknown} input
 * @returns {string | null}
 */
function toUrlString(input) {
  if (typeof input === "string") return input;
  if (input && typeof input === "object") {
    if (typeof input.url === "string" && input.url.length > 0) return input.url;
    if (typeof input.href === "string" && input.href.length > 0) return input.href;
  }
  return null;
}

/**
 * 把 init.headers 的三种形态（Headers 实例 / [[k,v]] 数组 / 普通对象）统一成普通对象。
 * @param {unknown} headers
 * @returns {Record<string, string | string[]>}
 */
function toPlainHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== "object") return out;
  const put = (key, value) => {
    if (key === undefined || key === null || value === undefined) return;
    out[String(key)] = Array.isArray(value) ? value.map((v) => String(v)) : String(value);
  };
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && pair.length >= 2) put(pair[0], pair[1]);
    }
  } else if (typeof headers.forEach === "function") {
    // Headers 实例：forEach(value, key)
    headers.forEach((value, key) => put(key, value));
  } else {
    for (const [key, value] of Object.entries(headers)) put(key, value);
  }
  return out;
}

/**
 * 造一个不会因为空闲被掐断的 fetch。
 *
 * @param {object} [options]
 * @param {typeof globalThis.fetch} [options.baseFetch] 兜底用的原生 fetch，默认 globalThis.fetch。
 * @param {number} [options.idleTimeoutMs] 空闲断开阈值，默认 0 表示**永不因空闲断开**；
 *   只有测试才传非 0 值来验证这条通路真的尊重这个开关。
 * @returns {typeof globalThis.fetch}
 */
export function createLongFetch(options) {
  const opts = options && typeof options === "object" ? options : {};
  const baseFetch = typeof opts.baseFetch === "function" ? opts.baseFetch : globalThis.fetch;
  const idleTimeoutMs =
    typeof opts.idleTimeoutMs === "number" && Number.isFinite(opts.idleTimeoutMs) && opts.idleTimeoutMs > 0
      ? opts.idleTimeoutMs
      : 0;

  /** @type {typeof globalThis.fetch} */
  const longFetch = (input, init) => {
    const initObj = init && typeof init === "object" ? init : {};
    const urlStr = toUrlString(input);
    if (urlStr === null) return baseFetch(input, init);

    let url;
    try {
      url = new URL(urlStr);
    } catch {
      return baseFetch(input, init);
    }
    // 非 http(s)（例如 data:）自己接管容易出错，交给原生。
    if (url.protocol !== "http:" && url.protocol !== "https:") return baseFetch(input, init);

    const body = initObj.body;
    // 非字符串 body（FormData / ReadableStream / Blob / URLSearchParams…）自己写会出错。
    if (body !== undefined && body !== null && typeof body !== "string") return baseFetch(input, init);

    const mod = url.protocol === "https:" ? https : http;
    const method = typeof initObj.method === "string" && initObj.method ? initObj.method.toUpperCase() : "GET";

    const headers = toPlainHeaders(initObj.headers);
    // 这三个头我们自己重设：别让对方压缩（省得自己解压）、长度自己算、连接自己管。
    for (const key of Object.keys(headers)) {
      const lower = key.toLowerCase();
      if (lower === "accept-encoding" || lower === "content-length" || lower === "connection") delete headers[key];
    }
    headers["accept-encoding"] = "identity";
    if (typeof body === "string") headers["content-length"] = String(Buffer.byteLength(body));

    return new Promise((resolve, reject) => {
      const req = mod.request({
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers,
      });

      // 请求阶段的错误要 reject；已经 resolve 之后不再 reject（settled 标志）。
      let settled = false;
      let bodyController = null;
      let destroyError = null;

      const failStream = (err) => {
        if (!bodyController) return;
        try {
          bodyController.error(err);
        } catch {
          /* 流可能已关闭 / 已 error，忽略 */
        }
      };
      const destroy = (err) => {
        if (err) destroyError = err;
        try {
          req.destroy(err);
        } catch {
          /* 已经销毁，忽略 */
        }
      };

      if (idleTimeoutMs > 0) {
        // 显式开关：只有测试会走到这里，验证空闲断开这条路真的受控。
        req.setTimeout(idleTimeoutMs, () =>
          destroy(new Error(`long-fetch idle timeout: 连续 ${idleTimeoutMs}ms 没收到任何数据`)),
        );
      } else {
        // 核心：不许有 socket 空闲超时，否则长命令静默期会被掐断（undici 的 300 秒就是这个坑）。
        req.setTimeout(0);
      }

      req.on("error", (err) => {
        if (!settled) {
          settled = true;
          reject(err);
          return;
        }
        failStream(err);
      });

      // 尊重 init.signal：已 aborted 立即 destroy，否则挂一次 abort 监听。
      if (initObj.signal && typeof initObj.signal.addEventListener === "function") {
        if (initObj.signal.aborted) {
          destroy(new Error("long-fetch aborted"));
        } else {
          initObj.signal.addEventListener("abort", () => destroy(new Error("long-fetch aborted")), { once: true });
        }
      }

      req.on("response", (res) => {
        const outHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) {
            for (const item of value) outHeaders.append(key, String(item));
          } else {
            outHeaders.set(key, String(value));
          }
        }

        const stream = new ReadableStream({
          start(controller) {
            bodyController = controller;
            res.on("data", (chunk) => {
              try {
                controller.enqueue(new Uint8Array(chunk));
              } catch {
                /* 流已关闭，忽略 */
              }
            });
            res.on("end", () => {
              try {
                controller.close();
              } catch {
                /* 已关闭，忽略 */
              }
            });
            res.on("error", (err) => failStream(err));
            res.on("aborted", () => failStream(destroyError || new Error("long-fetch aborted")));
          },
          cancel() {
            // 读端取消时也要销毁底层 request / socket，不能泄漏连接。
            try {
              res.destroy();
            } catch {
              /* 已销毁，忽略 */
            }
          },
        });

        settled = true;
        resolve(
          new Response(stream, {
            status: res.statusCode,
            statusText: res.statusMessage || "",
            headers: outHeaders,
          }),
        );
      });

      if (typeof body === "string") req.write(body);
      req.end();
    });
  };

  return longFetch;
}

/**
 * 公共 HTTP 工具 —— 请求重试、超时、令牌指纹
 *
 * ===== 为什么单独抽出来 =====
 *
 * 2026-12-11 审计发现 push-kv.mjs 和 diagnose.mjs 各自实现了一份
 * 「带重试的 fetch」和「sha256 指纹」，逻辑还不完全一样：
 *   diagnose 会重试 3 次、只在连不上时重试；
 *   push-kv 的重试写在 main 里，和业务逻辑混在一起。
 * 两份实现意味着修一个 bug 要改两处，且容易改漏。
 *
 * 所以收拢到这里。两个脚本都只依赖本模块。
 */

/** 默认超时：诊断脚本对跨境链路要留足余量 */
export const DEFAULT_TIMEOUT_MS = 20000

/**
 * 带重试的请求。
 *
 * 只有「连不上」类的错误才重试（超时 / reset / DNS），
 * HTTP 4xx/5xx 是服务端明确响应，重试没有意义且浪费时间。
 *
 * @param {string} url
 * @param {object} [opts]
 * @param {RequestInit} [opts.fetchInit]  传给 fetch 的额外参数
 * @param {number} [opts.retries]         总尝试次数，默认 3
 * @param {number} [opts.timeoutMs]       单次超时
 * @param {number} [opts.retryDelayMs]    重试间隔
 * @returns {Promise<{status:number,text:string,ms:number,error:string|null,attempts:number,headers:Headers|null}>}
 */
export async function fetchWithRetry(url, opts = {}) {
  const retries = opts.retries ?? 3
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const retryDelayMs = opts.retryDelayMs ?? 1500
  const fetchInit = opts.fetchInit || {}

  let last = null

  for (let attempt = 1; attempt <= retries; attempt++) {
    const t0 = Date.now()
    try {
      const res = await fetch(url, {
        ...fetchInit,
        signal: AbortSignal.timeout(timeoutMs),
      })
      const text = await res.text()
      return {
        status: res.status,
        text,
        ms: Date.now() - t0,
        error: null,
        attempts: attempt,
        headers: res.headers,
      }
    } catch (e) {
      const code = (e.cause && e.cause.code) || e.name
      last = {
        status: -1,
        text: '',
        ms: Date.now() - t0,
        error: code || e.message,
        attempts: attempt,
        headers: null,
      }
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, retryDelayMs))
      }
    }
  }

  return last
}

/** SHA-256 十六进制全串 */
export async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str))
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/**
 * 令牌指纹：SHA-256 前 12 位。
 *
 * 用于在不泄露明文的前提下核对「本地令牌」与「Worker 上的令牌」是否一致。
 */
export async function tokenFingerprint(token) {
  return (await sha256Hex(String(token))).slice(0, 12)
}

/**
 * 拼出便于日志展示的令牌摘要：长度 + 首尾 2 位 + 指纹。
 * 不含明文，可以安全写进 CI 日志。
 */
export async function describeToken(token) {
  const t = String(token || '')
  if (!t) return { length: 0, head: '', tail: '', sha256_12: '', empty: true }
  return {
    length: t.length,
    head: t.slice(0, 2),
    tail: t.slice(-2),
    sha256_12: await tokenFingerprint(t),
    empty: false,
  }
}

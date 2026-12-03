/**
 * 双通道探测 — 主通道 + 中转通道
 *
 * ===== 判定口径必须等于实际使用口径 =====
 *
 * 用户的实际请求路径是：
 *   TVBox  →  你的 Cloudflare Worker  →  源站
 *
 * 所以「源能不能用」的唯一正确判据是：**Worker 能不能取到数据**。
 * Actions 机房直连的结果只能作为诊断参考，不能作为剔除依据。
 *
 * 2026-12-04 实测反例：71 个源里 Actions 直连只能通 44 个，
 * 但经 Worker 能通 61 个。如果按直连结果剔除，会把 17 个
 * 用户实际能用的源删掉。
 *
 * 所以本模块的优先级是：
 *   配置了 relayUrl（Worker）→ **以 relay 结果为准**
 *   没配置 relayUrl          → 退回主通道结果，但「连不上」仍判 unknown
 *
 * 这样订阅里留下的每一个源，都是「用户真能用」的源。
 */

import { probeSource, isHealthy, isConfirmedDead, VERDICT } from './health.mjs'

/**
 * 把「返回了网页」的响应压成稳定描述，避免源站随机 ID 污染 git diff。
 * 与 health.mjs 里的 summarizeHtml 保持同一套规则。
 */
function summarize(text) {
  const t = String(text).replace(/<!--[\s\S]*?-->/g, ' ').replace(/\s+/g, ' ').trim()
  if (/domain (is )?for sale/i.test(t)) return '域名出售页'
  if (/<title>\s*<\/title>/i.test(t)) return '空标题页'
  if (/^<\?xml/i.test(String(text).trim())) return 'RSS/XML'
  if (/^\s*closed\s*$/i.test(t)) return 'closed'
  const plain = t.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  return (plain || t).slice(0, 40)
}

/**
 * 通过中转通道（Cloudflare Worker）探测。
 *
 * 约定接口：GET {relay}/?url={encodeURIComponent(api)}
 *
 * 与直连探测口径完全一致：先测列表，再测搜索。
 * 只测列表会把「能出列表但搜不到东西」的源判成健康——
 * 2026-12-04 实测这类源有 11 个（tyyszy/jisu/wujin/guangsuapi…），
 * 在 TVBox 里是废的。
 */
async function probeViaRelay(api, opts) {
  const base = (opts.relayUrl || '').replace(/\/+$/, '')
  if (!base) return null

  const token = opts.relayToken || ''
  const tokenPath = token ? `/${token}` : ''
  const timeoutMs = opts.relayTimeoutMs ?? 25000

  const buildUrl = (target) => `${base}${tokenPath}/?url=${encodeURIComponent(target)}`

  // ---- 第一关：列表 ----
  const listRes = await fetchThrough(buildUrl(api), timeoutMs)
  if (!isHealthy(listRes.verdict)) return listRes

  // ---- 第二关：搜索 ----
  const keyword = opts.searchKeyword ?? '你好'
  const sep = api.includes('?') ? '&' : '?'
  const searchTarget = `${api}${sep}ac=videolist&wd=${encodeURIComponent(keyword)}`
  const searchRes = await fetchThrough(buildUrl(searchTarget), timeoutMs)

  if (!isHealthy(searchRes.verdict)) {
    return {
      ...listRes,
      verdict: VERDICT.LIST_ONLY,
      items: listRes.items,
      searchItems: 0,
      note: `list ok(${listRes.items}) but search ${searchRes.verdict}`,
    }
  }

  return {
    ...listRes,
    verdict: VERDICT.OK,
    searchItems: searchRes.items,
    note: '',
  }
}

/** 走中转取一次，返回统一的 verdict 结构 */
async function fetchThrough(url, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const res = await fetch(url, { signal: controller.signal })
    const text = await res.text()

    if (!res.ok) {
      return { verdict: VERDICT.HTTP_ERR, status: res.status, items: 0, note: `relay HTTP ${res.status}` }
    }

    const t = text.trim()
    if (!t) return { verdict: VERDICT.EMPTY, status: res.status, items: 0, note: '' }
    if (t[0] !== '{' && t[0] !== '[') {
      // 与直连探测保持一致的稳定摘要，避免随机 ID 污染 git diff
      return { verdict: VERDICT.NOT_JSON, status: res.status, items: 0, note: summarize(t) }
    }

    let data
    try {
      data = JSON.parse(t)
    } catch {
      return { verdict: VERDICT.BAD_JSON, status: res.status, items: 0, note: 'relay parse failed' }
    }

    const list = data && (data.list || (Array.isArray(data) ? data : null))
    if (!Array.isArray(list) || list.length === 0) {
      return { verdict: VERDICT.NO_LIST, status: res.status, items: 0, note: '' }
    }
    return { verdict: VERDICT.OK, status: res.status, items: list.length, note: '' }
  } catch (e) {
    const msg = String(e && e.message)
    return {
      verdict: /abort/i.test(msg) ? VERDICT.TIMEOUT : VERDICT.NETWORK,
      status: 0,
      items: 0,
      note: msg.slice(0, 80),
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 带重试的中转探测。中转服务本身可能抖动，也要重试。
 */
async function probeViaRelayWithRetry(api, opts) {
  const retries = opts.relayRetries ?? 2
  const delayMs = opts.relayRetryDelayMs ?? 1500

  let last = null
  for (let i = 0; i <= retries; i++) {
    last = await probeViaRelay(api, opts)
    if (last === null) return null
    if (isHealthy(last.verdict)) return last

    const retriable =
      last.verdict === VERDICT.TIMEOUT ||
      last.verdict === VERDICT.NETWORK ||
      last.verdict === VERDICT.EMPTY
    if (!retriable) return last
    if (i < retries) await new Promise((r) => setTimeout(r, delayMs))
  }
  return last
}

/**
 * 探测一个源，得出「用户能否用」的最终结论。
 *
 * @typedef {object} FinalProbe
 * @property {string} key
 * @property {'ok'|'dead'|'unknown'} final
 * @property {string} basis  判定依据：'relay' | 'direct'
 * @property {object} primary 主通道（Actions 直连）原始结果
 * @property {object|null} relay 中转通道结果
 */

/**
 * @param {{key:string, api:string}} src
 * @param {object} opts
 * @param {string} [opts.relayUrl]   Cloudflare Worker 地址
 * @param {string} [opts.relayToken] 令牌（走路径）
 */
export async function probe(src, opts = {}) {
  const primary = await probeSource(src.api, opts)

  // 有中转通道：以中转结果为准，因为那才是用户的实际路径
  if (opts.relayUrl) {
    const relay = await probeViaRelayWithRetry(src.api, opts)
    if (relay === null) {
      // 理论上不会走到这里（relayUrl 已判空），兜底
      return { key: src.key, final: 'unknown', basis: 'direct', primary, relay: null }
    }

    if (isHealthy(relay.verdict)) {
      return { key: src.key, final: 'ok', basis: 'relay', primary, relay }
    }
    if (isConfirmedDead(relay.verdict)) {
      return { key: src.key, final: 'dead', basis: 'relay', primary, relay }
    }
    // 中转连不上：可能是中转挂了，也可能是源站挂了，无法区分
    return { key: src.key, final: 'unknown', basis: 'relay', primary, relay }
  }

  // 没有中转通道：退回主通道结果
  if (isHealthy(primary.verdict)) {
    return { key: src.key, final: 'ok', basis: 'direct', primary, relay: null }
  }
  if (isConfirmedDead(primary.verdict)) {
    return { key: src.key, final: 'dead', basis: 'direct', primary, relay: null }
  }
  return { key: src.key, final: 'unknown', basis: 'direct', primary, relay: null }
}

/**
 * 批量探测。
 */
export async function probeAll(sources, opts = {}) {
  const concurrency = opts.concurrency ?? 8
  const results = new Array(sources.length)
  let cursor = 0

  const workers = Array.from(
    { length: Math.min(concurrency, sources.length) },
    async () => {
      while (cursor < sources.length) {
        const i = cursor++
        try {
          results[i] = await probe(sources[i], opts)
        } catch (e) {
          results[i] = {
            key: sources[i].key,
            final: 'unknown',
            basis: 'error',
            primary: { verdict: VERDICT.NETWORK, note: String(e.message), items: 0 },
            relay: null,
          }
        }
        if (opts.onProgress) opts.onProgress(i + 1, sources.length, results[i])
      }
    }
  )

  await Promise.all(workers)
  return results
}

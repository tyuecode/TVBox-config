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

import {
  probeSource,
  isHealthy,
  isConfirmedDead,
  isSearchBroken,
  isUnreachable,
  VERDICT,
} from './health.mjs'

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
 * 三关判定：
 *   1. 列表    —— 能否返回合法 JSON 且有内容
 *   2. 搜索    —— 带关键词能否搜到东西
 *   3. 污染    —— 用一个**不可能存在的词**去搜，是否仍然返回内容
 *
 * 第 3 关是识别「忽略 wd 参数的源」的钥匙。
 * 2026-12-04 实测：47 个正常源对不存在的词返回 0 条，
 * 而 4 个污染源（zuid/zuidazy_co/maotaizy/rycj）照样返回 1~20 条。
 * 这个判据几乎零误判——用不存在的东西搜不出来，本来就该是空。
 */
async function probeViaRelay(api, opts) {
  const base = (opts.relayUrl || '').replace(/\/+$/, '')
  if (!base) return null

  const token = opts.relayToken || ''
  const tokenPath = token ? `/${token}` : ''
  const timeoutMs = opts.relayTimeoutMs ?? 25000

  const buildUrl = (target) => `${base}${tokenPath}/?url=${encodeURIComponent(target)}`
  const sep = api.includes('?') ? '&' : '?'
  const searchUrl = (kw) => `${api}${sep}ac=videolist&wd=${encodeURIComponent(kw)}`

  // ---- 第一关：列表 ----
  const listRes = await fetchThrough(buildUrl(api), timeoutMs)
  if (!isHealthy(listRes.verdict)) return listRes

  // ---- 第二关：搜索 ----
  const keyword = opts.searchKeyword ?? '你好'
  const searchRes = await fetchThrough(buildUrl(searchUrl(keyword)), timeoutMs)

  /**
   * 搜索关必须区分「搜索坏了」和「这次没连上」。
   *
   * 2026-12-09 实测：电影天堂（dyttzy，seed 源，列表稳定 20 条）
   * 因为搜索请求一次超时，被判成 listonly → 立即移出订阅。
   * 而它其实好好的，下次就恢复了 —— 用户白丢一个源。
   *
   * 这与项目核心原则「连不上 ≠ 源已死」是同一条道理，
   * 只是之前只在列表关贯彻了，搜索关漏了。
   *
   * 所以：超时 / 网络错误 / 限流 → unknown（状态不变，下次再看）
   *       返回非 JSON / 空 / HTTP 4xx → listonly（搜索确实坏了）
   */
  if (!isHealthy(searchRes.verdict)) {
    if (isUnreachable(searchRes.verdict)) {
      return {
        ...listRes,
        verdict: VERDICT.UNREACHABLE_SEARCH,
        items: listRes.items,
        searchItems: 0,
        note: `list ok(${listRes.items}) but search ${searchRes.verdict}（不计入剔除）`,
      }
    }
    return {
      ...listRes,
      verdict: VERDICT.LIST_ONLY,
      items: listRes.items,
      searchItems: 0,
      note: `list ok(${listRes.items}) but search ${searchRes.verdict}`,
    }
  }
  // ---- 第三关：自搜 ----
  // 从源的列表里取一条真实标题，拿它去搜这个源自己。
  // 正常的源应该能找到自己库里的东西。
  //
  // 这比用固定关键词可靠：不依赖我的词库里有什么，
  // 也不会因为「源站没有这部剧」而误判。
  // 2026-12-04 实测：10 个源连自己的标题都搜不到（tyyszy/jisu/maomaizy…）。
  if (opts.selfSearch !== false) {
    const sample = await pickSampleTitle(base, tokenPath, api, timeoutMs)
    if (sample) {
      const selfRes = await fetchThrough(
        buildUrl(searchUrl(sample)),
        timeoutMs
      )
      // 自搜连不上 → 同「搜索关」的道理，判 unknown，不当作搜索不可用
      if (isUnreachable(selfRes.verdict)) {
        return {
          ...listRes,
          verdict: VERDICT.UNREACHABLE_SEARCH,
          items: listRes.items,
          searchItems: searchRes.items,
          note: `自搜请求 ${selfRes.verdict}（不计入剔除）`,
        }
      }
      // 连自己库里的东西都搜不到 → 搜索功能实际不可用
      if (!isHealthy(selfRes.verdict) || selfRes.items === 0) {
        return {
          ...listRes,
          verdict: VERDICT.UNSERCHABLE,
          items: listRes.items,
          searchItems: searchRes.items,
          note: `自搜失败：搜自己的「${sample.slice(0, 16)}」返回 0 条`,
        }
      }
    }
  }

  // ---- 第四关：污染检测 ----
  // 用一个不可能存在的词搜索。正常源返回 0，忽略 wd 的源会返回内容。
  if (opts.detectPollution !== false) {
    const nonsense = opts.nonsenseKeyword ?? 'zzqx9k2m7v'
    const nonsenseRes = await fetchThrough(buildUrl(searchUrl(nonsense)), timeoutMs)

    // nonsenseRes 返回了内容 → 说明这个源根本不看 wd 参数
    if (isHealthy(nonsenseRes.verdict) && nonsenseRes.items > 0) {
      return {
        ...listRes,
        verdict: VERDICT.POLLUTING,
        items: listRes.items,
        searchItems: searchRes.items,
        nonsenseItems: nonsenseRes.items,
        note: `忽略搜索词：搜不存在的词仍返回 ${nonsenseRes.items} 条`,
      }
    }
  }

  return {
    ...listRes,
    verdict: VERDICT.OK,
    searchItems: searchRes.items,
    note: '',
  }
}

/**
 * 从源自己的列表里挑一条可用于自搜的标题。
 *
 * 挑最新的一条（CMS 接口默认按更新时间倒序），
 * 太短的标题（1 个字）容易子串误匹配，要求 ≥2 个字。
 */
async function pickSampleTitle(base, tokenPath, api, timeoutMs) {
  const url = `${base}${tokenPath}/?url=${encodeURIComponent(api)}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: controller.signal })
    const text = await res.text()
    if (!text.trim().startsWith('{')) return null
    const data = JSON.parse(text)
    const list = data?.list || []
    for (const item of list.slice(0, 5)) {
      const t = String(item.vod_name || '').trim()
      if (t.length >= 2 && t.length <= 30) return t
    }
    return null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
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
      /**
       * 429 是限流，不是死亡 —— 与 health.mjs 的判定保持一致。
       *
       * 这里会更频繁地命中：中转探测每个源要打 4~5 次请求
       * （列表 + 搜索 + 自搜 + 污染 + 取样例标题），
       * 且全部从同一个 Cloudflare 出口发出，更容易被源站限流。
       * 2026-12-09 实测 apilyzy / adminqt 稳定 429。
       */
      if (res.status === 429) {
        return {
          verdict: VERDICT.RATE_LIMITED,
          status: 429,
          items: 0,
          note: 'relay HTTP 429 限流（不计入剔除）',
        }
      }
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
      last.verdict === VERDICT.RATE_LIMITED ||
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

    // 服务质量问题：源活着、列表正常，但搜索不可用。
    // 必须单独成一类，不能归到 dead（会误删）或 ok（会污染搜索）。
    //   POLLUTING   忽略搜索词
    //   UNSERCHABLE 搜不到东西
    if (isSearchBroken(relay.verdict)) {
      return { key: src.key, final: 'polluting', basis: 'relay', primary, relay }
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
  if (isSearchBroken(primary.verdict)) {
    return { key: src.key, final: 'polluting', basis: 'direct', primary, relay: null }
  }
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




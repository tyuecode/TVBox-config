/**
 * 体检判定 — 单个源的可用性检测
 *
 * 核心原则：不信任 HTTP 状态码和 Content-Type，只认响应体。
 *
 * 实测反例（2026-12-04）：
 *   wolongzyw.com  → HTTP 200，内容是「域名出售」停放页 → 只看状态码会误判为可用
 *   p2100.net      → HTTP 200，内容只有 6 字节 "closed"     → 同上
 *   iqiyizyapi.com → HTTP 200，标 text/html 但内容是真 JSON → 看头会误判为不可用
 *
 * 判据：
 *   HTTP 200 && body 以 { 或 [ 开头 && JSON.parse 成功 && .list 是非空数组
 *
 * ===== 为什么必须重试 =====
 * 2026-12-04 实测同一批源在 Cloudflare 边缘连续 3 次探测：
 *   滴滴资源  #1=200  #2=200  #3=200   ← 首次探测曾失败，是抖动
 *   虎牙资源  #1=200  #2=200  #3=200   ← 同上
 *   大地资源  #1=200  #2=200  #3=200   ← 同上
 *   奥斯卡    #1=520  #2=520  #3=520   ← 真挂
 * 单次探测不可信。不重试的话，抖动源会被计一次失败，
 * 连续 7 天就能把一个好源错误剔除掉。所以失败后要重试，
 * 全部尝试都失败才计入 failStreak。
 */

/** 体检结果枚举 */
export const VERDICT = {
  OK: 'ok',            // 列表和搜索都正常，且不会忽略搜索词
  POLLUTING: 'polluting', // 忽略 wd 参数，搜什么返回什么 → 污染搜索结果
  UNSERCHABLE: 'unsearchable', // 有列表，但搜不到东西（含搜不到自己的内容）
  LIST_ONLY: 'listonly', // 列表能出但搜索接口不通
  UNREACHABLE_SEARCH: 'unreachable_search', // 列表正常，但搜索这一次连不上（超时/限流/网络）→ 不计入剔除
  EMPTY: 'empty',
  NOT_JSON: 'notjson',   // 返回了网页（域名停放页、404 页等）→ 确认已死
  NO_LIST: 'nolist',     // JSON 合法但没数据
  BAD_JSON: 'badjson',
  HTTP_ERR: 'http',      // 源站明确返回错误码 → 确认已死
  RATE_LIMITED: 'ratelimited', // 429 限流 → 是我们问得太频繁，不能断定源死
  TIMEOUT: 'timeout',    // 连不上 → 可能是出口问题，不能断定源死
  NETWORK: 'network',    // 同上
}

/**
 * 只有 OK 才算健康。
 *
 * UNSERCHABLE 不算健康：源有列表，但搜不到东西——包括搜不到自己库里的内容。
 * 2026-12-04 实测 10 个源（tyyszy/jisu/maotaizy/yinghua/wujin…）属于这类。
 * 在 TVBox 里用户的动作就是搜索，这类源搜什么都出不来，等于废源。
 *
 * POLLUTING 不算健康：这类源忽略 wd 参数，搜什么都返回自己的内容。
 * 实测 zuid/zuidazy_co 对不存在的词也返回 20 条，
 * 用户搜索时它们的结果混进去，把正确结果挤到后面。
 */
export function isHealthy(verdict) {
  return verdict === VERDICT.OK
}

/**
 * 这类失败是否「搜索不可用」，归入 polluting 状态立即从订阅移除。
 *
 * POLLUTING   忽略 wd，搜什么都返回自己的内容 → 污染排序
 * UNSERCHABLE 有列表但搜不到东西，含搜不到自己库里的内容
 * LIST_ONLY   搜索接口直接不通（403/超时/返回 HTML）
 *
 * 三者共同点：源活着、列表能出，但用户搜索时什么都得不到。
 * 用户决定：全部立即移出订阅，但不删源（源站修好可自动恢复）。
 *
 * 注意与 isConfirmedDead 的区别：
 *   isConfirmedDead 驱动 7 天剔除（不可恢复的死亡）
 *   isSearchBroken  驱动立即移除（可恢复的服务质量问题）
 */
export function isSearchBroken(verdict) {
  return (
    verdict === VERDICT.POLLUTING ||
    verdict === VERDICT.UNSERCHABLE ||
    verdict === VERDICT.LIST_ONLY
  )
}

/**
 * 把「返回了网页」的响应压成一句稳定的描述。
 *
 * 为什么要处理：这些源站返回的停放页/错误页里常嵌随机 ID
 * （`<!-- 512520087604 -->`、`<title>` 里的随机串），
 * 原样截 60 字存进 state，会让自己每天的 git diff 都是噪音，
 * 真正有意义的状态变化被淹没。
 */
function summarizeHtml(text) {
  const t = text.replace(/<!--[\s\S]*?-->/g, ' ').replace(/\s+/g, ' ').trim()

  if (/this domain is for sale/i.test(t)) return '域名出售页'
  if (/domain for sale/i.test(t)) return '域名出售页'
  if (/<title>\s*<\/title>/i.test(t)) return '空标题页'
  if (/403|forbidden/i.test(t) && t.length < 400) return '403 页面'
  if (/404|not found/i.test(t) && t.length < 400) return '404 页面'
  if (/^<\?xml/i.test(text.trim())) return 'RSS/XML'
  if (/^\s*closed\s*$/i.test(t)) return 'closed'

  // 兜底：取第一个有意义的文本片段
  const plain = t.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  return (plain || t).slice(0, 40)
}

/**
 * 这个失败是否「确认源已死」，还是只是「当前出口连不上」。
 *
 * 这个区分至关重要：
 *   体检跑在什么网络上，决定了哪些源「看起来」能用。
 *   如果把「连不上」也算作源死了，那么只要体检所在网络对某批源
 *   不友好，7 天后这批正常的源就会被集体错误剔除。
 *
 * 2026-12-04 实测：23 个源在本机（大陆）完全不通，但经 Cloudflare 出口
 * 全部返回合法 JSON。如果按「连不上=死」处理，这 23 个源会在第 7 天
 * 被一起删掉。
 *
 * 所以只有源站自己明确表达了「我不好使」才算死：
 *   返回 4xx/5xx、返回网页、返回 JSON 但没数据、能列表但搜不到
 * 而「超时 / 网络错误」只能说明这条链路不通，需要换出口复核。
 */
export function isConfirmedDead(verdict) {
  return (
    verdict === VERDICT.HTTP_ERR ||
    verdict === VERDICT.NOT_JSON ||
    verdict === VERDICT.NO_LIST ||
    verdict === VERDICT.BAD_JSON ||
    verdict === VERDICT.EMPTY ||
    verdict === VERDICT.LIST_ONLY
  )
}

/**
 * 是否属于「换个姿势可能就好了」的失败 —— 不计入剔除天数。
 *
 * TIMEOUT / NETWORK：出口链路问题。
 *
 * RATE_LIMITED（429）：**我们自己造成的**。
 * 2026-12-09 实测 api.apilyzy.com / video.adminqt.cn 经中转稳定返回 429，
 * 重启、换 UA、隔 1.5 秒重试都还是 429 —— 是源站嫌我们请求太频繁。
 * 体检一天探 82 个源、并发 8，每个源还要打列表+搜索+自搜+污染探测，
 * 被限流是正常现象，不代表源站挂了。
 *
 * 不区分的话，一个被限流的好源会在第 7 天被剔除，
 * 而它其实完全能用 —— 属于自伤。
 */
export function isUnreachable(verdict) {
  return (
    verdict === VERDICT.TIMEOUT ||
    verdict === VERDICT.NETWORK ||
    verdict === VERDICT.RATE_LIMITED ||
    verdict === VERDICT.UNREACHABLE_SEARCH
  )
}

/** 429 限流 */
export function isRateLimited(verdict) {
  return verdict === VERDICT.RATE_LIMITED
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

/**
 * 单次探测（不含重试）。
 */
async function probeOnce(api, timeoutMs) {
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  const base = {
    verdict: VERDICT.HTTP_ERR,
    status: 0,
    items: 0,
    bytes: 0,
    ms: 0,
    note: '',
  }

  try {
    const res = await fetch(api, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': UA,
        Accept: 'application/json, text/plain, */*',
      },
    })

    const text = await res.text()
    base.status = res.status
    base.bytes = text.length
    base.ms = Date.now() - started

    if (!res.ok) {
      /**
       * 429 是限流，不是死亡。
       *
       * 判据基于实测：同一批源里 429 的（apilyzy / adminqt）
       * 隔几秒重试仍是 429，但源头本身在其它时候能正常返回数据；
       * 而 403/404/5xx 的源重试多少次都不会变。
       *
       * 所以 429 单独成一类，走「不可达」通道，不计入剔除天数。
       */
      if (res.status === 429) {
        base.verdict = VERDICT.RATE_LIMITED
        base.note = 'HTTP 429 限流（不计入剔除）'
        return base
      }
      base.verdict = VERDICT.HTTP_ERR
      base.note = `HTTP ${res.status}`
      return base
    }

    const trimmed = text.trim()
    if (trimmed.length === 0) {
      base.verdict = VERDICT.EMPTY
      return base
    }

    const head = trimmed[0]
    if (head !== '{' && head !== '[') {
      base.verdict = VERDICT.NOT_JSON
      // note 只留一份稳定的摘要：源站返回的 HTML 里常带随机注释 ID
      // （如 <!-- 512520087604 -->），直接存会让每天的 git diff 都是噪音
      base.note = summarizeHtml(trimmed)
      return base
    }

    let data
    try {
      data = JSON.parse(trimmed)
    } catch (e) {
      base.verdict = VERDICT.BAD_JSON
      base.note = String(e && e.message).slice(0, 80)
      return base
    }

    const list = data && (data.list || (Array.isArray(data) ? data : null))
    if (!Array.isArray(list) || list.length === 0) {
      base.verdict = VERDICT.NO_LIST
      base.items = Array.isArray(list) ? list.length : 0
      return base
    }

    base.items = list.length
    base.verdict = VERDICT.OK
    return base
  } catch (err) {
    base.ms = Date.now() - started
    const msg = String((err && err.message) || err)
    if (/abort/i.test(msg)) {
      base.verdict = VERDICT.TIMEOUT
    } else {
      base.verdict = VERDICT.NETWORK
    }
    base.note = msg.slice(0, 100)
    return base
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 探测单个源的「列表 + 搜索」双能力。
 *
 * ===== 为什么必须测搜索 =====
 * 2026-12-04 实测：71 个源里 11 个（tyyszy/jisu/wujin/guangsuapi/yinghua…）
 * 裸请求返回 20 条、total 十几万，看起来完全健康；
 * 但用 ?ac=videolist&wd=xxx 搜索一律返回 0 条，
 * 连它自己库里真实存在的片名都搜不到。
 *
 * TVBox 的核心动作就是搜索。只测列表会把这 11 个废源判成健康，
 * 用户搜任何东西都没有结果。
 *
 * 代价：搜索请求的响应体更大（实测 iqiyizyapi 带 wd 是 148KB vs 裸请求 5.6KB），
 * 所以只在列表通过之后才测搜索，避免对死源浪费带宽。
 */
export async function probeSource(api, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 15000
  const retries = opts.retries ?? 2
  const retryDelayMs = opts.retryDelayMs ?? 1500
  const searchKeyword = opts.searchKeyword ?? '你好'

  // 第一关：列表
  let last = null
  const attempts = []

  for (let i = 0; i <= retries; i++) {
    last = await probeOnce(api, timeoutMs)
    attempts.push({ verdict: last.verdict, status: last.status, ms: last.ms })

    if (isHealthy(last.verdict)) break
    const retriable =
      last.verdict === VERDICT.TIMEOUT ||
      last.verdict === VERDICT.NETWORK ||
      last.verdict === VERDICT.RATE_LIMITED ||
      last.verdict === VERDICT.EMPTY ||
      last.verdict === VERDICT.HTTP_ERR
    if (!retriable) break
    if (i < retries) await new Promise((r) => setTimeout(r, retryDelayMs))
  }

  if (last.verdict !== VERDICT.OK) {
    return { ...last, attempts: attempts.length, tried: attempts }
  }

  // 第二关：搜索
  const search = await probeSearch(api, searchKeyword, timeoutMs)

  /**
   * 搜索这一次超时 / 被限流 ≠ 搜索功能坏了。
   *
   * 与 probe.mjs 的中转侧保持同一口径：
   * 连不上判「不可达」（状态不变），
   * 只有明确的 4xx / 非 JSON / 空结果才算搜索不可用。
   */
  if (!search.ok && search.unreachable) {
    return {
      ...last,
      verdict: VERDICT.UNREACHABLE_SEARCH,
      searchItems: 0,
      searchNote: search.note,
      attempts: attempts.length,
      tried: attempts,
    }
  }

  return {
    ...last,
    verdict: search.ok ? VERDICT.OK : VERDICT.LIST_ONLY,
    searchItems: search.items,
    searchNote: search.note,
    attempts: attempts.length,
    tried: attempts,
  }
}

/**
 * 测搜索能力。
 *
 * 用「你好」这种超高频词：如果连它都搜不出东西，
 * 说明这个源不支持搜索，而不是库里没有对应内容。
 */
async function probeSearch(api, keyword, timeoutMs) {
  const sep = api.includes('?') ? '&' : '?'
  const url = `${api}${sep}ac=videolist&wd=${encodeURIComponent(keyword)}`

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': UA,
        Accept: 'application/json, text/plain, */*',
      },
    })

    if (!res.ok) {
      // 429 限流：是我们探得频繁，不是搜索接口被封
      if (res.status === 429) {
        return { ok: false, items: 0, unreachable: true, note: 'search HTTP 429 限流' }
      }
      return { ok: false, items: 0, note: `search HTTP ${res.status}` }
    }

    const text = await res.text()
    const t = text.trim()
    if (!t || (t[0] !== '{' && t[0] !== '[')) {
      return { ok: false, items: 0, note: 'search not json' }
    }

    let data
    try {
      data = JSON.parse(t)
    } catch {
      return { ok: false, items: 0, note: 'search bad json' }
    }

    const list = data && (data.list || (Array.isArray(data) ? data : null))
    const items = Array.isArray(list) ? list.length : 0
    return { ok: items > 0, items, note: items > 0 ? '' : 'search empty' }
  } catch (e) {
    const msg = String(e && e.message)
    // 超时 / 网络错误 → 这次没连上，不能据此说搜索坏了
    return {
      ok: false,
      items: 0,
      unreachable: true,
      note: /abort/i.test(msg) ? 'search timeout' : msg.slice(0, 60),
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 并发探测一批源。
 *
 * Actions 环境没有子请求限制，可以放心并发，
 * 但仍要控制并发数避免被源站限流。
 */
export async function probeBatch(sources, opts = {}) {
  const concurrency = opts.concurrency ?? 10
  const results = new Array(sources.length)
  let cursor = 0
  let done = 0

  const onProgress = opts.onProgress

  const workers = Array.from(
    { length: Math.min(concurrency, sources.length) },
    async () => {
      while (cursor < sources.length) {
        const i = cursor++
        const src = sources[i]
        const r = await probeSource(src.api, opts)
        results[i] = { key: src.key, api: src.api, ...r }
        done++
        if (onProgress) onProgress(done, sources.length, results[i])
      }
    }
  )

  await Promise.all(workers)
  return results
}

#!/usr/bin/env node
/**
 * 源发现 — 从公开 TVBox 配置仓库里抓取新的 api.php 端点，填充备源池
 *
 * 默认关闭。启用方式：
 *   node scripts/discover.mjs            # 跑一次，把发现结果写进 pool
 *   DRY_RUN=1 node scripts/discover.mjs  # 只看不写
 *
 * 为什么它不重要但必须有：
 *   补位功能需要池子里有货。池子空了，剔除一个源就是净损失。
 *   但源发现的质量不可控——抓来的源大部分是死的，必须体检后才能进池。
 *
 * 流程：
 *   1. 抓若干公开配置（config/discovery-feeds.json 里配）
 *   2. 提取所有 api.php 端点，归一化 host
 *   3. 过滤掉已在登记表里的
 *   4. 体检新候选
 *   5. 通过的写进 pool（status pending，等主流程 promote）
 *
 * 2026-12-04 实测数据：
 *   17 个配置源可用，去重 93 个 host，其中 47 个存活。
 *   最值得轮询的 5 个：2hacc(34)、qist/99188(23)、jifeng250(19)、
 *   niubihu1(18)、yw88075(17)，合计约 522 KB。
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { probeAll } from './lib/probe.mjs'
import { loadRelayConfig } from './lib/config.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const STATE_DIR = path.join(ROOT, 'state')
const CONFIG_DIR = path.join(ROOT, 'config')

const DRY_RUN = process.env.DRY_RUN === '1'

/**
 * 单次最多入池几个。
 *
 * 2026-12-09 从 20 提到 30：feed 从 17 个扩到 22 个，
 * 候选量上来了，但实测通过率仍极低（50 个里 0 个），
 * 所以不再靠「少测」省时间，而是靠「多测」提高命中数。
 */
const MAX_NEW = Number(process.env.MAX_NEW || '30')

/** 中转配置：发现阶段也要走与用户相同的路径，否则测出来的源用户用不了 */
let RELAY = { relayBase: '', relayToken: '' }

async function readJSON(p, fb = null) {
  try {
    return JSON.parse(await fs.readFile(p, 'utf8'))
  } catch (e) {
    if (e.code === 'ENOENT') return fb
    throw e
  }
}

async function writeJSON(p, data) {
  await fs.mkdir(path.dirname(p), { recursive: true })
  await fs.writeFile(p, JSON.stringify(data, null, 2) + '\n', 'utf8')
}

/**
 * 从配置文本里抽取可用的 CMS 采集接口。
 *
 * ===== 2026-12-09 重做：从「正则扫 URL」改成「优先按 JSON 结构」=====
 *
 * 旧实现只在文本里正则扫 `.php` 形态的地址。实测这漏掉了大量可用源：
 *
 *   for 19 个能解析的 feed 统计（2026-12-09）：
 *     type:1（CMS 采集，能中转）  259 个
 *     type:3（JS spider，走 JAR） 3335 个  ← 占 92%
 *
 *   而 type:1 里有一批根本不是 .php 结尾：
 *     taopianapi.com/cjapi/mc/vod/json.html     淘片 CMS   → 实测可用 30 条
 *     xkykmovie.com/api/maccms                  小鸭看看   → 实测可用 20 条
 *   旧的正则 `/...\.php.../` 直接把它们过滤掉了。
 *
 * 所以顺序改成：
 *   1. 先 JSON.parse，取 sites 里 type===1 且 api 是 http(s) 的条目
 *      —— 这是最准的：配置作者已经标好了这是 CMS 采集站
 *   2. JSON 解析失败（部分配置带 // 注释或未转义字符）才退回正则扫
 *
 * 注意 type:3 一律不收：它的 api 是 `csp_Douban` 这种**代码标识符**不是 URL，
 * 且需要 JAR spider 才能跑；本项目订阅不挂 spider（原 JAR 域名已失效），
 * 收进来用户也用不了。
 */
const KNOWN_PATTERNS = [
  /\/api\.php\/provide\/vod\/?$/i, // 标准形态
  /\/inc\/apijson\.php\/?$/i, // 变体（1080zyk / yzzy 这类）
  /\/api\.php\/provide\/vod\//i,
]

/** 常见 CMS 采集路径形态（放宽后，用于 JSON 解析失败时的兜底正则） */
const LOOSE_PATTERNS = [
  ...KNOWN_PATTERNS,
  /\/api\.php\//i,
  /\/apijson[\w]*\.php/i,
  /\/cjapi\//i, // 淘片系：/cjapi/mc/vod/json.html
  /\/api\/maccms/i, // 小鸭看看系：/api/maccms
  /\/api\.php\/provide\/vod\/from\//i, // 带 /from/ 的变体
]

/** 从 JSON 结构里取 type:1 站点的 api */
function extractFromJson(text) {
  let data
  try {
    data = JSON.parse(text)
  } catch {
    return null // 交给正则兜底
  }

  const sites = Array.isArray(data) ? data : data && Array.isArray(data.sites) ? data.sites : null
  if (!sites) return null

  const out = []
  for (const s of sites) {
    // type 1 = CMS 采集站，走 HTTP 取数，能被 Worker 中转
    if (!s || Number(s.type) !== 1) continue
    const api = String(s.api || '').trim()
    // 必须是绝对 http(s) 地址；相对路径 / 代码标识符一律跳过
    if (!/^https?:\/\//i.test(api)) continue
    out.push(api)
  }
  return out
}

function extractApiEndpoints(text) {
  const found = new Set()

  /**
   * 第一步：按 JSON 结构提取（最准）。
   *
   * 能解析出 sites 就用它，不再跑正则——
   * 正则会从 sites 之外的注释/说明文本里抓到一堆噪音。
   */
  const fromJson = extractFromJson(text)
  if (fromJson && fromJson.length > 0) {
    for (const api of fromJson) {
      try {
        const u = new URL(api)
        // 去掉 query（?ac=list 这类是请求参数，不是接口身份）
        // 但保留路径本身 —— 淘片系的 .html、小鸭的 /api/maccms 都在路径里
        const normalized = u.pathname.replace(/\/+$/, '') || '/'
        found.add(`${u.origin}${normalized}`)
      } catch {
        /* 非法 URL 跳过 */
      }
    }
    return [...found]
  }

  /**
   * 第二步：正则兜底（配置不是合法 JSON 时）。
   *
   * 放宽了形态：原来只认 `.php`，现在额外认 /cjapi/、/api/maccms。
   * 仍然要求是完整 URL，避免抓到相对路径。
   */
  const urlRe = /(?:https?:)?\/\/[a-zA-Z0-9.\-]+(?::\d+)?\/[^"'\s,\\<>]*/g

  for (const m of text.matchAll(urlRe)) {
    let raw = m[0]
    if (raw.startsWith('//')) raw = 'https:' + raw
    // 去掉尾随的标点
    raw = raw.replace(/[),.;]+$/, '')

    try {
      const u = new URL(raw)
      if (!/^https?:$/.test(u.protocol)) continue
      const normalized = u.pathname.replace(/\/+$/, '') || '/'

      if (!LOOSE_PATTERNS.some((re) => re.test(normalized) || re.test(u.pathname))) continue

      found.add(`${u.origin}${normalized}`)
    } catch {
      /* 非法 URL 跳过 */
    }
  }

  return [...found]
}

/** 归一化成一个稳定的 key */
function makeKey(api) {
  try {
    const u = new URL(api)
    return u.host.toLowerCase().replace(/[^a-z0-9]/g, '_')
  } catch {
    return api.replace(/[^a-z0-9]/gi, '_').slice(0, 40)
  }
}

async function main() {
  console.log('\n=== 源发现 ===')
  console.log(`模式: ${DRY_RUN ? 'dry-run' : '写入'}  单次最多新增: ${MAX_NEW}`)

  RELAY = await loadRelayConfig()
  if (RELAY.relayBase) {
    console.log(`中转: ${RELAY.relayBase}   判定经中转（与用户实际路径一致）`)
  } else {
    console.log('⚠ 未配置中转，将用主通道直连判定（结果可能与用户实际体验不符）')
  }
  console.log('')

  const feeds = (await readJSON(path.join(CONFIG_DIR, 'discovery-feeds.json'), [])) || []
  if (feeds.length === 0) {
    console.log('config/discovery-feeds.json 为空，跳过')
    return
  }

  const registry = await readJSON(path.join(STATE_DIR, 'registry.json'))
  if (!registry) {
    console.error('state/registry.json 不存在，先跑 scripts/seed.mjs')
    process.exit(1)
  }

  const pool = (await readJSON(path.join(STATE_DIR, 'pool.json'), [])) || []

  /** 归一化 host：去掉 www. 前缀、统一小写。用于跨写法去重 */
  const hostOf = (u) => {
    try {
      return new URL(u).host.toLowerCase().replace(/^www\./, '')
    } catch {
      return ''
    }
  }

  // 已存在的源：登记表 + 池子，都按 host 建索引
  const knownApis = new Set(registry.sources.map((s) => s.api))
  const knownHosts = new Set([
    ...registry.sources.map((s) => hostOf(s.api)),
    ...pool.map((p) => hostOf(p.api)),
  ])
  const knownKeys = new Set([
    ...registry.sources.map((s) => s.key),
    ...pool.map((p) => p.key),
  ])

  // ---- 1. 抓取 ----
  const candidates = new Map()

  /**
   * 抓 feed 也要容错。
   *
   * raw.githubusercontent.com 在国内是间歇可用（实测 5 次里 2 次通），
   * 单次 fetch 超时就直接放弃会漏掉一半 feed。这里失败重试一次，
   * 且配了中转时允许走中转兜底。
   */
  async function fetchFeed(url, timeoutMs = 25000) {
    const withTimeout = async (target) => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const res = await fetch(target, {
          signal: controller.signal,
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; TVBoxMesh/1.0)' },
        })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return await res.text()
      } finally {
        clearTimeout(timer)
      }
    }

    // 第一次：直连
    try {
      return await withTimeout(url)
    } catch (e1) {
      if (!RELAY.relayBase) throw e1
      // 第二次：经中转
      const proxied = `${RELAY.relayBase.replace(/\/+$/, '')}${
        RELAY.relayToken ? '/' + RELAY.relayToken : ''
      }/?url=${encodeURIComponent(url)}`
      return await withTimeout(proxied)
    }
  }

  for (const feed of feeds) {
    // 注意：不读 feed 的 tiers —— 它描述 feed 属于哪档，不是单源的档位（见下方档位归属说明）
    const { url, name, isAdult } = feed
    try {
      console.log(`抓取 ${name || url}`)
      const text = await fetchFeed(url)

      // 部分配置顶部有 // 注释，去掉再解析（但我们不需要整体解析，直接正则扫）
      const endpoints = extractApiEndpoints(text)
      console.log(`  ${endpoints.length} 个 api.php 端点`)

      for (const api of endpoints) {
        // 按 host 去重，而不只是比对完整 URL。
        // 实测：登记表里是 https://cj.lziapi.com/api.php/provide/vod/，
        // 别的 feed 里是 http://cj.lziapi.com/api.php/provide/vod
        // —— 末尾斜杠 / 协议 / www. 前缀的差异会被完整字符串比较漏掉，
        // 结果把已有的源当成新源重复塞进池子（实测 21 个里 14 个是重复的）。
        const h = hostOf(api)
        if (knownApis.has(api) || knownHosts.has(h)) continue

        const key = makeKey(api)
        if (knownKeys.has(key) || candidates.has(key)) continue

        /**
         * 档位归属。
         *
         * 三档是严格包含关系（lite ⊂ adult ⊂ full）。新源必须覆盖
         * 它能放的所有档位，否则某档空缺时补不了它。
         *
         * ===== 2026-12-09 修复：别再被 feed 的 tiers 带偏 =====
         *
         * 上一轮（973a1b4）改成了 `tiers || (isAdult ? [...])`，
         * 但 config/discovery-feeds.json 里每个 feed 都写着 "tiers": ["full"]，
         * 于是 `tiers` 恒为真值，默认值那半边永远不生效。
         *
         * 实测后果：新发现的 taopianapi_com / xkykmovie_com 进池时
         * tiers 只有 ["full"]，lite/adult 有缺口时补不上它们。
         *
         * feed 的 tiers 描述的是「这个 feed 属于哪一档」，不是「里面每个源的档位」。
         * 单个源的档位只能由两件事决定：它自己是不是成人源。
         * 所以这里不再读 feed 的 tiers。
         */
        const isAdultSite = !!isAdult
        const siteTiers = isAdultSite ? ['adult', 'full'] : ['lite', 'adult', 'full']

        candidates.set(key, {
          key,
          name: key,
          api,
          tiers: siteTiers,
          isAdult: isAdultSite,
          status: 'pending',
          healthOk: false,
          failStreak: 0,
          addedAt: new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10),
          source: `discovery:${name || url}`,
        })
      }
    } catch (e) {
      console.log(`  ✗ ${e.message}`)
    }
  }

  console.log(`\n新候选（不在登记表和池子里）: ${candidates.size}`)

  if (candidates.size === 0) {
    console.log('没有新候选')
    return
  }

  // ---- 2. 体检 ----
  /**
   * 候选的通过率极低，而且候选顺序与质量无关。
   *
   * 2026-12-09 实测：50 个候选全测一遍，通过 0 个。
   * 提高命中率只能靠「多测 + 换 feed」，不能靠「少测」。
   *
   * 所以先测最多 PROBE_LIMIT 个（默认 100），再取通过的里面前 MAX_NEW 个入池。
   */
  const PROBE_LIMIT = Number(process.env.PROBE_LIMIT || '100')
  const all = [...candidates.values()]
  const list = all.slice(0, Math.max(PROBE_LIMIT, MAX_NEW))
  console.log(`体检前 ${list.length} 个（目标入池 ${MAX_NEW} 个）...\n`)

  /**
   * 必须与 daily-check 同口径（走中转）。
   *
   * 用户实际路径是 TVBox → Worker → 源站，如果这里用直连测，
   * 在 Actions 里会测出 0 通过，备源池永远是空的。
   */
  const results = await probeAll(
    list.map((c) => ({ key: c.key, api: c.api })),
    {
      concurrency: 8,
      timeoutMs: 15000,
      retries: 1,
      retryDelayMs: 1200,
      relayUrl: RELAY.relayBase,
      relayToken: RELAY.relayToken,
      relayRetries: 1,
    }
  )

  const okResults = results.filter((r) => r.final === 'ok')
  const verdictOf = (key) => results.find((x) => x.key === key)
  console.log(
    `\n体检通过 ${okResults.length} / ${list.length}` +
      (RELAY.relayBase ? `（经中转 ${RELAY.relayBase}）` : '（未配中转，仅直连）')
  )

  const okKeys = new Set(okResults.map((r) => r.key))

  // 通过的按返回条数降序，优先收质量好的，且最多收 MAX_NEW 个
  const newPoolEntries = list
    .filter((c) => okKeys.has(c.key))
    .map((c) => {
      const r = verdictOf(c.key)
      const items = (r && r.relay && r.relay.items) || (r && r.primary && r.primary.items) || 0
      return { ...c, healthOk: true, lastOk: c.addedAt, items }
    })
    .sort((a, b) => b.items - a.items)
    .slice(0, MAX_NEW)

  for (const e of newPoolEntries) {
    console.log(`  + ${e.key.padEnd(24)} ${String(e.items).padStart(3)} 条  ${e.api}`)
  }

  if (DRY_RUN) {
    console.log('\n[dry-run] 不写文件')
    return
  }

  // ---- 3. 入池 ----
  const nextPool = [...pool, ...newPoolEntries]
  await writeJSON(path.join(STATE_DIR, 'pool.json'), nextPool)
  console.log(`\n已写入 pool.json，池子大小 ${pool.length} → ${nextPool.length}`)
}

main().catch((e) => {
  console.error('源发现失败:', e.message)
  process.exit(1)
})

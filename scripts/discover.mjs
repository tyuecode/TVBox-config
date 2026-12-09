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
const MAX_NEW = Number(process.env.MAX_NEW || '20')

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
 * 苹果 CMS V10 的标准采集接口有这几种形态：
 *   https://host/api.php/provide/vod
 *   https://host/xxx/api.php/provide/vod
 *   https://host/inc/apijson.php          （1080zyk / yzzy 这类变体）
 *
 * 只保留匹配这些形态的地址。宁可少抓，
 * 也不要往池子里塞一堆死链占满体检名额。
 */
const KNOWN_PATTERNS = [
  /\/api\.php\/provide\/vod\/?$/i, // 标准形态
  /\/inc\/apijson\.php\/?$/i, // 变体（1080zyk / yzzy 这类）
  /\/api\.php\/provide\/vod\//i,
]

function extractApiEndpoints(text) {
  const found = new Set()

  // 抓完整的 URL（到空白/引号/逗号为止），不在 api.php 处截断
  const urlRe = /(?:https?:)?\/\/[a-zA-Z0-9.\-]+(?::\d+)?\/[^"'\s,\\<>]*?\.php[^"'\s,\\<>]*/g

  for (const m of text.matchAll(urlRe)) {
    let raw = m[0]
    if (raw.startsWith('//')) raw = 'https:' + raw

    try {
      const u = new URL(raw)
      // 去掉 query 和 hash，只留路径
      let path = u.pathname

      // 去掉行尾多余的斜杠后判断
      const normalized = path.replace(/\/+$/, '') || '/'

      // 只保留符合 CMS 采集接口形态的
      const ok = KNOWN_PATTERNS.some((re) => re.test(normalized) || re.test(path))
      if (!ok) continue

      // 统一成「不带末尾斜杠」的形式，便于去重比较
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
    const { url, name, tiers, isAdult } = feed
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
         * 三档是严格包含关系（lite ⊂ adult ⊂ full）。新源默认应覆盖
         * 所有能放的档位，否则某档空缺时补不了它。
         *
         * 之前这里默认 ['full']，结果池子里 5 个合格候选全是 {full}，
         * 一次移出 7 个源只能补 1 个，三档源数一起掉。
         *
         * 成人源永远不进 lite。
         */
        const isAdultSite = !!isAdult
        const siteTiers = tiers || (isAdultSite ? ['adult', 'full'] : ['lite', 'adult', 'full'])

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
   * 候选的通过率很低（实测约 30%），而且候选顺序与质量无关。
   * 只测前 MAX_NEW 个经常全军覆没——实测 MAX_NEW=30 时通过 0 个，
   * 但把 73 个全测一遍能过 22 个。
   *
   * 所以先测最多 PROBE_LIMIT 个（默认 60），再取通过的里面前 MAX_NEW 个入池。
   */
  const PROBE_LIMIT = Number(process.env.PROBE_LIMIT || '60')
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

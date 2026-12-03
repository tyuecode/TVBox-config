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
import { probeBatch, isHealthy } from './lib/health.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const STATE_DIR = path.join(ROOT, 'state')
const CONFIG_DIR = path.join(ROOT, 'config')

const DRY_RUN = process.env.DRY_RUN === '1'
const MAX_NEW = Number(process.env.MAX_NEW || '20')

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

/** 从配置文本里抓所有 api.php 端点 */
function extractApiEndpoints(text) {
  const found = new Set()

  // 完整 URL 形式的 api.php 端点
  const urlRe = /(?:https?:)?\/\/[a-zA-Z0-9.\-]+(?::\d+)?\/[^"'\s,\\<>]*api\.php[^"'\s,\\<>]*/g
  for (const m of text.matchAll(urlRe)) {
    let u = m[0]
    if (u.startsWith('//')) u = 'https:' + u
    // 去掉查询参数，保留到 api.php
    try {
      const parsed = new URL(u)
      const idx = parsed.pathname.indexOf('api.php')
      if (idx === -1) continue
      const clean = `${parsed.origin}${parsed.pathname.slice(0, idx + 'api.php'.length)}`
      found.add(clean)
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
  console.log(`模式: ${DRY_RUN ? 'dry-run' : '写入'}  单次最多新增: ${MAX_NEW}\n`)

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

  const knownApis = new Set(registry.sources.map((s) => s.api))
  const knownKeys = new Set([
    ...registry.sources.map((s) => s.key),
    ...pool.map((p) => p.key),
  ])

  // ---- 1. 抓取 ----
  const candidates = new Map()

  for (const feed of feeds) {
    const { url, name, tiers, isAdult } = feed
    try {
      console.log(`抓取 ${name || url}`)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 20000)
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; TVBoxMesh/1.0)' },
      })
      clearTimeout(timer)

      if (!res.ok) {
        console.log(`  ✗ HTTP ${res.status}`)
        continue
      }
      const text = await res.text()

      // 部分配置顶部有 // 注释，去掉再解析（但我们不需要整体解析，直接正则扫）
      const endpoints = extractApiEndpoints(text)
      console.log(`  ${endpoints.length} 个 api.php 端点`)

      for (const api of endpoints) {
        if (knownApis.has(api)) continue
        const key = makeKey(api)
        if (knownKeys.has(key) || candidates.has(key)) continue

        candidates.set(key, {
          key,
          name: key,
          api,
          tiers: tiers || ['full'],
          isAdult: !!isAdult,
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
  const list = [...candidates.values()].slice(0, MAX_NEW)
  console.log(`体检前 ${list.length} 个...\n`)

  const results = await probeBatch(
    list.map((c) => ({ key: c.key, api: c.api })),
    { concurrency: 8, timeoutMs: 15000, retries: 1, retryDelayMs: 1200 }
  )

  const okResults = results.filter((r) => isHealthy(r.verdict))
  console.log(`\n体检通过 ${okResults.length} / ${list.length}`)

  const okKeys = new Set(okResults.map((r) => r.key))
  const newPoolEntries = list
    .filter((c) => okKeys.has(c.key))
    .map((c) => ({ ...c, healthOk: true, lastOk: c.addedAt }))

  for (const e of newPoolEntries) {
    const r = okResults.find((x) => x.key === e.key)
    console.log(`  + ${e.key.padEnd(24)} ${r.items} 条  ${e.api}`)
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

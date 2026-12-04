#!/usr/bin/env node
/**
 * 候选 feed 批量测试
 *
 * 目的：在把新 feed 写进 config/discovery-feeds.json 之前，
 * 先验证它们：能不能抓、抽得出多少 api.php 端点、有多少是真新源。
 *
 * 用法：node scripts/test-feeds.mjs <候选清单.json>
 */

import fs from 'node:fs/promises'
import { loadRelayConfig } from './lib/config.mjs'

const KNOWN_PATTERNS = [
  /\/api\.php\/provide\/vod\/?$/i,
  /\/inc\/apijson\.php\/?$/i,
  /\/api\.php\/provide\/vod\//i,
]
const URL_RE = /(?:https?:)?\/\/[a-zA-Z0-9.\-]+(?::\d+)?\/[^"'\s,\\<>]*?\.php[^"'\s,\\<>]*/g

function extract(text) {
  const found = new Set()
  for (const m of text.matchAll(URL_RE)) {
    let raw = m[0]
    if (raw.startsWith('//')) raw = 'https:' + raw
    try {
      const u = new URL(raw)
      const normalized = u.pathname.replace(/\/+$/, '') || '/'
      if (!KNOWN_PATTERNS.some((re) => re.test(normalized) || re.test(u.pathname))) continue
      found.add(`${u.origin}${normalized}`)
    } catch {}
  }
  return [...found]
}

const hostOf = (u) => {
  try {
    return new URL(u).host.toLowerCase().replace(/^www\./, '')
  } catch {
    return ''
  }
}

const listPath = process.argv[2]
if (!listPath) {
  console.error('用法: node scripts/test-feeds.mjs <候选清单.json>')
  process.exit(1)
}

const cfg = await loadRelayConfig()
const cands = JSON.parse(await fs.readFile(listPath, 'utf8'))
const reg = JSON.parse(await fs.readFile('state/registry.json', 'utf8'))
const pool = JSON.parse(await fs.readFile('state/pool.json', 'utf8'))

const knownHosts = new Set([
  ...reg.sources.map((s) => hostOf(s.api)),
  ...pool.map((p) => hostOf(p.api)),
])

console.log(`\n候选 feed: ${cands.length}  已中转: ${cfg.relayBase}\n`)

async function fetchFeed(url) {
  const tryOnce = async (target) => {
    const c = new AbortController()
    const t = setTimeout(() => c.abort(), 25000)
    try {
      const r = await fetch(target, {
        signal: c.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; TVBoxMesh/1.0)' },
      })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      return await r.text()
    } finally {
      clearTimeout(t)
    }
  }
  try {
    return await tryOnce(url)
  } catch {
    if (!cfg.relayBase) throw new Error('no relay')
    return await tryOnce(`${cfg.relayBase}/?url=${encodeURIComponent(url)}`)
  }
}

const rows = []
for (const f of cands) {
  const url = typeof f === 'string' ? f : f.url
  const name = (typeof f === 'string' ? hostOf(url) : f.name) || hostOf(url)
  const t0 = Date.now()
  try {
    const text = await fetchFeed(url)
    const eps = extract(text)
    const fresh = eps.filter((u) => !knownHosts.has(hostOf(u)))
    const ok = eps.length > 0
    console.log(
      `${ok ? '✓' : '·'} ${name.padEnd(28)} ${String(text.length).padStart(7)}B  ` +
        `端点 ${String(eps.length).padStart(3)}  新 ${String(fresh.length).padStart(3)}  ` +
        `${((Date.now() - t0) / 1000).toFixed(1)}s`
    )
    if (fresh.length > 0) {
      fresh.slice(0, 3).forEach((u) => console.log(`      ${u}`))
    }
    rows.push({ name, url, size: text.length, endpoints: eps.length, fresh: fresh.length, ok })
  } catch (e) {
    console.log(`✗ ${name.padEnd(28)} FAIL  ${String(e.message).slice(0, 40)}`)
    rows.push({ name, url, error: String(e.message).slice(0, 60), ok: false, fresh: 0 })
  }
}

console.log('\n=== 汇总 ===')
const usable = rows.filter((r) => r.endpoints > 0)
const withFresh = rows.filter((r) => r.fresh > 0)
console.log(`  可抓且含端点: ${usable.length} / ${rows.length}`)
console.log(`  能贡献新源:   ${withFresh.length} / ${rows.length}`)
console.log(`  新源总数(去重前): ${rows.reduce((s, r) => s + (r.fresh || 0), 0)}`)

await fs.writeFile('feed-test-result.json', JSON.stringify(rows, null, 2) + '\n', 'utf8')
console.log('\n已写入 feed-test-result.json')

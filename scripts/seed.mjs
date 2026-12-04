#!/usr/bin/env node
/**
 * 一次性初始化：把三份 TVBox 配置合并成源登记表
 *
 * 输入（放在项目根目录的 seed/ 下）：
 *   seed/TVbox精简版.json
 *   seed/TVbox精简成人版.json
 *   seed/TVbox完整版.json
 *
 * 输出：
 *   state/registry.json   全部源，初始状态 active，failStreak=0
 *   state/pool.json       备源池（初始为空，后续接入源发现后填充）
 *   state/report.json     体检历史（初始为空）
 *
 * 三份配置是严格包含关系：lite(35) ⊂ adult(54) ⊂ full(71)
 * 合并时按 key 去重，归属哪个档由它出现在哪份文件里决定。
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SEED_DIR = path.join(ROOT, 'seed')
const STATE_DIR = path.join(ROOT, 'state')

const TIER_FILES = [
  { tier: 'lite', file: 'TVbox精简版.json' },
  { tier: 'adult', file: 'TVbox精简成人版.json' },
  { tier: 'full', file: 'TVbox完整版.json' },
]

async function readJSON(p) {
  return JSON.parse(await fs.readFile(p, 'utf8'))
}

async function writeJSON(p, data) {
  await fs.mkdir(path.dirname(p), { recursive: true })
  await fs.writeFile(p, JSON.stringify(data, null, 2) + '\n', 'utf8')
}

function today() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

function normName(name) {
  // 去掉表情和装饰前缀，用于跨文件匹配同名源
  return String(name || '').replace(/^[🎬🔞\s-]+/, '').trim().toLowerCase()
}

async function main() {
  const date = today()
  console.log(`\n=== 初始化源登记表 ${date} ===\n`)

  const loaded = {}
  let template = null

  for (const { tier, file } of TIER_FILES) {
    const p = path.join(SEED_DIR, file)
    let cfg
    try {
      cfg = await readJSON(p)
    } catch (e) {
      console.error(`缺少或无法读取 ${p}`)
      process.exit(1)
    }
    loaded[tier] = cfg
    console.log(`  ${tier.padEnd(6)} ${String(cfg.sites.length).padStart(3)} 源  ← ${file}`)

    // 只保留实际会用到的模板段。
    // spider 故意丢弃：原始配置那个 cdn.gitcode.net 地址已 NXDOMAIN，
    // 保留它只会让 TVBox 启动时报「网络错误 jar load err」。
    // 本项目全部是 type=1 CMS 站，取数走 HTTP，不经过 JAR。
    if (!template) {
      template = {
        lives: cfg.lives,
        parses: cfg.parses,
        flags: cfg.flags,
      }
    }
  }

  // 校验模板段三份一致（spider 不参与比对，它已被丢弃）
  console.log('\n模板段一致性:')
  for (const { tier } of TIER_FILES) {
    const cfg = loaded[tier]
    const same =
      JSON.stringify(cfg.lives) === JSON.stringify(template.lives) &&
      JSON.stringify(cfg.parses) === JSON.stringify(template.parses) &&
      JSON.stringify(cfg.flags) === JSON.stringify(template.flags)
    console.log(`  ${tier.padEnd(6)} ${same ? '✓ 一致' : '⚠ 不同（将以加载的第一份为准）'}`)
  }

  if (loaded.full && loaded.full.spider) {
    console.log('\n⚠ 源配置携带 spider（已丢弃，不写入订阅）:')
    console.log(`  ${loaded.full.spider}`)
  }

  // 以 full 为准收集全部源，记录档位归属
  const byKey = new Map()

  for (const { tier } of TIER_FILES) {
    for (const site of loaded[tier].sites) {
      const key = site.key
      const isAdult = /🔞/.test(site.name || '')

      if (!byKey.has(key)) {
        byKey.set(key, {
          key,
          name: site.name,
          api: site.api,
          isAdult,
          tiers: [],
          status: 'active',
          failStreak: 0,
          addedAt: date,
          lastOk: null,
          lastCheck: null,
          lastVerdict: null,
          lastNote: '',
          source: 'seed',
          site: {
            key: site.key,
            name: site.name,
            type: site.type ?? 1,
            api: site.api,
            searchable: site.searchable ?? 1,
            quickSearch: site.quickSearch ?? 1,
            filterable: site.filterable ?? 1,
            changeable: site.changeable ?? 1,
            ...(site.ext ? { ext: site.ext } : {}),
          },
        })
      }
      const rec = byKey.get(key)
      if (!rec.tiers.includes(tier)) rec.tiers.push(tier)
    }
  }

  const sources = [...byKey.values()]

  // 校验：lite 档不许有成人源
  const badLite = sources.filter((s) => s.isAdult && s.tiers.includes('lite'))
  if (badLite.length) {
    console.error('\n错误：成人源出现在 lite 档:')
    badLite.forEach((s) => console.error(`  - ${s.name} (${s.key})`))
    process.exit(1)
  }

  console.log(`\n合并结果: ${sources.length} 个唯一源`)
  for (const t of ['lite', 'adult', 'full']) {
    console.log(`  ${t.padEnd(6)} ${sources.filter((s) => s.tiers.includes(t)).length} 源`)
  }
  console.log(`  其中成人源 ${sources.filter((s) => s.isAdult).length} 个`)

  // 重复 api 检查
  const apiMap = new Map()
  const dupApis = []
  for (const s of sources) {
    if (apiMap.has(s.api)) dupApis.push([apiMap.get(s.api), s.key, s.api])
    else apiMap.set(s.api, s.key)
  }
  if (dupApis.length) {
    console.log(`\n⚠ 有 ${dupApis.length} 组源指向同一 api（可能是重复源）:`)
    dupApis.forEach(([a, b, api]) => console.log(`  ${a} ≡ ${b}  ${api}`))
  }

  await writeJSON(path.join(STATE_DIR, 'registry.json'), {
    updatedAt: new Date().toISOString(),
    template,
    sources,
  })
  await writeJSON(path.join(STATE_DIR, 'pool.json'), [])
  await writeJSON(path.join(STATE_DIR, 'report.json'), [])

  console.log(`\n已写入 state/registry.json / pool.json / report.json`)
  console.log('下一步: node scripts/daily-check.mjs --dry-run')
}

main().catch((e) => {
  console.error('致命错误:', e.message)
  process.exit(1)
})

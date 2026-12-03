/**
 * 端到端模拟 — 验证「7天剔除 → 自动补位」闭环
 *
 * 不联网，用构造的体检结果驱动状态机，跑完整周期。
 * 运行：node test/simulation.test.mjs
 */

import {
  applyProbeResults,
  promoteFromPool,
  prunePool,
  PURGE_THRESHOLD,
  STATUS,
} from '../scripts/lib/registry.mjs'
import { renderTier } from '../scripts/lib/render.mjs'
import { VERDICT } from '../scripts/lib/health.mjs'

let pass = 0
let fail = 0
const failures = []

function check(name, cond, detail) {
  if (cond) {
    pass++
    console.log(`  ok   ${name}`)
  } else {
    fail++
    failures.push({ name, detail })
    console.log(`  FAIL ${name}${detail ? '  → ' + detail : ''}`)
  }
}

function eq(name, a, b) {
  const s1 = JSON.stringify(a)
  const s2 = JSON.stringify(b)
  check(name, s1 === s2, s1 !== s2 ? `期望 ${s2}，实际 ${s1}` : '')
}

function mkSource(key, tiers = ['lite', 'adult', 'full'], isAdult = false) {
  return {
    key,
    name: key,
    api: `https://${key}/api.php/provide/vod`,
    isAdult,
    tiers,
    status: STATUS.ACTIVE,
    failStreak: 0,
    site: { key, name: key, type: 1, api: `https://${key}/api.php/provide/vod` },
  }
}

function mkResult(key, verdict) {
  return { key, verdict, status: verdict === VERDICT.OK ? 200 : 500, items: verdict === VERDICT.OK ? 20 : 0, note: '' }
}

console.log('\n=== 场景：3 个好源 + 1 个会死的源，池子里有 2 个备源 ===\n')

let sources = [
  mkSource('good1'),
  mkSource('good2'),
  mkSource('dies'),      // 这个源从第 1 天开始死
  mkSource('blocked'),   // 这个源一直「连不上」（出口问题，不是真死）
]

let pool = [
  { key: 'backup1', name: 'backup1', api: 'https://backup1/api', tiers: ['lite', 'adult', 'full'], healthOk: false, source: 'discovery' },
  { key: 'backup2', name: 'backup2', api: 'https://backup2/api', tiers: ['adult', 'full'], healthOk: false, source: 'discovery' },
]

const report = []

for (let day = 1; day <= 8; day++) {
  const date = `2026-12-${String(day).padStart(2, '0')}`
  console.log(`--- 第 ${day} 天 (${date}) ---`)

  // 体检结果：good 一直好，dies 一直返回网页（确认死），blocked 一直 network
  const results = [
    mkResult('good1', VERDICT.OK),
    mkResult('good2', VERDICT.OK),
    mkResult('dies', VERDICT.NOT_JSON),
    mkResult('blocked', VERDICT.NETWORK),
  ]

  const applied = applyProbeResults(sources, results, date, { confirmedDead: new Set() })
  sources = applied.sources

  // 备源池体检：backup1 好，backup2 好
  const poolProbe = pool.map((p) => mkResult(p.key, VERDICT.OK))
  pool = prunePool(pool, poolProbe, date)

  let promoted = []
  if (applied.purged.length > 0) {
    console.log(`  剔除: ${applied.purged.map((p) => p.key).join(', ')}`)
    const promo = promoteFromPool(sources, pool, date, { slots: applied.purged.length })
    sources = promo.sources
    pool = promo.pool
    promoted = promo.promoted
    if (promoted.length) console.log(`  补位: ${promoted.map((p) => p.key + '@' + p.tier).join(', ')}`)
  }

  const live = sources.filter((s) => s.status !== STATUS.PURGED)
  console.log(`  活跃: ${live.length}  墓园: ${sources.length - live.length}  池: ${pool.length}`)

  report.push({
    day,
    purged: applied.purged.length,
    promoted: promoted.length,
    live: live.length,
    dies: sources.find((s) => s.key === 'dies')?.failStreak || 0,
    blocked: sources.find((s) => s.key === 'blocked')?.unreachableStreak || 0,
  })
}

console.log('\n=== 断言 ===\n')

// 第 6 天不该剔除
const d6 = report.find((r) => r.day === 6)
eq('第6天未剔除', d6.purged, 0)
eq('第6天 dies 计数=6', d6.dies, 6)

// 第 7 天剔除
const d7 = report.find((r) => r.day === 7)
eq('第7天剔除 1 个', d7.purged, 1)

// 剔除后补位
check('第7天有补位', d7.promoted > 0, `实际 ${d7.promoted}`)
eq('补位数量 = 剔除数量（不膨胀）', d7.promoted, d7.purged)

// dies 进墓园
const diesSrc = sources.find((s) => s.key === 'dies')
eq('dies 状态 purged', diesSrc.status, STATUS.PURGED)

// blocked 永远不被剔除
const blockedSrc = sources.find((s) => s.key === 'blocked')
check('blocked 未被剔除', blockedSrc.status !== STATUS.PURGED, `实际 ${blockedSrc.status}`)
eq('blocked failStreak 恒为 0', blockedSrc.failStreak, 0)
eq('blocked unreachableStreak=8', blockedSrc.unreachableStreak, 8)

// 补位源进了登记表
check('backup1 已进表', !!sources.find((s) => s.key === 'backup1'))
check('backup1 是 active', sources.find((s) => s.key === 'backup1')?.status === STATUS.ACTIVE)

// 订阅里不含墓园源
for (const t of ['lite', 'adult', 'full']) {
  const keys = renderTier(sources, t).sites.map((s) => s.key)
  check(`${t} 档不含 dies`, !keys.includes('dies'))
  check(`${t} 档含 blocked`, keys.includes('blocked'))
}

console.log('\n=== 天数走势 ===\n')
console.log('天  剔除  补位  活跃  dies计数  blocked不可达')
for (const r of report) {
  console.log(
    `${String(r.day).padStart(2)}  ${String(r.purged).padStart(4)}  ${String(r.promoted).padStart(4)}  ${String(r.live).padStart(4)}  ${String(r.dies).padStart(8)}  ${String(r.blocked).padStart(13)}`
  )
}

console.log('\n' + '='.repeat(50))
console.log(`通过 ${pass} / ${pass + fail}`)
if (fail > 0) {
  console.log('\n失败项:')
  for (const f of failures) console.log(`  - ${f.name}${f.detail ? ': ' + f.detail : ''}`)
  process.exit(1)
}
console.log('闭环验证通过 ✅')

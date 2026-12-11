/**
 * 状态机单元测试 — 不联网，纯逻辑
 * 运行：node test/state-machine.test.mjs
 */

import fs from 'node:fs/promises'
import {
  applyProbeResults,
  promoteFromPool,
  prunePool,
  isSubscribable,
  countTier,
  validateRegistry,
  PURGE_THRESHOLD,
  STATUS,
} from '../scripts/lib/registry.mjs'
import { isHealthy, isConfirmedDead, isUnreachable, isRateLimited, isSearchBroken, VERDICT } from '../scripts/lib/health.mjs'
import { renderTier, validateSubscription, SHARED_TEMPLATE, buildSite } from '../scripts/lib/render.mjs'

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

function eq(name, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  check(name, a === e, a !== e ? `期望 ${e}，实际 ${a}` : '')
}

function mkSource(key, status = STATUS.ACTIVE, failStreak = 0, tiers = ['full'], extra = {}) {
  return {
    key,
    name: key,
    api: `https://${key}/api.php/provide/vod`,
    isAdult: false,
    tiers,
    status,
    failStreak,
    site: { key, name: key, type: 1, api: `https://${key}/api.php/provide/vod` },
    ...extra,
  }
}

function mkResult(key, verdict) {
  return { key, verdict, status: verdict === VERDICT.OK ? 200 : 500, items: verdict === VERDICT.OK ? 20 : 0, note: '' }
}

console.log('\n=== 1. verdict 分类 ===')
check('ok 是健康', isHealthy(VERDICT.OK))
check('nolist 不健康', !isHealthy(VERDICT.NO_LIST))
check('NOT_JSON 是确认死亡', isConfirmedDead(VERDICT.NOT_JSON))
check('HTTP_ERR 是确认死亡', isConfirmedDead(VERDICT.HTTP_ERR))
check('NO_LIST 是确认死亡', isConfirmedDead(VERDICT.NO_LIST))
check('LIST_ONLY 是确认死亡', isConfirmedDead(VERDICT.LIST_ONLY))
check('LIST_ONLY 不健康', !isHealthy(VERDICT.LIST_ONLY))
check('TIMEOUT 不是确认死亡', !isConfirmedDead(VERDICT.TIMEOUT))
check('NETWORK 不是确认死亡', !isConfirmedDead(VERDICT.NETWORK))
check('TIMEOUT 属于 unreachable', isUnreachable(VERDICT.TIMEOUT))
check('NETWORK 属于 unreachable', isUnreachable(VERDICT.NETWORK))
check('OK 既不是死也不是不可达', !isConfirmedDead(VERDICT.OK) && !isUnreachable(VERDICT.OK))

// ---- 429 限流：我们造成的，不能当源死 ----
check('RATE_LIMITED 不是确认死亡', !isConfirmedDead(VERDICT.RATE_LIMITED))
check('RATE_LIMITED 属于不可达', isUnreachable(VERDICT.RATE_LIMITED))
check('RATE_LIMITED 不健康', !isHealthy(VERDICT.RATE_LIMITED))
check('isRateLimited 识别 429', isRateLimited(VERDICT.RATE_LIMITED))
check('isRateLimited 不误判 HTTP_ERR', !isRateLimited(VERDICT.HTTP_ERR))

// ---- 搜索关的「连不上」同样不能当搜索已坏 ----
check('UNREACHABLE_SEARCH 不是确认死亡', !isConfirmedDead(VERDICT.UNREACHABLE_SEARCH))
check('UNREACHABLE_SEARCH 属于不可达', isUnreachable(VERDICT.UNREACHABLE_SEARCH))
check('UNREACHABLE_SEARCH 不算搜索已坏', !isSearchBroken(VERDICT.UNREACHABLE_SEARCH))
check('LIST_ONLY 仍算搜索已坏', isSearchBroken(VERDICT.LIST_ONLY))

console.log('\n=== 2. 确认死亡才计数 ===')
{
  let srcs = [mkSource('a')]
  for (let d = 1; d <= 3; d++) {
    srcs = applyProbeResults(srcs, [mkResult('a', VERDICT.NOT_JSON)], `2026-12-0${d}`).sources
  }
  eq('返回网页3天 → failStreak=3', srcs[0].failStreak, 3)
  eq('状态 degraded', srcs[0].status, STATUS.DEGRADED)
}

console.log('\n=== 3. 满 7 天剔除 ===')
{
  let srcs = [mkSource('a')]
  let lastPurged = null
  for (let d = 1; d <= PURGE_THRESHOLD; d++) {
    const r = applyProbeResults(srcs, [mkResult('a', VERDICT.HTTP_ERR)], `2026-12-0${d}`)
    srcs = r.sources
    lastPurged = r.purged
    if (d < PURGE_THRESHOLD) check(`第${d}天未剔除`, r.purged.length === 0)
  }
  eq('第7天状态 = purged', srcs[0].status, STATUS.PURGED)
  eq('第7天进墓园', lastPurged.length, 1)
}

console.log('\n=== 4. 连不上不计数（防误杀核心）===')
{
  let srcs = [mkSource('a')]
  for (let d = 1; d <= 10; d++) {
    srcs = applyProbeResults(srcs, [mkResult('a', VERDICT.NETWORK)], `2026-12-${String(d).padStart(2, '0')}`).sources
  }
  eq('连续10天连不上 failStreak 仍为 0', srcs[0].failStreak, 0)
  check('状态未被剔除', srcs[0].status !== STATUS.PURGED)
  eq('unreachableStreak=10', srcs[0].unreachableStreak, 10)
}

console.log('\n=== 5. 连不上 + 交叉复核确认 → 才计数 ===')
{
  let srcs = [mkSource('a')]
  const confirmedDead = new Set(['a'])
  for (let d = 1; d <= PURGE_THRESHOLD; d++) {
    srcs = applyProbeResults(srcs, [mkResult('a', VERDICT.TIMEOUT)], `2026-12-0${d}`, { confirmedDead }).sources
  }
  eq('复核确认后 7 天剔除', srcs[0].status, STATUS.PURGED)
  eq('failStreak=7', srcs[0].failStreak, PURGE_THRESHOLD)
}

console.log('\n=== 6. 本机全不通但云端可用 → 不会被删（真实场景）===')
{
  // 模拟 2026-12-04 的情况：23 个源本机不通，但云端可用
  const srcs = Array.from({ length: 23 }, (_, i) => mkSource(`blocked${i}`))
  const results = srcs.map((s) => mkResult(s.key, VERDICT.NETWORK))

  let cur = srcs
  for (let d = 1; d <= 10; d++) {
    const r = applyProbeResults(cur, results, `2026-12-${String(d).padStart(2, '0')}`)
    cur = r.sources
    if (d === 10) {
      eq('10天后仍无剔除', r.purged.length, 0)
      eq('10天后仍在订阅里', cur.filter((s) => s.status !== STATUS.PURGED).length, 23)
    }
  }
  check('全部仍存活', cur.every((s) => s.status !== STATUS.PURGED))
}

console.log('\n=== 6b. 429 限流连测 10 天 → 一个都不剔（防自伤）===')
{
  // 2026-12-09 实测：apilyzy / adminqt 经中转稳定 429。
  // 这是我们探得太频繁，不是源死了。连测 10 天不许剔除、不许降级。
  let srcs = [mkSource('rl')]
  let lastR = null
  for (let d = 1; d <= 10; d++) {
    lastR = applyProbeResults(srcs, [mkResult('rl', VERDICT.RATE_LIMITED)], `2026-12-${String(d).padStart(2, '0')}`)
    srcs = lastR.sources
  }
  eq('10 天限流后 failStreak 仍为 0', srcs[0].failStreak, 0)
  eq('10 天限流后仍在 active', srcs[0].status, STATUS.ACTIVE)
  eq('10 天限流后无剔除', lastR.purged.length, 0)
  eq('不计入 unreachableStreak', srcs[0].unreachableStreak || 0, 0)
  eq('进入 rateLimited 清单', lastR.rateLimited.length, 1)
}

console.log('\n=== 6c. 限流不影响此前已累积的 failStreak ===')
{
  // 真死 3 天后开始被限流：不能因为限流把已有计数清零，也不能继续加
  let srcs = [mkSource('a')]
  for (let d = 1; d <= 3; d++) {
    srcs = applyProbeResults(srcs, [mkResult('a', VERDICT.HTTP_ERR)], `2026-12-0${d}`).sources
  }
  eq('真死 3 天后 failStreak=3', srcs[0].failStreak, 3)
  const r = applyProbeResults(srcs, [mkResult('a', VERDICT.RATE_LIMITED)], '2026-12-04')
  eq('限流当天 failStreak 保持 3（不清零也不加）', r.sources[0].failStreak, 3)
  eq('状态保持 degraded', r.sources[0].status, STATUS.DEGRADED)
}

console.log('\n=== 6d. 搜索这一次连不上 → 不移出订阅（dyttzy 回归）===')
{
  // 2026-12-09 实测：电影天堂列表稳定 20 条，搜索请求偶尔超时。
  // 修复前被判 listonly → 立即移出订阅 → 用户白丢一个可用源。
  let srcs = [mkSource('dyttzy')]
  let lastR = null
  for (let d = 1; d <= 5; d++) {
    lastR = applyProbeResults(srcs, [mkResult('dyttzy', VERDICT.UNREACHABLE_SEARCH)], `2026-12-0${d}`)
    srcs = lastR.sources
  }
  // degraded 仍在订阅里（只是被标注观察中），关键是不能被移出、不能进墓园
  check('5 天后仍在订阅里（active 或 degraded）', srcs[0].status === STATUS.ACTIVE || srcs[0].status === STATUS.DEGRADED)
  eq('没有被标成 polluting', lastR.polluting.length, 0)
  eq('failStreak 仍为 0', srcs[0].failStreak, 0)
  eq('没有进墓园', lastR.purged.length, 0)

  // 订阅渲染层确认：degraded 源仍会出现在订阅里
  const { renderTier } = await import('../scripts/lib/render.mjs')
  const cfg = renderTier(srcs, 'full', { relayBase: '', relayToken: '' })
  check('degraded 源仍在 full 订阅里', cfg.sites.some((s) => s.key === 'dyttzy'))

  // 对比：真的搜索接口坏了（LIST_ONLY）要立刻移出
  const r2 = applyProbeResults([mkSource('bad')], [mkResult('bad', VERDICT.LIST_ONLY)], '2026-12-11')
  eq('LIST_ONLY 立刻标 polluting', r2.sources[0].status, STATUS.POLLUTING)
  eq('进入 polluting 清单', r2.polluting.length, 1)
}

console.log('\n=== 7. 中途恢复清零 ===')
{
  let srcs = [mkSource('a')]
  for (let d = 1; d <= 3; d++) {
    srcs = applyProbeResults(srcs, [mkResult('a', VERDICT.HTTP_ERR)], `2026-12-0${d}`).sources
  }
  const r = applyProbeResults(srcs, [mkResult('a', VERDICT.OK)], '2026-12-04')
  eq('恢复后 active', r.sources[0].status, STATUS.ACTIVE)
  eq('恢复后 failStreak=0', r.sources[0].failStreak, 0)
  eq('恢复名单有它', r.recovered.length, 1)
}

console.log('\n=== 8. 已剔除的不重复剔除 ===')
{
  const srcs = [mkSource('a', STATUS.PURGED, 7)]
  const r = applyProbeResults(srcs, [mkResult('a', VERDICT.TIMEOUT)], '2026-12-10')
  eq('不再进 purged 名单', r.purged.length, 0)
  eq('状态保持', r.sources[0].status, STATUS.PURGED)
}

console.log('\n=== 9. 未测到的源原样保留 ===')
{
  const srcs = [mkSource('a'), mkSource('b')]
  const r = applyProbeResults(srcs, [mkResult('a', VERDICT.OK)], '2026-12-04')
  eq('b 状态不变', r.sources[1].status, STATUS.ACTIVE)
  eq('b failStreak 不变', r.sources[1].failStreak, 0)
}

console.log('\n=== 10. 备源池补位 ===')
{
  const srcs = [mkSource('dead', STATUS.PURGED, 7)]
  const pool = [
    { key: 'good1', name: 'good1', api: 'https://g1/api', tiers: ['full'], healthOk: true, lastOk: '2026-12-03' },
    { key: 'good2', name: 'good2', api: 'https://g2/api', tiers: ['lite'], healthOk: true, lastOk: '2026-12-02' },
    { key: 'bad', name: 'bad', api: 'https://b/api', tiers: ['full'], healthOk: false, lastOk: null },
  ]
  const r = promoteFromPool(srcs, pool, '2026-12-04', { slots: 2 })
  check('补位了', r.promoted.length > 0)
  check('补的源 active', r.sources.find((s) => s.key === 'good1')?.status === STATUS.ACTIVE)
  check('坏的不补', !r.sources.find((s) => s.key === 'bad'))
  check('补过的出池', !r.pool.find((p) => p.key === 'good1'))
  check('坏的留池', !!r.pool.find((p) => p.key === 'bad'))
}

console.log('\n=== 10b. 补位数量受 slots 约束（不膨胀）===')
{
  const srcs = [mkSource('dead', STATUS.PURGED, 7)]
  const pool = [
    { key: 'g1', name: 'g1', api: 'https://g1', tiers: ['lite', 'adult', 'full'], healthOk: true, lastOk: '2026-12-03' },
    { key: 'g2', name: 'g2', api: 'https://g2', tiers: ['lite', 'adult', 'full'], healthOk: true, lastOk: '2026-12-03' },
    { key: 'g3', name: 'g3', api: 'https://g3', tiers: ['lite', 'adult', 'full'], healthOk: true, lastOk: '2026-12-03' },
  ]
  eq('slots=1 补 1 个', promoteFromPool(srcs, pool, '2026-12-04', { slots: 1 }).promoted.length, 1)
  eq('slots=2 补 2 个', promoteFromPool(srcs, pool, '2026-12-04', { slots: 2 }).promoted.length, 2)
  eq('slots=0 不补', promoteFromPool(srcs, pool, '2026-12-04', { slots: 0 }).promoted.length, 0)
}

console.log('\n=== 10c. 空缺多时池子会被补满（回归测试）===')
{
  /**
   * 曾经的 bug：每档只补 1 个。
   * 一次移出 7 个源，池子里有 5 个合格候选，却只补 3 个
   * （lite/adult/full 各 1），源数持续下滑。
   *
   * 另一个 bug：discover 给新源写死 tiers:['full']，
   * 导致 lite/adult 档空缺时根本补不了。
   */
  const srcs = Array.from({ length: 7 }, (_, i) =>
    mkSource(`dead${i}`, STATUS.PURGED, 7, ['lite', 'adult', 'full'])
  )
  const mk = (k) => ({
    key: k,
    name: k,
    api: `https://${k}`,
    tiers: ['lite', 'adult', 'full'],
    healthOk: true,
    lastOk: '2026-12-03',
  })
  const pool = ['a', 'b', 'c', 'd', 'e'].map(mk)

  const r = promoteFromPool(srcs, pool, '2026-12-04', { slots: 7 })
  eq('池子里 5 个全补上（不是每档 1 个）', r.promoted.length, 5)
  eq('池子被清空', r.pool.length, 0)
  check('补的源都进了登记表', r.promoted.every((p) => r.sources.find((s) => s.key === p.key)))
}

console.log('\n=== 10d. 只覆盖 full 档的候选补不了 lite ===')
{
  // discover 之前的 bug：新源写死 tiers:['full']
  const srcs = [mkSource('dead', STATUS.PURGED, 7, ['lite', 'adult', 'full'])]
  const pool = [
    { key: 'onlyfull', name: 'onlyfull', api: 'https://x', tiers: ['full'], healthOk: true, lastOk: '2026-12-03' },
  ]
  const r = promoteFromPool(srcs, pool, '2026-12-04', { slots: 3 })
  eq('只能补 1 个（进 full）', r.promoted.length, 1)
  eq('补的档位是 full', r.promoted[0].tier, 'full')
}

/**
 * discover.mjs 的档位归属 —— 这里直接测源码行为，不联网。
 *
 * 为什么必须测：973a1b4 修「新源补不进 lite」时，
 * 改的是 `tiers || (isAdult ? [...] : [...])` 的默认值那半边，
 * 但 config/discovery-feeds.json 里每个 feed 都写着 "tiers": ["full"]，
 * `tiers` 恒为真值 → 默认值永远不生效 → bug 实际没修好。
 *
 * 2026-12-09 实测抓到：新发现的 taopianapi_com / xkykmovie_com
 * 进池时 tiers 只有 ["full"]，lite/adult 有缺口也补不上。
 */
console.log('\n=== 10e. discover 不再被 feed 的 tiers 带偏（静态检查）===')
{
  const src = await fs.readFile(new URL('../scripts/discover.mjs', import.meta.url), 'utf8')
  // 去掉注释再检查，否则会匹配到解释旧 bug 的注释文本
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')

  check(
    '代码里没有 tiers || (...) 短路',
    !/tiers\s*\|\|/.test(code),
    'feed 的 ["full"] 会覆盖 isAdult 推导出的默认档位'
  )
  check(
    '非成人源默认三档全给',
    /isAdultSite\s*\?\s*\['adult',\s*'full'\]\s*:\s*\['lite',\s*'adult',\s*'full'\]/.test(code)
  )
  check('不再从 feed 解构 tiers', !/\{\s*url,\s*name,\s*tiers,\s*isAdult\s*\}/.test(code))
}

console.log('\n=== 10f. 池子里每个合格候选都必须能覆盖 lite ===')
{
  // 直接检查真实的 state/pool.json：非成人候选若只标 full，
  // 就是 10d 那个 bug 复发了
  const pool = JSON.parse(await fs.readFile(new URL('../state/pool.json', import.meta.url), 'utf8'))
  const bad = pool.filter((p) => p.healthOk && !p.isAdult && !(p.tiers || []).includes('lite'))
  eq('没有「合格但补不进 lite」的候选', bad.map((p) => p.key), [])
}

/**
 * tierLoad 口径必须等于实际订阅数。
 *
 * 2026-12-11 审计抓到的真 bug：promoteFromPool 算档位负载时
 * 只排除 purged，没排除 polluting，而 renderTier 是排除 polluting 的。
 * 结果负载数字偏大，补位补错档位。
 */
console.log('\n=== 10g. countTier 与 renderTier 输出必须一致 ===')
{
  const mk = (key, status, tiers) => ({
    key, name: key, api: `https://${key}`, tiers, status, failStreak: 0, isAdult: false,
  })
  const srcs = [
    mk('a', STATUS.ACTIVE, ['lite', 'adult', 'full']),
    mk('b', STATUS.DEGRADED, ['lite', 'adult', 'full']),
    mk('p1', STATUS.POLLUTING, ['lite', 'adult', 'full']),
    mk('p2', STATUS.POLLUTING, ['full']),
    mk('g', STATUS.PURGED, ['lite', 'adult', 'full']),
  ]

  for (const t of ['lite', 'adult', 'full']) {
    eq(`${t}: countTier === renderTier 条数`, countTier(srcs, t), renderTier(srcs, t).sites.length)
  }

  eq('lite 实际订阅 2 个（a+b，排除 p1/p2/g）', countTier(srcs, 'lite'), 2)
  eq('full 实际订阅 3 个（a+b+p1? 否，polluting 全排除）', countTier(srcs, 'full'), 2)

  // isSubscribable 是唯一口径
  check('polluting 不可订阅', !isSubscribable({ status: STATUS.POLLUTING }))
  check('purged 不可订阅', !isSubscribable({ status: STATUS.PURGED }))
  check('degraded 可订阅（仍在订阅里）', isSubscribable({ status: STATUS.DEGRADED }))
  check('active 可订阅', isSubscribable({ status: STATUS.ACTIVE }))
}

console.log('\n=== 10h. 补位按「实际订阅数」判断缺口，不被 polluting 误导 ===')
{
  // lite 只有 1 个 active，但有 4 个 polluting（不该算进 lite 负载）
  const mk = (key, status, tiers) => ({
    key, name: key, api: `https://${key}`, tiers, status, failStreak: 0, isAdult: false,
  })
  const srcs = [
    mk('onlyLite', STATUS.ACTIVE, ['lite']),
    ...Array.from({ length: 4 }, (_, i) => mk('p' + i, STATUS.POLLUTING, ['lite', 'adult', 'full'])),
    ...Array.from({ length: 3 }, (_, i) => mk('a' + i, STATUS.ACTIVE, ['adult', 'full'])),
  ]
  // lite 实际 1 个，adult 实际 3 个 → 缺口最大的是 lite，应补进 lite
  const pool = [
    { key: 'new1', name: 'new1', api: 'https://n1', tiers: ['lite', 'adult', 'full'], healthOk: true, lastOk: '2026-12-09', isAdult: false },
  ]
  const r = promoteFromPool(srcs, pool, '2026-12-11', { slots: 1 })
  eq('补进 lite（缺口最大的档）', r.promoted[0] && r.promoted[0].tier, 'lite')
}

console.log('\n=== 10i. buildSite：site 从顶层合成，ext 单独保留 ===')
{
  const src = {
    key: 'k', name: '名字', api: 'http://api.ffzyapi.com/api.php/provide/vod',
    ext: 'http://ffzy5.tv', isAdult: false, tiers: ['full'], status: STATUS.ACTIVE,
  }
  const site = buildSite(src)
  eq('key 来自顶层', site.key, 'k')
  eq('name 来自顶层', site.name, '名字')
  eq('api 来自顶层', site.api, src.api)
  eq('type 固定 1', site.type, 1)
  eq('ext 被保留', site.ext, 'http://ffzy5.tv')
  check('不含多余字段', Object.keys(site).sort().join(',') === 'api,changeable,ext,filterable,key,name,quickSearch,searchable,type')

  // 旧格式兼容：ext 还在 s.site.ext 里时也要取到
  const legacy = { ...src, ext: undefined, site: { ext: 'http://old.tv' } }
  eq('兼容旧格式 site.ext', buildSite(legacy).ext, 'http://old.tv')

  // 没有 ext 就不该出现该键
  const noExt = { ...src, ext: undefined }
  check('无 ext 时不含该键', !('ext' in buildSite(noExt)))
}

console.log('\n=== 10j. 剔除后墓园记录只留最小字段 ===')
{
  let srcs = [mkSource('dying', STATUS.ACTIVE, 0, ['full'])]
  for (let d = 1; d <= PURGE_THRESHOLD; d++) {
    srcs = applyProbeResults(srcs, [mkResult('dying', VERDICT.NOT_JSON)], `2026-12-0${d}`).sources
  }
  const rec = srcs[0]
  eq('状态为 purged', rec.status, STATUS.PURGED)
  check('保留 api（discover 去重要用）', !!rec.api)
  check('保留 purgedAt', !!rec.purgedAt)
  check('删掉了 tiers', rec.tiers === undefined)
  check('删掉了 site', rec.site === undefined)
  check('删掉了 lastCheck', rec.lastCheck === undefined)
  check('保留 failStreak（排查误杀要看）', rec.failStreak === PURGE_THRESHOLD)
  check('字段数 ≤ 11', Object.keys(rec).length <= 11, `实际 ${Object.keys(rec).length}: ${Object.keys(rec).join(',')}`)
}

console.log('\n=== 10k. validateRegistry 不因墓园精简而误报 ===')
{
  const alive = mkSource('alive', STATUS.ACTIVE, 0, ['lite', 'full'])
  // 墓园记录按精简格式：没有 tiers / lastCheck
  const grave = {
    key: 'gone', name: 'gone', api: 'https://gone', isAdult: false,
    status: STATUS.PURGED, purgedAt: '2026-12-10', failStreak: 7,
    lastVerdict: 'notjson', lastNote: '域名出售页', source: 'seed',
  }
  eq('墓园精简记录不报错', validateRegistry([alive, grave]), [])

  // 对照：活跃源缺 tiers 仍然要报错
  const broken = { ...alive, tiers: undefined }
  check('活跃源缺 tiers 仍报错', validateRegistry([broken]).some((p) => /缺少 tiers/.test(p)))

  // 墓园里 api 非法仍然要报错（去重要用）
  const badGrave = { ...grave, api: 'not-a-url' }
  check('墓园 api 非法仍报错', validateRegistry([badGrave]).some((p) => /api 非法/.test(p)))
}

console.log('\n=== 11. 池子空不硬凑 ===')
{
  const srcs = [mkSource('dead', STATUS.PURGED, 7)]
  const pool = [{ key: 'x', name: 'x', api: 'https://x', tiers: ['full'], healthOk: false }]
  const r = promoteFromPool(srcs, pool, '2026-12-04')
  eq('没有补位', r.promoted.length, 0)
  eq('源数量不变', r.sources.length, 1)
}

console.log('\n=== 12. 不重复添加已在表里的源 ===')
{
  const srcs = [mkSource('a')]
  const pool = [{ key: 'a', name: 'a', api: 'https://a', tiers: ['full'], healthOk: true, lastOk: '2026-12-03' }]
  const r = promoteFromPool(srcs, pool, '2026-12-04')
  eq('没有重复', r.promoted.length, 0)
}

console.log('\n=== 13. 池子淘汰 ===')
{
  const pool = [
    { key: 'ok', api: 'https://ok', failStreak: 5 },
    { key: 'bad', api: 'https://bad', failStreak: 13 },
    { key: 'fresh', api: 'https://fresh', failStreak: 0 },
  ]
  const results = [
    { key: 'ok', verdict: VERDICT.OK },
    { key: 'bad', verdict: VERDICT.TIMEOUT },
    { key: 'fresh', verdict: VERDICT.TIMEOUT },
  ]
  const pruned = prunePool(pool, results, '2026-12-04')
  check('恢复的清零', pruned.find((p) => p.key === 'ok').failStreak === 0)
  check('14次的淘汰', !pruned.find((p) => p.key === 'bad'))
  check('刚失败的留下', !!pruned.find((p) => p.key === 'fresh'))
}

console.log('\n=== 14. 成人源永不进 lite ===')
{
  const srcs = [
    { ...mkSource('adult', STATUS.ACTIVE, 0, ['lite', 'adult']), isAdult: true },
    { ...mkSource('clean', STATUS.ACTIVE, 0, ['lite', 'adult']), isAdult: false },
  ]
  eq('lite 只有 1 个', renderTier(srcs, 'lite').sites.length, 1)
  eq('lite 是干净源', renderTier(srcs, 'lite').sites[0].key, 'clean')
  eq('adult 有 2 个', renderTier(srcs, 'adult').sites.length, 2)
}

console.log('\n=== 15. 墓园源不出现在订阅 ===')
{
  const allTiers = ['lite', 'adult', 'full']
  const srcs = [
    mkSource('live', STATUS.ACTIVE, 0, allTiers),
    mkSource('gone', STATUS.PURGED, 7, allTiers),
    mkSource('shaky', STATUS.DEGRADED, 3, allTiers),
  ]
  for (const t of ['lite', 'adult', 'full']) {
    const keys = renderTier(srcs, t).sites.map((s) => s.key)
    check(`${t} 不含墓园源`, !keys.includes('gone'))
    check(`${t} 含观察中的源`, keys.includes('shaky'))
  }
}

console.log('\n=== 15b. 污染源：状态机标记 ===')
{
  // 模拟 zuid 这类「忽略 wd」的源
  const srcs = [mkSource('zuid', STATUS.ACTIVE, 0, ['lite', 'adult', 'full'])]
  const r = applyProbeResults(
    srcs,
    [{ key: 'zuid', verdict: 'polluting', note: '忽略搜索词：搜不存在的词仍返回 20 条' }],
    '2026-12-04'
  )
  eq('标记为 polluting', r.sources[0].status, STATUS.POLLUTING)
  eq('进入 polluting 清单', r.polluting.length, 1)
  eq('failStreak 清零（不算失效）', r.sources[0].failStreak, 0)
  check('不进入 purged', r.purged.length === 0)
  check('不进入 degraded', r.degraded.length === 0)
  eq('记录 pollutingSince', r.sources[0].pollutingSince, '2026-12-04')
}

console.log('\n=== 15c. 污染源：不出现在任何订阅 ===')
{
  const allTiers = ['lite', 'adult', 'full']
  const srcs = [
    mkSource('good', STATUS.ACTIVE, 0, allTiers),
    { ...mkSource('zuid', STATUS.POLLUTING, 0, allTiers), pollutingSince: '2026-12-04' },
  ]
  for (const t of ['lite', 'adult', 'full']) {
    const keys = renderTier(srcs, t).sites.map((s) => s.key)
    check(`${t} 不含污染源`, !keys.includes('zuid'))
    check(`${t} 保留正常源`, keys.includes('good'))
  }
}

console.log('\n=== 15d. 污染源长期标记不会被 7 天剔除 ===')
{
  // 污染源连续标记 30 天，应该一直是 polluting，绝不能进墓园
  let srcs = [mkSource('zuid', STATUS.ACTIVE, 0, ['full'])]
  for (let d = 1; d <= 30; d++) {
    const r = applyProbeResults(
      srcs,
      [{ key: 'zuid', verdict: 'polluting', note: '忽略搜索词' }],
      `2026-12-${String(d).padStart(2, '0')}`
    )
    srcs = r.sources
    if (d === 30) {
      eq('30 天后仍是 polluting', srcs[0].status, STATUS.POLLUTING)
      check('30 天后仍在登记表', srcs.length === 1)
      check('从未被剔除', r.purged.length === 0)
    }
  }
}

console.log('\n=== 15e. 污染恢复后回到 active ===')
{
  let srcs = [mkSource('zuid', STATUS.ACTIVE, 0, ['full'])]
  srcs = applyProbeResults(
    srcs,
    [{ key: 'zuid', verdict: 'polluting' }],
    '2026-12-04'
  ).sources
  eq('先被标记', srcs[0].status, STATUS.POLLUTING)

  const r = applyProbeResults(
    srcs,
    [{ key: 'zuid', verdict: 'ok' }],
    '2026-12-05'
  )
  eq('恢复为 active', r.sources[0].status, STATUS.ACTIVE)
  eq('进入 depolluted 清单', r.depolluted.length, 1)
  check('pollutingSince 被清除', !r.sources[0].pollutingSince)
  check('恢复后重新出现在订阅', renderTier(r.sources, 'full').sites.some((s) => s.key === 'zuid'))
}

console.log('\n=== 15f. 污染源不计入失败天数 ===')
{
  // 先挂 3 天，再被判污染，再挂 4 天 —— 不能因为累积到 7 天被剔除
  let srcs = [mkSource('x', STATUS.ACTIVE, 0, ['full'])]
  for (let d = 1; d <= 3; d++) {
    srcs = applyProbeResults(srcs, [{ key: 'x', verdict: 'notjson' }], `2026-12-0${d}`).sources
  }
  eq('挂了3天 failStreak=3', srcs[0].failStreak, 3)

  srcs = applyProbeResults(srcs, [{ key: 'x', verdict: 'polluting' }], '2026-12-04').sources
  eq('污染后 failStreak 清零', srcs[0].failStreak, 0)

  for (let d = 5; d <= 8; d++) {
    srcs = applyProbeResults(srcs, [{ key: 'x', verdict: 'notjson' }], `2026-12-0${d}`).sources
  }
  check('未因累积被剔除', srcs[0].status !== STATUS.PURGED, srcs[0].status)
}

console.log('\n=== 16. 订阅结构完整 ===')
{
  const cfg = renderTier([mkSource('a')], 'full')

  // spider 必须不存在：原配置那个 cdn.gitcode.net 地址已 NXDOMAIN，
  // 会让 TVBox 启动时报「网络错误 jar load err」。
  // 本项目全为 type=1 CMS 站，不经过 JAR，去掉无损失。
  check('不含 spider 字段', !('spider' in cfg), JSON.stringify(Object.keys(cfg)))
  check('不含失效 JAR 地址', !JSON.stringify(cfg).includes('gitcode'))

  check('有 lives', Array.isArray(cfg.lives) && cfg.lives.length === 2)
  check('有 parses', Array.isArray(cfg.parses) && cfg.parses.length === 2)
  check('有 flags', Array.isArray(cfg.flags) && cfg.flags.length === 7)
  eq('site type=1', cfg.sites[0].type, 1)
}

console.log('\n=== 16b. 直播源套中转 ===')
{
  const plain = renderTier([mkSource('a')], 'full')
  check('不配中转时保持原地址', plain.lives[0].url.startsWith('https://raw.githubusercontent.com'))

  const proxied = renderTier([mkSource('a')], 'full', { relayBase: 'https://relay.example.com' })
  check('配了中转则改写', proxied.lives[0].url.startsWith('https://relay.example.com/?url='))
  check('第二条也改写', proxied.lives[1].url.startsWith('https://relay.example.com/?url='))
  check('epg 保持原样', proxied.lives[0].epg.includes('epg.112114'))
}

console.log('\n=== 17. 中转地址改写（方案 A 核心）===')
{
  const plain = renderTier([mkSource('a')], 'full')
  eq('不配中转则保持原始地址', plain.sites[0].api, 'https://a/api.php/provide/vod')

  const proxied = renderTier([mkSource('a')], 'full', { relayBase: 'https://relay.example.com' })
  eq(
    '改写成中转地址',
    proxied.sites[0].api,
    'https://relay.example.com/?url=' + encodeURIComponent('https://a/api.php/provide/vod')
  )

  // 令牌走路径
  const withToken = renderTier([mkSource('a')], 'full', {
    relayBase: 'https://relay.example.com',
    relayToken: 't0k3n',
  })
  eq(
    '令牌放路径',
    withToken.sites[0].api,
    'https://relay.example.com/t0k3n/?url=' + encodeURIComponent('https://a/api.php/provide/vod')
  )

  // 末尾斜杠不应产生双斜杠
  const withSlash = renderTier([mkSource('a')], 'full', { relayBase: 'https://relay.example.com/' })
  check('末尾斜杠被规范化', !withSlash.sites[0].api.includes('//?url='), withSlash.sites[0].api)
}

console.log('\n=== 18. 订阅护栏：所有 api 必须走中转 ===')
{
  const srcs = [mkSource('a'), mkSource('b'), mkSource('c')]
  const cfg = renderTier(srcs, 'full', { relayBase: 'https://relay.example.com' })
  const issues = validateSubscription(cfg, 'https://relay.example.com')
  eq('全部合规', issues.length, 0)

  // 故意破坏一个，护栏必须报出来
  const broken = JSON.parse(JSON.stringify(cfg))
  broken.sites[0].api = 'https://direct.com/api.php/provide/vod'
  const issues2 = validateSubscription(broken, 'https://relay.example.com')
  check('能发现漏改的源', issues2.length > 0)
}

console.log('\n' + '='.repeat(50))
console.log(`通过 ${pass} / ${pass + fail}`)
if (fail > 0) {
  console.log('\n失败项：')
  for (const f of failures) console.log(`  - ${f.name}${f.detail ? ': ' + f.detail : ''}`)
  process.exit(1)
}
console.log('全部通过 ✅')

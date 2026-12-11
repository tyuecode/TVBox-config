#!/usr/bin/env node
/**
 * 每日体检主流程 —— 方案 A（全流量走 Cloudflare 中转）
 *
 * 核心原则：体检口径必须等于使用口径。
 *   用户路径是 TVBox → Worker → 源站，
 *   所以以「Worker 能否取到数据」判定源是否可用。
 *
 * 用法：
 *   FALLBACK_URL="https://tyue.cc.cd" node scripts/daily-check.mjs
 *   node scripts/daily-check.mjs --dry-run
 *
 * 环境变量：
 *   FALLBACK_URL      Cloudflare Worker 地址（必需，方案 A 的前提）
 *   FALLBACK_TOKEN    Worker 令牌（走路径，可选）
 *   NO_RETRY=1        关闭重试
 *
 * 输出：
 *   state/registry.json        源登记表
 *   state/pool.json            备源池
 *   state/report.json          体检历史
 *   state/last-run.json        本次运行详情
 *   subscription/{tier}.json   三档订阅（api 已改写成中转地址）
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { probeAll } from './lib/probe.mjs'
import {
  applyProbeResults,
  promoteFromPool,
  prunePool,
  validateRegistry,
  today,
  STATUS,
  PURGE_THRESHOLD,
} from './lib/registry.mjs'
import { renderTier, validateSubscription, TIERS } from './lib/render.mjs'
import { loadRelayConfig } from './lib/config.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const STATE_DIR = path.join(ROOT, 'state')
const SUB_DIR = path.join(ROOT, 'subscription')

const args = process.argv.slice(2)
const DRY_RUN = args.includes('--dry-run')
const NO_RETRY = process.env.NO_RETRY === '1' || args.includes('--no-retry')

async function readJSON(p, fallback = null) {
  try {
    return JSON.parse(await fs.readFile(p, 'utf8'))
  } catch (e) {
    if (e.code === 'ENOENT') return fallback
    throw new Error(`${p} 解析失败: ${e.message}`)
  }
}

async function writeJSON(p, data) {
  await fs.mkdir(path.dirname(p), { recursive: true })
  await fs.writeFile(p, JSON.stringify(data, null, 2) + '\n', 'utf8')
}

const log = (...a) => console.log(...a)

async function main() {
  const date = today()
  const { relayBase: RELAY_URL, relayToken: RELAY_TOKEN, source: cfgSource } =
    await loadRelayConfig()

  log(`\n=== TVBox Mesh 每日体检 ${date} ===`)
  log(`模式: ${DRY_RUN ? 'dry-run' : '正常'}   重试: ${NO_RETRY ? 0 : 2} 次`)

  if (!RELAY_URL) {
    log('\n⚠ 未配置中转地址')
    log('  方案 A 要求所有源走中转，没有中转地址无法保证订阅可用。')
    log('  请编辑 config/relay.json 的 relayBase，或设 FALLBACK_URL 环境变量。\n')
  } else {
    log(`中转: ${RELAY_URL}（来自 ${cfgSource === 'env' ? '环境变量' : 'config/relay.json'}）`)
    log(`令牌: ${RELAY_TOKEN ? '已设置' : '未设置（订阅公开可访问）'}`)
    log(`判定依据: 中转可用性\n`)
  }

  const registry = await readJSON(path.join(STATE_DIR, 'registry.json'))
  if (!registry || !Array.isArray(registry.sources)) {
    throw new Error('state/registry.json 不存在，先跑 node scripts/seed.mjs')
  }
  let pool = (await readJSON(path.join(STATE_DIR, 'pool.json'), [])) || []
  const report = (await readJSON(path.join(STATE_DIR, 'report.json'), [])) || []

  const problems = validateRegistry(registry.sources)
  if (problems.length > 0) {
    console.error('登记表校验失败:')
    problems.forEach((p) => console.error('  - ' + p))
    process.exit(1)
  }

  // ---- 体检 ----
  const live = registry.sources.filter((s) => s.status !== STATUS.PURGED)
  log(`待体检: ${live.length} 活跃 + ${pool.length} 备源   墓园: ${registry.sources.length - live.length}`)

  let tick = 0
  const probes = await probeAll(live, {
    concurrency: 8,
    timeoutMs: 15000,
    retries: NO_RETRY ? 0 : 2,
    retryDelayMs: 1500,
    relayUrl: RELAY_URL,
    relayToken: RELAY_TOKEN,
    relayRetries: NO_RETRY ? 0 : 2,
    onProgress: (done, total) => {
      tick++
      if (tick % 10 === 0 || done === total) process.stdout.write(`\r  进度 ${done}/${total}`)
    },
  })
  process.stdout.write('\n')

  const okCount = probes.filter((r) => r.final === 'ok').length
  const deadKeys = new Set(probes.filter((r) => r.final === 'dead').map((r) => r.key))
  const unknownCount = probes.filter((r) => r.final === 'unknown').length
  const viaRelay = probes.filter((r) => r.final === 'ok' && r.basis === 'relay').length
  const directOnly = probes.filter(
    (r) => r.basis === 'relay' && r.relay && r.relay.verdict === 'ok' && r.primary.verdict !== 'ok'
  ).length

  log(`\n体检完成: 可用 ${okCount} / ${live.length}`)
  if (RELAY_URL) {
    log(`  判定依据: 中转通道`)
    if (directOnly > 0) log(`  其中 ${directOnly} 个是 Actions 直连不通、但中转可用的（用户实际能用）`)
  }
  if (deadKeys.size > 0) log(`  确认已死 ${deadKeys.size} 个`)
  if (unknownCount > 0) log(`  无法确认 ${unknownCount} 个（不计入剔除）`)

  // ---- 状态机 ----
  // 传给状态机的 verdict 以「最终结论」为准，保证剔除判据和用户口径一致
  // final 只是大类（ok/dead/unknown/polluting），
  // 具体原因要取 relay.verdict（polluting / unsearchable / listonly …），
  // 否则日志里所有搜索问题都会显示成同一个原因。
  const results = probes.map((p) => ({
    key: p.key,
    verdict:
      p.final === 'ok'
        ? 'ok'
        : p.final === 'polluting'
        ? (p.relay && p.relay.verdict) || 'polluting'
        : p.final === 'dead'
        ? (p.relay ? p.relay.verdict : p.primary.verdict)
        : // unknown：保留具体原因（timeout / network / ratelimited），
          // 不要一律压成 'network' —— 限流和连不上要能区分开排查
          (p.relay && p.relay.verdict) || (p.primary && p.primary.verdict) || 'network',
    note: p.relay ? p.relay.note : p.primary.note,
  }))

  const applied = applyProbeResults(registry.sources, results, date, {
    confirmedDead: deadKeys,
  })

  if (applied.purged.length) {
    log(`\n剔除 ${applied.purged.length} 个源（连续失败满 ${PURGE_THRESHOLD} 天）:`)
    applied.purged.forEach((p) => log(`  - ${p.name} (${p.key}) ${p.lastVerdict}`))
  }
  if (applied.polluting.length) {
    log(`\n移出订阅 ${applied.polluting.length} 个源（搜索不可用，源本身不删）:`)
    applied.polluting.forEach((p) => {
      const why =
        p.reason === 'polluting'
          ? '忽略搜索词'
          : p.reason === 'unsearchable'
          ? '搜不到内容'
          : p.reason === 'listonly'
          ? '搜索接口不通'
          : p.reason || '搜索不可用'
      log(`  ~ ${p.name} (${p.key})  ${why}`)
    })
    log('  源站恢复搜索后会回到 active，自动重新出现在订阅里')
  }
  if (applied.depolluted.length) {
    log(`\n污染恢复 ${applied.depolluted.length} 个源:`)
    applied.depolluted.forEach((p) => log(`  + ${p.name} (${p.key})`))
  }
  if (applied.recovered.length) log(`\n恢复 ${applied.recovered.length} 个源`)
  if (applied.rateLimited && applied.rateLimited.length) {
    log(`\n被源站限流 ${applied.rateLimited.length} 个（429，不计入剔除，状态保持不变）:`)
    applied.rateLimited.slice(0, 10).forEach((r) => log(`  ~ ${r.name} (${r.key})`))
  }
  if (applied.degraded.length) {
    log(`\n观察中 ${applied.degraded.length} 个:`)
    applied.degraded
      .sort((a, b) => b.failStreak - a.failStreak)
      .slice(0, 10)
      .forEach((d) => log(`  - ${d.name} 连续 ${d.failStreak}/${PURGE_THRESHOLD} 天`))
  }

  // ---- 备源池 ----
  let nextPool = pool
  if (pool.length > 0) {
    log(`\n备源池体检: ${pool.length} 个`)
    const poolProbes = await probeAll(
      pool.slice(0, 30).map((p) => ({ key: p.key, api: p.api })),
      {
        concurrency: 6,
        timeoutMs: 15000,
        retries: NO_RETRY ? 0 : 1,
        relayUrl: RELAY_URL,
        relayToken: RELAY_TOKEN,
        relayRetries: NO_RETRY ? 0 : 1,
      }
    )
    const poolResults = poolProbes.map((r) => ({
      key: r.key,
      // 只有 final==='ok'（列表+搜索都过）才算合格候选。
      // polluting 一律不进池——补进来只会重蹈覆辙。
      verdict: r.final === 'ok' ? 'ok' : r.final === 'dead' ? 'http' : 'network',
    }))
    nextPool = prunePool(pool, poolResults, date)
    if (nextPool.length !== pool.length) log(`  淘汰 ${pool.length - nextPool.length} 个`)
  }

  // ---- 补位 ----
  // 补位槽位 = 被移出订阅的数量（剔除 + 搜索不可用）。
  // 这两类都让订阅少了源，池子里有合格候选就补上，避免源数持续下降。
  let finalSources = applied.sources
  let promoted = []
  const vacancies = applied.purged.length + applied.polluting.length

  if (vacancies > 0) {
    const promo = promoteFromPool(finalSources, nextPool, date, { slots: vacancies })
    finalSources = promo.sources
    nextPool = promo.pool
    promoted = promo.promoted
    if (promoted.length) {
      log(`\n从备源池补位 ${promoted.length} 个（空缺 ${vacancies}）:`)
      promoted.forEach((p) => log(`  + ${p.name} (${p.key}) → ${p.tier} 档`))
    } else {
      log('\n有剔除但池子里没有合格候选，保持空缺')
    }
  }

  // ---- 生成订阅 ----
  log('')
  const subs = {}
  for (const tier of TIERS) {
    const cfg = renderTier(finalSources, tier, {
      relayBase: RELAY_URL,
      relayToken: RELAY_TOKEN,
    })

    // 护栏：确保订阅里每个 api 都走了中转
    if (RELAY_URL) {
      const issues = validateSubscription(cfg, RELAY_URL)
      if (issues.length) {
        console.error(`\n订阅 ${tier} 校验失败:`)
        issues.slice(0, 5).forEach((i) => console.error('  - ' + i))
        process.exit(1)
      }
    }

    subs[tier] = cfg
    const adultCount = cfg.sites.filter((s) => /🔞/.test(s.name || '')).length
    log(
      `  订阅 ${tier.padEnd(6)} ${String(cfg.sites.length).padStart(3)} 源` +
        (tier === 'lite' ? '  (无成人)' : `  (含成人 ${adultCount})`)
    )
  }

  // 展示一个改写后的样例，方便人工确认
  if (RELAY_URL && subs.full.sites.length > 0) {
    const sample = subs.full.sites[0]
    log(`\n  改写样例:`)
    log(`    ${sample.key}`)
    log(`    →  ${sample.api.slice(0, 120)}${sample.api.length > 120 ? '...' : ''}`)
  }

  // ---- 汇总 ----
  const pollutingCount = finalSources.filter((s) => s.status === 'polluting').length

  const summary = {
    date,
    ok: okCount,
    fail: live.length - okCount,
    confirmedDead: deadKeys.size,
    unknown: unknownCount,
    /**
     * 直连不通、但经中转可用的源数 —— 即「中转救回来的源」。
     *
     * 2026-12-11 审计：这个字段原名 relayUsable，字面意思是「中转可用数」，
     * 但存的其实是 directOnly（仅直连失败的那部分）。历史值全是 0,0,0,0,0,2，
     * 按字面理解会误以为「中转几乎不可用」，实际是「中转救回来的很少」。
     * 改名 relayRescued 消除歧义。
     */
    relayRescued: directOnly,
    purged: applied.purged.length,
    promoted: promoted.length,
    recovered: applied.recovered.length,
    degraded: applied.degraded.length,
    polluting: pollutingCount,
    depolluted: applied.depolluted.length,
    poolSize: nextPool.length,
    tierCounts: Object.fromEntries(TIERS.map((t) => [t, subs[t].sites.length])),
    relayEnabled: !!RELAY_URL,
    judgedBy: RELAY_URL ? 'relay' : 'direct',
    at: new Date().toISOString(),
  }

  /**
   * 同一天重跑不应该产生无意义的 diff。
   * 保留原有记录的 at 时间戳，只有数字真的变了才更新。
   */
  const prev = report.find((r) => r.date === date)
  const sameNumbers =
    prev &&
    prev.ok === summary.ok &&
    prev.fail === summary.fail &&
    prev.purged === summary.purged &&
    prev.promoted === summary.promoted &&
    prev.degraded === summary.degraded &&
    prev.unknown === summary.unknown &&
    prev.polluting === summary.polluting

  if (sameNumbers) {
    summary.at = prev.at
  }

  const nextReport = [...report.filter((r) => r.date !== date), summary]
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-90)

  if (DRY_RUN) {
    log('\n[dry-run] 不写文件')
    log(JSON.stringify(summary, null, 2))
    return summary
  }

  await writeJSON(path.join(STATE_DIR, 'registry.json'), {
    updatedAt: new Date().toISOString(),
    template: registry.template,
    sources: finalSources,
  })
  await writeJSON(path.join(STATE_DIR, 'pool.json'), nextPool)
  await writeJSON(path.join(STATE_DIR, 'report.json'), nextReport)
  await writeJSON(path.join(STATE_DIR, 'last-run.json'), {
    summary,
    purged: applied.purged,
    promoted,
    polluting: finalSources
      .filter((s) => s.status === 'polluting')
      .map((s) => ({
        key: s.key,
        name: s.name,
        since: s.pollutingSince,
        reason: s.pollutingReason || 'polluting',
        note: s.lastNote,
      })),
    depolluted: applied.depolluted,
    unknownKeys: probes.filter((r) => r.final === 'unknown').map((r) => r.key),
  })

  for (const tier of TIERS) {
    await writeJSON(path.join(SUB_DIR, `${tier}.json`), subs[tier])
  }

  log(`\n已写入 state/ 与 subscription/`)
  log(`完成：可用 ${okCount}/${live.length}，剔除 ${summary.purged}，补位 ${summary.promoted}`)

  if (process.env.GITHUB_OUTPUT) {
    const fsSync = await import('node:fs')
    fsSync.appendFileSync(
      process.env.GITHUB_OUTPUT,
      [
        `ok=${summary.ok}`,
        `fail=${summary.fail}`,
        `purged=${summary.purged}`,
        `promoted=${summary.promoted}`,
        `unknown=${summary.unknown}`,
        `pool=${summary.poolSize}`,
        '',
      ].join('\n')
    )
  }

  return summary
}

main().catch((e) => {
  console.error('\n致命错误:', e.message)
  console.error(e.stack)
  process.exit(1)
})

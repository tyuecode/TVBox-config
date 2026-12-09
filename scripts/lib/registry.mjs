/**
 * 源登记表与状态机
 *
 * 状态流转：
 *   active   ──体检失败──> degraded ──连续7天失败──> purged（进墓园）
 *      ^                       │
 *      └────── 体检恢复 ────────┘
 *
 *   active   ──忽略搜索词──> polluting ──恢复──> active
 *
 * 设计要点：
 *   - degraded 期间源**仍留在订阅里**。单日抖动不该立刻让用户丢源。
 *   - purged 进墓园保留记录，不删除。便于排查，也避免反复重新发现同一个死源。
 *   - 补位：剔除后从备源池挑体检通过的补进来。池子空了就留空缺，不硬凑。
 *   - polluting 是独立状态，**不参与 7 天剔除计时**，也不删源。
 *     这类源本身活着、列表正常，只是忽略搜索词。源站修好了能自动回 active。
 *
 * 状态存在 state/registry.json，由 Action 每日 commit 回仓库。
 * 这样每次变更都有 git diff 可查，也能随时 revert。
 */

import { isHealthy, isConfirmedDead, isUnreachable, isSearchBroken, isRateLimited, VERDICT } from './health.mjs'

/** 连续失败多少天触发剔除。可按需调整 */
export const PURGE_THRESHOLD = 7

/** 连续多少轮体检不可用，就把备源池候选淘汰出池 */
export const POOL_PRUNE_STREAK = 14

export const STATUS = {
  ACTIVE: 'active',
  DEGRADED: 'degraded',
  PURGED: 'purged',
  POLLUTING: 'polluting',
}

/** 今天（UTC+8）的 YYYY-MM-DD */
export function today() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

/**
 * 把一次体检结果应用到登记表上。
 *
 * ===== 双重确认机制 =====
 * 每个源的判定分三种：
 *   1. 可用          → 清零，状态 active
 *   2. 确认已死       → failStreak + 1（源站自己说不好使）
 *   3. 连不上（超时） → **不计入 failStreak**，只记 unreachableSince
 *
 * 第 3 种如果连续多天出现，需要换出口复核（见 scripts/verify-unreachable.mjs）。
 * 复核也确认不通，才通过 confirmDead() 手动/自动计入失败。
 *
 * 为什么要这样：体检跑在什么网络上，决定了哪些源「看起来」能用。
 * 2026-12-04 实测本机与 Cloudflare 出口相差 23 个源。若按「连不上=死」
 * 处理，这 23 个健康源会在第 7 天被集体误杀。
 *
 * @param {Array} sources
 * @param {Array} results       本轮体检结果
 * @param {string} date
 * @param {object} opts
 * @param {Set<string>} [opts.confirmedDead]  经过交叉复核确认死亡的 key
 */
export function applyProbeResults(sources, results, date, opts = {}) {
  const byKey = new Map(results.map((r) => [r.key, r]))
  const confirmedDead = opts.confirmedDead || new Set()
  const purged = []
  const recovered = []
  const degraded = []
  const unreachable = []
  const polluting = []
  const depolluted = []
  const rateLimited = []

  const next = sources.map((src) => {
    const r = byKey.get(src.key)
    if (!r) return src // 本轮没测到，原样保留

    const s = { ...src }

    /**
     * 幂等保护：同一天重复体检不重复计数。
     *
     * 没有这道闸的话，Actions 手动重跑一次就会让 failStreak 多跳一天，
     * 「连续 7 天」实际会变成 3.5 天就剔除——把抖动源误杀。
     *
     * 判定依据是 lastCheck 是否已经是今天。
     */
    const alreadyCheckedToday = s.lastCheck === date

    s.lastCheck = date
    s.lastVerdict = r.verdict
    s.lastNote = r.note || ''

    // ---- 0. 搜索不可用：污染 / 搜不到 / 搜索接口不通 ----
    // 独立状态，不参与 7 天剔除计时，也不删源。
    // 这类源本身活着、列表正常，但用户搜索时什么都得不到。
    // 从订阅里过滤掉，等源站修好（verdict 回到 OK）自动恢复。
    if (isSearchBroken(r.verdict)) {
      if (s.status !== STATUS.PURGED) {
        if (s.status !== STATUS.POLLUTING) {
          polluting.push({
            key: s.key,
            name: s.name,
            reason: r.verdict,
            note: r.note || '',
          })
        }
        s.status = STATUS.POLLUTING
      }
      s.pollutingSince = s.pollutingSince || date
      s.pollutingReason = r.verdict
      s.failStreak = 0 // 不是失效，清零避免之后误剔除
      s.unreachableStreak = 0
      // 保留 lastOk：它确实能返回内容，只是搜索不可信
      return s
    }

    // ---- 1. 可用 ----
    if (isHealthy(r.verdict)) {
      if (s.status === STATUS.DEGRADED) recovered.push(s.key)
      if (s.status === STATUS.POLLUTING) {
        depolluted.push({ key: s.key, name: s.name })
        delete s.pollutingSince
      }
      if (s.status !== STATUS.PURGED) s.status = STATUS.ACTIVE
      s.failStreak = 0
      s.unreachableStreak = 0
      s.lastOk = date
      s.lastNote = ''
      return s
    }

    // ---- 2a. 被限流（429）：什么都不改，连 unreachableStreak 都不涨 ----
    // 这是我们探得太频繁导致的，与源站健康状况无关。
    // 记进 unreachableStreak 会让源被降级成 degraded，
    // 而它其实好好的 —— 同一天的其它源体检才是真实信号。
    if (isRateLimited(r.verdict)) {
      rateLimited.push({ key: s.key, name: s.name })
      return s
    }

    // ---- 2b. 连不上：记账但不计入剔除天数 ----
    if (isUnreachable(r.verdict)) {
      if (!alreadyCheckedToday) {
        s.unreachableStreak = (s.unreachableStreak || 0) + 1
        if (confirmedDead.has(s.key)) {
          s.failStreak = (s.failStreak || 0) + 1
        }
      }

      if (!confirmedDead.has(s.key)) {
        if ((s.unreachableStreak || 0) >= 3) {
          unreachable.push({
            key: s.key,
            name: s.name,
            api: s.api,
            days: s.unreachableStreak,
          })
        }
        if (s.status === STATUS.ACTIVE && (s.unreachableStreak || 0) >= 3) {
          s.status = STATUS.DEGRADED
        }
        return s
      }
    } else {
      // ---- 3. 确认已死 ----
      if (!alreadyCheckedToday) {
        s.failStreak = (s.failStreak || 0) + 1
      }
      s.unreachableStreak = 0
    }

    // ---- 剔除判定 ----
    if (s.status !== STATUS.PURGED) {
      if (s.failStreak >= PURGE_THRESHOLD) {
        s.status = STATUS.PURGED
        s.purgedAt = date
        purged.push({
          key: s.key,
          name: s.name,
          failStreak: s.failStreak,
          lastVerdict: r.verdict,
        })
      } else {
        s.status = STATUS.DEGRADED
        degraded.push({ key: s.key, name: s.name, failStreak: s.failStreak })
      }
    }

    return s
  })

  return { sources: next, purged, recovered, degraded, unreachable, polluting, depolluted, rateLimited }
}

/**
 * 从备源池补位。
 *
 * 规则：体检通过 && 不在登记表里 && 至少覆盖一个当前有缺口的档位。
 *
 * ===== 补多少个？=====
 * 补位数量 ≤ 本轮剔除数量。剔除 1 个源只补 1 个，不能因为它在 3 个档位里
 * 就补 3 个——那样源总数会凭空膨胀。
 *
 * 优先补到缺口最大的档位：先算每档的当前数量，跟剔除前比，缺得多的先补。
 *
 * @param {Array} sources   当前登记表（已剔除）
 * @param {Array} pool      备源池
 * @param {string} date
 * @param {object} opts
 * @param {number} opts.slots  可补位数量上限，默认 1
 */
export function promoteFromPool(sources, pool, date, opts = {}) {
  const slots = Math.max(0, opts.slots ?? 1)

  if (!pool || pool.length === 0 || slots === 0) {
    return { sources, pool: pool || [], promoted: [] }
  }

  const activeKeys = new Set(
    sources.filter((s) => s.status !== STATUS.PURGED).map((s) => s.key)
  )

  const candidates = pool
    .filter((p) => p.healthOk === true && !activeKeys.has(p.key))
    .sort((a, b) => String(b.lastOk || '').localeCompare(String(a.lastOk || '')))

  if (candidates.length === 0) return { sources, pool, promoted: [] }

  // 每档当前源数
  const tierLoad = {}
  for (const t of ['lite', 'adult', 'full']) {
    tierLoad[t] = sources.filter(
      (s) => s.status !== STATUS.PURGED && (s.tiers || []).includes(t)
    ).length
  }

  const promoted = []
  const usedKeys = new Set()
  let remaining = slots

  /**
   * 按「档位源数少的先补」排序，保证小档位不被饿死。
   *
   * 每档补一个后如果还有名额，会再轮询一遍——之前的实现每档只补 1 个，
   * 一次移出 7 个源却只补 3 个（三个档位各 1），源数会持续下滑。
   * 池子里的候选可能是 ['lite','adult','full'] 全档覆盖的，
   * 同一条源补进 lite 后，adult/full 也自动获得了它（三档是包含关系），
   * 所以这里按档位补位就够了，不必重复添加同一个 key。
   */
  const tierOrder = ['lite', 'adult', 'full'].sort((a, b) => tierLoad[a] - tierLoad[b])

  let progress = true
  while (remaining > 0 && progress) {
    progress = false
    for (const tier of tierOrder) {
      if (remaining <= 0) break
      const cand = candidates.find(
        (c) => !usedKeys.has(c.key) && (c.tiers || []).includes(tier)
      )
      if (!cand) continue
      usedKeys.add(cand.key)
      promoted.push({ key: cand.key, name: cand.name, tier, source: cand.source || 'pool' })
      remaining--
      progress = true
    }
  }

  if (promoted.length === 0) return { sources, pool, promoted: [] }

  const promotedSet = new Set(promoted.map((p) => p.key))
  const nextSources = [
    ...sources,
    ...candidates
      .filter((c) => promotedSet.has(c.key))
      .map((c) => ({
        key: c.key,
        name: c.name,
        api: c.api,
        isAdult: !!c.isAdult,
        tiers: c.tiers || ['full'],
        status: STATUS.ACTIVE,
        failStreak: 0,
        addedAt: date,
        lastOk: date,
        lastCheck: date,
        lastVerdict: VERDICT.OK,
        source: c.source || 'pool',
        site: c.site || {
          key: c.key,
          name: c.name,
          type: 1,
          api: c.api,
          searchable: 1,
          quickSearch: 1,
          filterable: 1,
          changeable: 1,
        },
      })),
  ]

  const nextPool = pool.filter((p) => !promotedSet.has(p.key))
  return { sources: nextSources, pool: nextPool, promoted }
}

/**
 * 备源池淘汰：连续多轮不可用的候选出池，避免池子无限膨胀。
 */
export function prunePool(pool, results, date) {
  const byKey = new Map(results.map((r) => [r.key, r]))

  return pool.filter((p) => {
    const r = byKey.get(p.key)
    if (!r) return true // 本轮没测到，保留

    const next = { ...p }
    if (isHealthy(r.verdict)) {
      next.healthOk = true
      next.lastOk = date
      next.failStreak = 0
    } else {
      next.healthOk = false
      next.failStreak = (next.failStreak || 0) + 1
    }
    Object.assign(p, next)
    return (next.failStreak || 0) < POOL_PRUNE_STREAK
  })
}

/**
 * 注册表完整性检查，用于部署/提交前的自检。
 */
export function validateRegistry(sources) {
  const problems = []
  const seen = new Set()

  for (const s of sources) {
    if (!s.key) problems.push('源缺少 key')
    if (seen.has(s.key)) problems.push(`key 重复: ${s.key}`)
    seen.add(s.key)

    if (!s.api || !/^https?:\/\//.test(s.api)) {
      problems.push(`key=${s.key} api 非法: ${s.api}`)
    }
    if (!Array.isArray(s.tiers) || s.tiers.length === 0) {
      problems.push(`key=${s.key} 缺少 tiers`)
    }
    if (!Object.values(STATUS).includes(s.status)) {
      problems.push(`key=${s.key} 状态非法: ${s.status}`)
    }
    if (s.isAdult && (s.tiers || []).includes('lite')) {
      problems.push(`key=${s.key} 成人源出现在 lite 档`)
    }
  }

  return problems
}


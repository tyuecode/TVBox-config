/**
 * 订阅生成 — 把登记表渲染成 TVBox 可消费的配置
 *
 * ===== 方案 A 的核心 =====
 * 每个源的 api 都要改写成中转地址：
 *
 *   原始:  https://xiaojizy.live/api.php/provide/vod
 *   改写:  https://你的域名/?url=https%3A%2F%2Fxiaojizy.live%2Fapi.php%2Fprovide%2Fvod
 *
 * 为什么必须改写：
 *   体检判定的口径是「Worker 能否取到数据」，因为那是用户的实际路径。
 *   实测 71 个源里，Actions 直连只能通 44 个，经 Worker 能通 61 个。
 *   如果订阅里放直连地址，那 17 个被救回来的源在 TVBox 里依然搜不出东西——
 *   体检说健康，用起来是坏的。
 *
 * 代价：所有源流量走你的 Cloudflare 额度（免费 10 万请求/天）。
 * 一次搜索 ≈ 源数 次请求，个人用绰绰有余，但订阅地址不能公开。
 */

import { isSubscribable } from './registry.mjs'

/**
 * 三档共享的模板段
 *
 * ===== 关于 spider ====
 * 原配置带的 spider 是：
 *   https://cdn.gitcode.net/qq_26898231/TVBox/-/raw/main/JAR/XC.jar;md5;...
 * 实测（2026-12-04）：cdn.gitcode.net 已 NXDOMAIN，域名不存在。
 * TVBox 启动时无条件尝试下载该 JAR，失败即弹「网络错误 jar load err」。
 *
 * 为什么不直接删字段而是整段移除：
 *   spider 是 JAR 插件包，只服务 type=3/4（Spider 插件站）的源。
 *   本项目的 71 个源全部是 type=1（CMS 采集接口），取数走 HTTP，
 *   根本不经过 JAR —— 也就是说这个字段从头到尾没被用上，只制造报错。
 *
 *   实测过 gitcode.com 上的同名路径，返回的是 HTML 页面不是 JAR
 *   （前 4 字节 3C 21 44 4F = "<!DO"，JAR 应为 50 4B 03 04），
 *   所以改域名也救不回来。
 *
 *   部分 TVBox 分支对「spider 存在但为空串」会尝试下载 ""，
 *   因此采取整个键移除，而不是置空。
 *
 * 将来若真要接入 Spider 站，在这里加回 spider 并确保地址可用。
 */
export const SHARED_TEMPLATE = {
  lives: [
    {
      name: 'Summer-TV同款直播(iptv-api每日更新)',
      type: 0,
      url: 'https://raw.githubusercontent.com/10000ge10000/iptv-api/refs/heads/master/output/user_result.m3u',
      epg: 'https://epg.112114.eu.org/?ch={name}&date={date}',
    },
    {
      name: '公开IPTV源IPv4(txt)',
      type: 0,
      url: 'https://live.zbds.top/tv/iptv4.txt',
      epg: 'https://epg.112114.eu.org/?ch={name}&date={date}',
    },
  ],
  parses: [
    { name: '极速解析', type: 0, url: 'https://jx.xmflv.com/?url=', ext: { flag: ['all'] } },
    { name: 'Json并发', type: 2, url: 'Parallel' },
  ],
  flags: ['youku', 'qq', 'iqiyi', 'qiyi', 'letv', 'sohu', 'mgtv'],
}

export const TIERS = ['lite', 'adult', 'full']

/** lite 档永远不允许成人源——即使登记表数据出错也不会泄漏 */
export function allowedInTier(src, tier) {
  if (tier === 'lite' && src.isAdult) return false
  return (src.tiers || []).includes(tier)
}

/**
 * 把源地址改写成中转地址。
 *
 * 注意令牌放在**路径**里而不是 query：
 *   https://域名/<token>/?url=<encoded>
 * 因为订阅里的 api 会被 TVBox 追加 ?ac=videolist&wd=xxx，
 * 如果令牌也在 query 会拼成畸形串。
 */
export function buildRelayUrl(relayBase, token, api) {
  const base = String(relayBase || '').replace(/\/+$/, '')
  const path = token ? `/${token}` : ''
  return `${base}${path}/?url=${encodeURIComponent(api)}`
}

/**
 * 这个源能不能出现在订阅里。
 *
 * 定义已收拢到 registry.mjs（状态语义归它管），这里重新导出，
 * 避免两边各写一份导致口径分叉——2026-12-11 审计就是因为
 * 补位那边自己写了一遍 `status !== PURGED`，漏掉 polluting，
 * 造成 tierLoad 与实际订阅数不一致。
 */
export { isSubscribable }

/**
 * 把登记表里的一条源，合成 TVBox 的 site 对象。
 *
 * ===== 为什么不把 site 存在 registry 里 =====
 *
 * 2026-12-11 审计：registry 里 86/86 条都带着完整 site 对象，
 * 而 site.key/name/api 与顶层同名字段**逐字重复**，
 * type/searchable/quickSearch/filterable/changeable 则全部是固定值 1。
 * 也就是说除了 ext，整个 site 都能从顶层字段推导出来，白占体积
 * （registry.json 66KB，其中约 1/4 是这种重复）。
 *
 * 现在只存真正独有的 ext（51 条有，其中 19 条的 host 与 api 不同，推不出来），
 * site 在渲染时现拼。这样 registry 更小、git diff 更干净。
 *
 * 兼容旧数据：如果记录里还带完整的 s.site（旧格式），优先用它的 ext，
 * 其余字段仍然以顶层为准 —— 保证老 registry 不用迁移也能正常渲染。
 */
export function buildSite(src) {
  const site = {
    key: src.key,
    name: src.name,
    type: 1,
    api: src.api,
    searchable: 1,
    quickSearch: 1,
    filterable: 1,
    changeable: 1,
  }

  // ext 是唯一无法从顶层推导的字段（如 api.ffzyapi.com 配 ext=ffzy5.tv）
  const ext = src.ext ?? (src.site && src.site.ext)
  if (ext) site.ext = ext

  return site
}

/**
 * 生成某一档的 TVBox 配置。
 *
 * @param {Array} sources  登记表
 * @param {string} tier    lite | adult | full
 * @param {object} opts
 * @param {string} [opts.relayBase]   中转地址，如 https://tyue.cc.cd
 * @param {string} [opts.relayToken]  中转令牌
 * @returns {object} TVBox 配置
 */
export function renderTier(sources, tier, opts = {}) {
  const { relayBase, relayToken } = opts

  const sites = sources
    .filter(isSubscribable)
    .filter((s) => allowedInTier(s, tier))
    .map((s) => {
      const site = buildSite(s)

      // 方案 A：改写成中转地址
      if (relayBase) {
        site.api = buildRelayUrl(relayBase, relayToken, site.api)
      }

      return site
    })

  // 直播源也套中转。
  // raw.githubusercontent.com 在国内是间歇可用（实测 5 次里 2 次通、3 次超时），
  // 不套中转的话直播列表会随机加载失败。
  const lives = SHARED_TEMPLATE.lives.map((l) => {
    if (!relayBase || !l.url) return l
    return { ...l, url: buildRelayUrl(relayBase, relayToken, l.url) }
  })

  const out = {
    sites,
    lives,
    parses: SHARED_TEMPLATE.parses,
    flags: SHARED_TEMPLATE.flags,
  }

  return out
}

/**
 * 校验生成的订阅：所有 api 必须指向中转地址。
 * 这是防止「体检口径 ≠ 使用口径」再次发生的护栏。
 */
export function validateSubscription(cfg, relayBase) {
  const problems = []
  const base = String(relayBase || '').replace(/\/+$/, '')

  for (const s of cfg.sites || []) {
    if (!base) break
    if (!String(s.api).startsWith(base)) {
      problems.push(`源 ${s.key} 的 api 未走中转: ${s.api}`)
    }
    if (!String(s.api).includes('?url=')) {
      problems.push(`源 ${s.key} 的 api 缺少 url 参数: ${s.api}`)
    }
  }
  return problems
}

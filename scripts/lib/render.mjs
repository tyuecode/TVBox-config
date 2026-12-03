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

/** 三档共享的模板段，必须原样保留 */
export const SHARED_TEMPLATE = {
  spider:
    'https://cdn.gitcode.net/qq_26898231/TVBox/-/raw/main/JAR/XC.jar;md5;e53eb37c4dc3dce1c8ee0c996ca3a024',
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
    .filter((s) => s.status !== 'purged') // 墓园里的永不出现在订阅
    .filter((s) => allowedInTier(s, tier))
    .map((s) => {
      const site = { ...(s.site || {}) }
      if (!site.api) {
        site.key = s.key
        site.name = s.name
        site.type = 1
        site.api = s.api
        site.searchable = 1
        site.quickSearch = 1
        site.filterable = 1
        site.changeable = 1
      }

      // 方案 A：改写成中转地址
      if (relayBase) {
        const original = site.api || s.api
        site.api = buildRelayUrl(relayBase, relayToken, original)
        // ext 是给网页兜底用的，不走中转
        if (site.ext) site.ext = site.ext
      }

      return site
    })

  return {
    spider: SHARED_TEMPLATE.spider,
    sites,
    lives: SHARED_TEMPLATE.lives,
    parses: SHARED_TEMPLATE.parses,
    flags: SHARED_TEMPLATE.flags,
  }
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

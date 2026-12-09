#!/usr/bin/env node
/**
 * 诊断脚本 —— 一条命令查清 Worker 的健康状况。
 *
 * 用途：daily-check 推送失败、或 TVBox 里订阅表现异常时跑这个。
 *
 * 本地：
 *   $env:ADMIN_TOKEN="xxx"; node scripts/diagnose.mjs
 *   node scripts/diagnose.mjs          # 不查令牌，只查端点和 KV
 *
 * Actions：见 .github/workflows/diagnose.yml
 *
 * 检查项：
 *   1. Worker 版本（是不是最新代码）
 *   2. 各端点可达性
 *   3. 令牌指纹一致性（不泄露明文）
 *   4. KV 内容完整性
 */

import { loadRelayConfig } from './lib/config.mjs'

const TIERS = ['lite', 'adult', 'full']

/**
 * 单次请求超时。
 *
 * 实测国内直连 Cloudflare LAX 时，TLS 握手偶发要 3~19 秒，
 * 甚至直接 reset。所以诊断脚本必须重试，否则会把网络抖动
 * 误报成 Worker 故障——第一版没重试，就出现过
 * 「/version 超时但 /sub 正常」这种自相矛盾的输出。
 */
const TIMEOUT = 20000

/** 每个端点最多试几次 */
const RETRIES = 3

let relayBase = ''
let problems = 0

function ok(msg) {
  console.log(`  ✓ ${msg}`)
}
function bad(msg, hint) {
  problems++
  console.log(`  ✗ ${msg}`)
  if (hint) console.log(`    → ${hint}`)
}
function info(msg) {
  console.log(`    ${msg}`)
}

/**
 * 带重试的请求。
 *
 * 只有"连不上"类的错误才重试（超时 / reset / DNS），
 * HTTP 4xx/5xx 是服务端明确响应，不重试。
 */
async function fetchWithTimeout(url, opts = {}) {
  let last = null

  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    const t0 = Date.now()
    try {
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(TIMEOUT) })
      const text = await res.text()
      return { status: res.status, text, ms: Date.now() - t0, error: null, attempts: attempt }
    } catch (e) {
      const code = e.cause?.code || e.name
      last = { status: -1, text: '', ms: Date.now() - t0, error: code || e.message, attempts: attempt }
      // 还有机会就等一会儿再来
      if (attempt < RETRIES) await new Promise((r) => setTimeout(r, 1500))
    }
  }

  return last
}

async function sha256_12(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 12)
}

async function main() {
  const cfg = await loadRelayConfig()
  relayBase = cfg.relayBase
  const token = (process.env.ADMIN_TOKEN || '').trim()

  console.log(`\n=== TVBox Mesh 诊断 ===`)
  console.log(`Worker: ${relayBase || '（未配置）'}`)
  console.log(`令牌: ${token ? `已提供，长度 ${token.length}` : '未提供'}\n`)

  if (!relayBase) {
    console.error('✗ config/relay.json 没有配置 relayBase')
    process.exitCode = 1
    return
  }

  // ---- 1. 版本 ----
  console.log('[1] Worker 版本')
  const ver = await fetchWithTimeout(`${relayBase}/version`)
  if (ver.status === 200) {
    try {
      const v = JSON.parse(ver.text)
      ok(`version=${v.version}  kvOnly=${v.features?.kvOnly}`)
      if (!v.features?.kvOnly) {
        bad('Worker 不是 KV-only 版本', '重新部署 worker/src/index.js')
      }
    } catch {
      bad('version 响应不是 JSON', 'Worker 代码有问题')
    }
  } else if (ver.status === 404) {
    bad(
      'Worker 没有 /version 端点',
      '还在跑旧代码，重新粘贴部署 worker/src/index.js'
    )
  } else {
    bad(`/version 失败 (${ver.error || ver.status})`, '检查 Worker 是否正常、域名是否绑定')
  }

  // ---- 2. 健康检查 ----
  console.log('\n[2] 端点可达性')
  const health = await fetchWithTimeout(`${relayBase}/health`)
  if (health.status === 200 && health.text.trim() === 'OK') {
    ok(`/health 正常 (${health.ms}ms)`)
  } else {
    bad(`/health 异常 (${health.error || health.status})`)
  }

  // ---- 3. 令牌一致性 ----
  console.log('\n[3] 令牌')
  const who = await fetchWithTimeout(`${relayBase}/admin/whoami`)
  if (who.status === 200) {
    try {
      const info_ = JSON.parse(who.text)
      const s = info_.adminToken
      if (!s || s.configured === false) {
        bad('Worker 未设置 ADMIN_TOKEN', 'Cloudflare → Worker → Settings → Variables 添加')
      } else if (token) {
        const localHash = await sha256_12(token)
        if (localHash === s.sha256_12) {
          ok(`两边一致 (sha256_12=${localHash})`)
        } else {
          bad(
            `不一致：本地 ${localHash} / Worker ${s.sha256_12}`,
            '把 GitHub Secret 的 ADMIN_TOKEN 改成与 Worker 相同的值'
          )
          info(`本地: 长度 ${token.length} 首 ${token.slice(0, 2)} 末 ${token.slice(-2)}`)
          info(`Worker: 长度 ${s.length} 首 ${s.head} 末 ${s.tail}`)
        }
      } else {
        ok(`Worker 已配置 (长度 ${s.length})，未提供本地令牌无法比对`)
      }
      info(`KV 绑定: ${info_.kvBound ? '已绑定' : '未绑定'}`)
      if (!info_.kvBound) {
        bad('Worker 没有 KV 绑定', 'Cloudflare → Worker → Settings → Bindings 加 KV')
      }
    } catch {
      bad('whoami 响应不是 JSON')
    }
  } else {
    bad(`/admin/whoami 失败 (${who.error || who.status})`, 'Worker 可能是旧代码')
  }

  // ---- 4. KV 内容 ----
  console.log('\n[4] 订阅内容')
  for (const tier of TIERS) {
    const r = await fetchWithTimeout(`${relayBase}/sub/${tier}.json?t=${Date.now()}`)
    if (r.status === 200) {
      try {
        const j = JSON.parse(r.text)
        const sites = j.sites?.length || 0
        const complete = Array.isArray(j.lives) && Array.isArray(j.parses) && sites > 0
        if (complete) {
          ok(`${tier.padEnd(6)} ${String(sites).padStart(3)} 源  ${String(r.text.length).padStart(6)} 字节  ${r.ms}ms`)
        } else {
          bad(`${tier} 内容不完整 (sites=${sites}, lives=${j.lives?.length})`)
        }
      } catch {
        bad(`${tier} 不是合法 JSON (${r.text.length} 字节)`)
      }
    } else if (r.status === 503) {
      let hint = ''
      try {
        hint = JSON.parse(r.text).hint || ''
      } catch {}
      bad(`${tier} KV 里没有数据`, hint || '跑一次 daily-check 推送')
    } else {
      bad(`${tier} 请求失败 (${r.error || r.status})`)
    }
  }

  // ---- 5. 中转 ----
  console.log('\n[5] 中转')
  const probeTarget = 'https://cj.lziapi.com/api.php/provide/vod/'
  const proxied = await fetchWithTimeout(
    `${relayBase}/?url=${encodeURIComponent(probeTarget)}`
  )
  if (proxied.status === 200 && proxied.text.trim().startsWith('{')) {
    try {
      const j = JSON.parse(proxied.text)
      ok(`中转正常，返回 ${j.list?.length || 0} 条 (${proxied.ms}ms)`)
    } catch {
      ok(`中转返回内容 (${proxied.ms}ms)`)
    }
  } else {
    bad(`中转失败 (${proxied.error || proxied.status})`, '可能是源站不可用，换个源试试')
  }

  // ---- 汇总 ----
  console.log('\n' + '='.repeat(50))
  if (problems === 0) {
    console.log('全部正常 ✓')
  } else {
    console.log(`发现 ${problems} 个问题，见上方 ✗ 标注`)
    process.exitCode = 1
  }
}

main().catch((e) => {
  console.error('诊断脚本自身出错:', e.message)
  process.exitCode = 1
})

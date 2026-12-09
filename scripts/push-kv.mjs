#!/usr/bin/env node
/**
 * 把本地生成的订阅推送到 Cloudflare Worker 的 KV。
 *
 * 为什么需要这一步：
 *   Worker 每次请求实时回源 raw.githubusercontent.com，实测极不稳定
 *   （15 次里 8 次超过 30 秒被 Cloudflare 切断，客户端收到半截 JSON）。
 *   改成由这里主动推 KV，Worker 读 KV 是毫秒级，不依赖外网。
 *
 * 用法：
 *   node scripts/push-kv.mjs
 *
 * 环境变量（来自 config/relay.json 或环境）：
 *   WORKER_URL     Worker 地址
 *   ADMIN_TOKEN    管理令牌（与 Worker 的 ADMIN_TOKEN 一致）
 *
 * 退出码：
 *   0  成功
 *   1  失败（Actions 会因此标红，便于发现问题）
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadRelayConfig } from './lib/config.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SUB_DIR = path.join(ROOT, 'subscription')
const TIERS = ['lite', 'adult', 'full']

async function main() {
  const { relayBase } = await loadRelayConfig()

  /**
   * 必须 trim。
   *
   * GitHub Secrets 在网页里粘贴时经常带上末尾换行（尤其是从终端
   * `echo` 或 `Get-Content` 复制出来的）。Worker 端做的是
   * `(env.ADMIN_TOKEN || '').trim()`，如果这里不 trim，
   * 两边就差一个 \n，永远对不上 → 401。
   *
   * 这是踩过的坑：之前的版本没 trim，Actions 里一直 401。
   */
  const rawToken = process.env.ADMIN_TOKEN || process.env.PUSH_TOKEN || ''
  const adminToken = rawToken.trim()

  if (!relayBase) {
    console.error('✗ 未配置 Worker 地址（config/relay.json 的 relayBase）')
    return (process.exitCode = 1)
  }
  if (!adminToken) {
    console.error('✗ 未配置 ADMIN_TOKEN')
    console.error('  Actions 里加 secret ADMIN_TOKEN，值与 Worker 的 ADMIN_TOKEN 变量一致')
    console.error('  本地临时用：$env:ADMIN_TOKEN="xxx"; node scripts/push-kv.mjs')
    return (process.exitCode = 1)
  }
  // 提示：如果原值带空白，说明 Secret 里粘脏了，trim 能救但最好清理
  if (rawToken !== adminToken) {
    console.warn('⚠ ADMIN_TOKEN 含首尾空白，已自动 trim（建议去 GitHub 重新粘贴干净的值）')
  }

  // 读三档订阅
  const tiers = {}
  for (const tier of TIERS) {
    const p = path.join(SUB_DIR, `${tier}.json`)
    let cfg
    try {
      cfg = JSON.parse(await fs.readFile(p, 'utf8'))
    } catch (e) {
      console.error(`✗ 读取 ${p} 失败: ${e.message}`)
      return (process.exitCode = 1)
    }
    if (!Array.isArray(cfg.sites) || cfg.sites.length === 0) {
      console.error(`✗ ${tier} 没有 sites，拒绝推送空订阅`)
      return (process.exitCode = 1)
    }
    tiers[tier] = cfg
    console.log(`  ${tier.padEnd(6)} ${String(cfg.sites.length).padStart(3)} 源`)
  }

  // 推送
  const url = `${relayBase.replace(/\/+$/, '')}/admin/push`
  console.log(`\n推送 → ${url}`)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 30000)

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': adminToken,
      },
      body: JSON.stringify({ tiers }),
      signal: controller.signal,
    })

    const text = await res.text()

    if (!res.ok) {
      // 按状态码给出可操作的排查指引，而不是只报个数字
      const hint = explainStatus(res.status)
      console.error(`✗ 推送失败 HTTP ${res.status}  ${hint.title}`)
      if (hint.steps.length) {
        console.error('')
        hint.steps.forEach((s) => console.error('  ' + s))
      }
      console.error(`\n  服务端响应: ${text.slice(0, 200)}`)
      console.error(`  使用的 Worker: ${relayBase}`)
      console.error(`  令牌长度: ${adminToken.length}（首尾是否有多余空格？）`)

      // 401 时自动拉服务端令牌指纹做对比，省得来回猜
      if (res.status === 401) {
        await printTokenComparison(relayBase, adminToken)
      }
      return (process.exitCode = 1)
    }

    let body
    try {
      body = JSON.parse(text)
    } catch {
      console.error(`✗ 响应不是 JSON: ${text.slice(0, 200)}`)
      return (process.exitCode = 1)
    }

    if (!body.ok) {
      console.error(`✗ 推送被拒绝: ${text.slice(0, 300)}`)
      return (process.exitCode = 1)
    }

    console.log('\n✓ 推送成功')
    for (const w of body.written || []) {
      console.log(`  ${w.tier.padEnd(6)} ${w.sites} 源`)
    }
    console.log(`  at: ${body.at}`)

    // 验证：立刻读回来确认写入生效
    console.log('\n验证读回...')
    for (const tier of TIERS) {
      const vres = await fetch(`${relayBase.replace(/\/+$/, '')}/sub/${tier}.json`, {
        headers: { 'Cache-Control': 'no-cache' },
      })
      const vtext = await vres.text()
      let vok = false
      let vsites = 0
      try {
        const vj = JSON.parse(vtext)
        vok = Array.isArray(vj.sites) && Array.isArray(vj.lives)
        vsites = vj.sites?.length || 0
      } catch {
        vok = false
      }
      console.log(
        `  ${tier.padEnd(6)} ${vok ? '✓' : '✗'} ${vsites} 源` +
          (vok ? '' : `  响应长度 ${vtext.length}，可能仍是旧内容或回源失败`)
      )
      if (!vok) process.exitCode = 1
    }
  } catch (e) {
    const msg = String((e && e.message) || e)
    const cause = e && e.cause
    const code = cause && cause.code

    if (/abort/i.test(msg)) {
      console.error('✗ 推送超时（30 秒）')
      console.error('  Worker 没有响应，检查 Cloudflare Dashboard 里 Worker 是否正常')
    } else if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ECONNREFUSED') {
      console.error('✗ 连不上 Worker')
      console.error(`  地址: ${relayBase}`)
      console.error('')
      console.error('  可能原因：')
      console.error('    1. 本机网络到 Cloudflare 不稳定（换个网络或用手机热点试试）')
      console.error('    2. 域名没绑定到 Worker（Dashboard → Settings → Domains & Routes）')
      console.error('    3. Worker 被删除或暂停')
      console.error('')
      console.error('  快速自检：浏览器打开 ' + relayBase + '/health')
      console.error('  显示 OK 就说明 Worker 正常，是本机网络问题')
    } else if (code === 'ENOTFOUND') {
      console.error('✗ 域名解析失败')
      console.error(`  ${relayBase} 找不到对应 IP`)
      console.error('  检查 config/relay.json 的 relayBase 是否写错')
    } else if (code === 'ECONNRESET' || code === 'EPIPE') {
      console.error('✗ 连接被重置（ECONNRESET）')
      console.error(`  地址: ${relayBase}`)
      console.error('')
      console.error('  本机网络到 Cloudflare 的连接被中断，常见于：')
      console.error('    - 本机网络不稳定 / 有中间设备干扰 TLS')
      console.error('    - 所在网络对 Cloudflare 限速')
      console.error('')
      console.error('  换个网络（手机热点）重试，或直接在 GitHub Actions 里跑。')
      console.error('  Actions 跑的是 Azure 机房，不受本机网络影响。')
    } else {
      console.error(`✗ 推送失败: ${msg}`)
      if (cause && cause.message) console.error(`  底层错误: ${cause.message}`)
    }
    return (process.exitCode = 1)
  } finally {
    clearTimeout(timer)
  }
}

main()

/**
 * 401 时对比两边令牌指纹。
 *
 * 只比长度、首尾 2 位和 SHA-256 前 12 位，不打印明文——
 * 这样既能在日志里安全显示，又足够判断是不是同一个值。
 */
async function printTokenComparison(relayBase, localToken) {
  console.error('\n  === 令牌对比 ===')
  try {
    const localHash = (await sha256Hex(localToken)).slice(0, 12)
    console.error(
      `  本地  : 长度 ${localToken.length}  首 ${localToken.slice(0, 2)}  末 ${localToken.slice(-2)}  ${localHash}`
    )

    const res = await fetch(`${relayBase.replace(/\/+$/, '')}/admin/whoami`, {
      signal: AbortSignal.timeout(15000),
    })
    if (res.status === 404) {
      console.error('  Worker: 没有 /admin/whoami 端点（先部署最新代码）')
      return
    }
    const info = await res.json()
    const s = info.adminToken
    if (!s || s.configured === false) {
      console.error('  Worker: 根本没配 ADMIN_TOKEN')
      return
    }
    console.error(`  Worker: 长度 ${s.length}  首 ${s.head}  末 ${s.tail}  ${s.sha256_12}`)
    console.error(`  KV 绑定: ${info.kvBound ? '已绑定' : '未绑定（会导致 500）'}`)

    if (localHash === s.sha256_12) {
      console.error('  → 两边一致。401 不是令牌问题，需另查')
    } else {
      console.error('  → 两边不一致。把 GitHub 的 ADMIN_TOKEN 改成与 Worker 相同的值')
    }
  } catch (e) {
    console.error(`  （无法获取 Worker 指纹: ${e.message}）`)
  }
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * 把 HTTP 状态码翻译成「该去改哪里」。
 *
 * 之前只看 "推送失败 HTTP 401" 完全不知道要动什么，
 * 排查要来回好几轮。这里直接给操作步骤。
 */
function explainStatus(status) {
  switch (status) {
    case 401:
      return {
        title: '（令牌不一致）',
        steps: [
          'Worker 的 ADMIN_TOKEN 与 GitHub Secret 里的值对不上。',
          '',
          '去 Cloudflare Dashboard → 你的 Worker → Settings → Variables and Secrets',
          '  删掉旧的 ADMIN_TOKEN，重新 Add：Type 选 Secret，值自己定一串好记的',
          '  点 Deploy 保存',
          '',
          '再去 https://github.com/tyuecode/TVBox-config/settings/secrets/actions',
          '  把 ADMIN_TOKEN 更新成完全一样的那串',
          '',
          '注意：复制粘贴时别带上首尾空格或换行。',
        ],
      }
    case 503:
      return {
        title: '（Worker 没配 ADMIN_TOKEN）',
        steps: [
          'Worker 端根本没设置 ADMIN_TOKEN，所以拒绝一切推送。',
          '',
          'Cloudflare → 你的 Worker → Settings → Variables and Secrets',
          '  Add → Type 选 Secret → Name 填 ADMIN_TOKEN → 值随便定一串',
          '  点 Deploy',
          '',
          '然后把同一个值填到 GitHub 的 Secrets 里。',
        ],
      }
    case 400:
      return {
        title: '（推送内容被拒）',
        steps: [
          '通常是订阅内容不合法：空 sites，或档位名不对。',
          '',
          '先本地验证：node scripts/daily-check.mjs --dry-run',
          '确认 subscription/ 下三份 JSON 都有 sites 且非空。',
        ],
      }
    case 404:
      return {
        title: '（Worker 上没有 /admin/push 路由）',
        steps: [
          '说明 Worker 跑的还是旧代码，没有推送端点。',
          '',
          'Cloudflare → 你的 Worker → Edit code',
          '  全选删除，粘贴最新的 worker/src/index.js，点 Deploy',
        ],
      }
    case 500:
      return {
        title: '（Worker 没绑定 KV）',
        steps: [
          '/admin/push 要求 KV 绑定，否则无法写入。',
          '',
          'Cloudflare → Workers & Pages → KV → Create a namespace（如 tvbox-mesh-kv）',
          '然后 → 你的 Worker → Settings → Bindings → Add → KV Namespace',
          '  Variable name 填 SUB_KV，选刚建的命名空间，点 Deploy',
        ],
      }
    case 504:
      return {
        title: '（Worker 超时）',
        steps: ['Worker 处理超时，可能是 Cloudflare 侧临时问题，稍后重试。'],
      }
    default:
      return { title: '', steps: [] }
  }
}



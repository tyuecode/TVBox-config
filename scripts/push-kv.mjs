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
  const adminToken = process.env.ADMIN_TOKEN || process.env.PUSH_TOKEN || ''

  if (!relayBase) {
    console.error('✗ 未配置 Worker 地址（config/relay.json 的 relayBase）')
    process.exit(1)
  }
  if (!adminToken) {
    console.error('✗ 未配置 ADMIN_TOKEN')
    console.error('  Actions 里加 secret ADMIN_TOKEN，值与 Worker 的 ADMIN_TOKEN 变量一致')
    console.error('  本地临时用：$env:ADMIN_TOKEN="xxx"; node scripts/push-kv.mjs')
    process.exit(1)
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
      process.exit(1)
    }
    if (!Array.isArray(cfg.sites) || cfg.sites.length === 0) {
      console.error(`✗ ${tier} 没有 sites，拒绝推送空订阅`)
      process.exit(1)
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
      console.error(`✗ 推送失败 HTTP ${res.status}`)
      console.error(`  ${text.slice(0, 300)}`)
      process.exit(1)
    }

    let body
    try {
      body = JSON.parse(text)
    } catch {
      console.error(`✗ 响应不是 JSON: ${text.slice(0, 200)}`)
      process.exit(1)
    }

    if (!body.ok) {
      console.error(`✗ 推送被拒绝: ${text.slice(0, 300)}`)
      process.exit(1)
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
    console.error(`✗ ${/abort/i.test(msg) ? '推送超时' : '推送失败'}: ${msg}`)
    process.exit(1)
  } finally {
    clearTimeout(timer)
  }
}

main()

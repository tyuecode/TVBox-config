#!/usr/bin/env node
/**
 * 出口网络对比测试 — 用于判断体检该跑在哪里
 *
 * 在 GitHub Actions 的 ubuntu-latest 上跑这个脚本，
 * 与 Cloudflare、本机结果对比，确认 Actions 出口的可用率。
 *
 * 用法：node scripts/probe-exit.mjs [输出文件]
 */

import fs from 'node:fs/promises'
import { probeBatch, isHealthy } from './lib/health.mjs'

const OUT = process.argv[2] || 'exit-probe-result.json'

async function main() {
  const raw = await fs.readFile(new URL('../state/registry.json', import.meta.url), 'utf8')
  const reg = JSON.parse(raw)

  console.log(`出口探测：${reg.sources.length} 个源`)
  console.log(`运行环境: ${process.platform} / Node ${process.versions.node}`)
  console.log(`时间: ${new Date().toISOString()}\n`)

  const results = await probeBatch(reg.sources, {
    concurrency: 12,
    timeoutMs: 15000,
    retries: 2,
    retryDelayMs: 1500,
  })

  const ok = results.filter((r) => isHealthy(r.verdict))
  console.log(`\n可用 ${ok.length} / ${results.length}`)

  const byVerdict = {}
  for (const r of results) byVerdict[r.verdict] = (byVerdict[r.verdict] || 0) + 1
  console.log('判定分布:', byVerdict)

  console.log('\n不可用清单:')
  results
    .filter((r) => !isHealthy(r.verdict))
    .forEach((r) => console.log(`  ${r.key.padEnd(20)} ${r.verdict.padEnd(10)} ${r.note || ''}`))

  await fs.writeFile(
    OUT,
    JSON.stringify(
      {
        at: new Date().toISOString(),
        runtime: { platform: process.platform, node: process.versions.node },
        total: results.length,
        ok: ok.length,
        byVerdict,
        results: results.map((r) => ({
          key: r.key,
          verdict: r.verdict,
          status: r.status,
          items: r.items,
          attempts: r.attempts,
          note: r.note,
        })),
      },
      null,
      2
    ) + '\n',
    'utf8'
  )
  console.log(`\n已写入 ${OUT}`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

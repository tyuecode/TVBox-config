#!/usr/bin/env node
/**
 * 一次性迁移：把 registry.json 从「存完整 site」改成「只存 ext」，
 * 并瘦身墓园记录。
 *
 * 用法：
 *   node scripts/migrate-registry.mjs            # 写文件
 *   DRY_RUN=1 node scripts/migrate-registry.mjs  # 只看会改什么
 *
 * 幂等：已经是新格式时不做任何改动。
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REG = path.join(ROOT, 'state', 'registry.json')

const DRY_RUN = process.env.DRY_RUN === '1'

const raw = await fs.readFile(REG, 'utf8')
const data = JSON.parse(raw)

let removedSite = 0
let addedExt = 0
let slimmedGrave = 0

const next = data.sources.map((s) => {
  const out = { ...s }

  // ---- 1. 把 site.ext 提到顶层，删掉整个 site ----
  if (out.site) {
    if (out.site.ext && !out.ext) {
      out.ext = out.site.ext
      addedExt++
    }
    delete out.site
    removedSite++
  }

  // ---- 2. 瘦身墓园 ----
  if (out.status === 'purged') {
    const slim = {
      key: out.key,
      name: out.name,
      api: out.api,
      isAdult: !!out.isAdult,
      status: out.status,
      purgedAt: out.purgedAt,
      lastVerdict: out.lastVerdict,
      lastNote: out.lastNote || '',
      source: out.source || '',
    }
    slimmedGrave++
    return slim
  }

  return out
})

const before = raw.length
const after = JSON.stringify({ ...data, sources: next }, null, 2) + '\n'

console.log('=== registry 迁移 ===')
console.log(`  删除 site 对象: ${removedSite} 条`)
console.log(`  提升 ext 到顶层: ${addedExt} 条`)
console.log(`  瘦身墓园记录: ${slimmedGrave} 条`)
console.log(`  体积: ${before} → ${after.length} 字节 (${(((before - after.length) / before) * 100).toFixed(1)}% 减小)`)

if (removedSite === 0 && slimmedGrave === 0) {
  console.log('\n已经是新格式，无需迁移')
  process.exit(0)
}

if (DRY_RUN) {
  console.log('\n[dry-run] 不写文件')
} else {
  await fs.writeFile(REG, after, 'utf8')
  console.log('\n已写入 state/registry.json')
}

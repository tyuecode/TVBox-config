/**
 * 配置加载 — 中转地址与令牌
 *
 * 优先级：环境变量 > config/relay.json > 空
 *
 * 为什么中转地址可以进仓库：
 *   它本来就是公开的——订阅里每个源的 api 都带着这个地址，
 *   打开订阅 JSON 一眼就能看到。所以不需要当 secret 管理。
 *
 * 为什么令牌也支持两种来源：
 *   想完全公开就把 relayToken 留空；
 *   想限制访问就设 Worker 的 ACCESS_TOKEN，并把令牌填进 relay.json
 *   （或环境变量），效果是别人拿到订阅地址也白嫖不了你的额度。
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

/**
 * @returns {Promise<{relayBase:string, relayToken:string, source:string}>}
 */
export async function loadRelayConfig() {
  let fromFile = {}
  try {
    fromFile = JSON.parse(
      await fs.readFile(path.join(ROOT, 'config', 'relay.json'), 'utf8')
    )
  } catch {
    /* 没有配置文件就用默认值 */
  }

  const envBase = process.env.FALLBACK_URL || process.env.RELAY_URL || ''
  const envToken = process.env.FALLBACK_TOKEN || process.env.RELAY_TOKEN || ''

  const relayBase = String(envBase || fromFile.relayBase || '').replace(/\/+$/, '')
  const relayToken = String(envToken || fromFile.relayToken || '').trim()

  const source = envBase ? 'env' : fromFile.relayBase ? 'file' : 'none'

  return { relayBase, relayToken, source }
}

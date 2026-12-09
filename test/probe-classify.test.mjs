/**
 * 中转探测分类单元测试 — 不联网，用 stub 的 fetch
 * 运行：node test/probe-classify.test.mjs
 *
 * 为什么需要这个文件：
 *   state-machine.test.mjs 只测状态机（输入是 verdict 字符串），
 *   不覆盖 probe.mjs 内部「哪一关 → 哪个 verdict」的映射。
 *   2026-12-09 实际踩过：probe.mjs 里引用了没导入的函数，
 *   状态机测试 128 项全绿，但真跑探测直接返回 network。
 *   只有真跑 probe 才能发现。这里用 stub 把它做成可重复的测试。
 */

import { probe } from '../scripts/lib/probe.mjs'
import { VERDICT } from '../scripts/lib/health.mjs'

let pass = 0
let fail = 0
const failures = []

function check(name, cond, detail) {
  if (cond) {
    pass++
    console.log(`  ok   ${name}`)
  } else {
    fail++
    failures.push({ name, detail })
    console.log(`  FAIL ${name}${detail ? '  → ' + detail : ''}`)
  }
}

function eq(name, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  check(name, a === e, a !== e ? `期望 ${e}，实际 ${a}` : '')
}

const realFetch = globalThis.fetch

/**
 * 装一个按 URL 内容分发的假 fetch。
 *
 * 判定依据是请求里 url= 参数解码后的目标地址：
 *   目标里带 wd=   → 搜索请求
 *   否则           → 列表请求
 * 这样能精确控制每一关的返回。
 */
function stubFetch(handler) {
  globalThis.fetch = async (url) => {
    const s = String(url)
    const m = s.match(/[?&]url=([^&]*)/)
    const target = m ? decodeURIComponent(m[1]) : ''
    const isSearch = /[?&]wd=/.test(target)
    const r = handler({ target, isSearch, raw: s })
    if (r instanceof Error) throw r
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      text: async () => r.body ?? '',
      headers: { get: () => null },
    }
  }
}

function jsonOk(items = 20) {
  return {
    status: 200,
    body: JSON.stringify({ code: 1, list: Array.from({ length: items }, (_, i) => ({ vod_id: i, vod_name: '测试片名' + i })) }),
  }
}

const RELAY = { relayUrl: 'https://relay.test', relayToken: '', relayRetries: 1, relayRetryDelayMs: 0, timeoutMs: 500 }

const src = { key: 'a', api: 'http://a.test/api.php/provide/vod' }

console.log('\n=== 1. 列表 + 搜索 + 自搜 + 污染 全过 → ok ===')
{
  stubFetch(({ isSearch, target }) => {
    if (/wd=zzqx9k2m7v/.test(target)) return { status: 200, body: JSON.stringify({ list: [] }) } // 不存在的词 → 0 条
    return jsonOk(20)
  })
  const r = await probe(src, RELAY)
  eq('final=ok', r.final, 'ok')
  eq('verdict=ok', r.relay.verdict, VERDICT.OK)
}

console.log('\n=== 2. 搜索超时 → 不被判成 polluting（dyttzy 回归）===')
{
  stubFetch(({ isSearch }) => {
    if (isSearch) {
      const e = new Error('This operation was aborted')
      throw e
    }
    return jsonOk(20)
  })
  const r = await probe(src, RELAY)
  eq('verdict=unreachable_search', r.relay.verdict, VERDICT.UNREACHABLE_SEARCH)
  check('不是 polluting', r.final !== 'polluting')
  eq('final=unknown', r.final, 'unknown')
}

console.log('\n=== 3. 搜索返回 429 限流 → 同样不计入剔除 ===')
{
  stubFetch(({ isSearch }) => {
    if (isSearch) return { status: 429, body: '' }
    return jsonOk(20)
  })
  const r = await probe(src, RELAY)
  eq('verdict=unreachable_search', r.relay.verdict, VERDICT.UNREACHABLE_SEARCH)
}

console.log('\n=== 4. 搜索返回 403（接口真被封）→ listonly ===')
{
  stubFetch(({ isSearch }) => {
    if (isSearch) return { status: 403, body: 'forbidden' }
    return jsonOk(20)
  })
  const r = await probe(src, RELAY)
  eq('verdict=listonly', r.relay.verdict, VERDICT.LIST_ONLY)
  eq('final=polluting', r.final, 'polluting')
}

console.log('\n=== 5. 列表返回 429 → ratelimited，不是 dead ===')
{
  stubFetch(() => ({ status: 429, body: '' }))
  const r = await probe(src, RELAY)
  eq('verdict=ratelimited', r.relay.verdict, VERDICT.RATE_LIMITED)
  eq('final=unknown', r.final, 'unknown')
  check('不是 dead（不计数）', r.final !== 'dead')
}

console.log('\n=== 6. 列表返回域名出售页 → 确认死亡 ===')
{
  stubFetch(() => ({ status: 200, body: '<html><title>This domain is for sale</title></html>' }))
  const r = await probe(src, RELAY)
  eq('final=dead', r.final, 'dead')
  check('note 有摘要', !!r.relay.note)
}

console.log('\n=== 7. 列表返回 530 → 确认死亡 ===')
{
  stubFetch(() => ({ status: 530, body: 'error code: 1016' }))
  const r = await probe(src, RELAY)
  eq('final=dead', r.final, 'dead')
}

console.log('\n=== 8. 搜不存在的词仍返回内容 → polluting（忽略 wd）===')
{
  stubFetch(({ target }) => {
    if (/wd=zzqx9k2m7v/.test(target)) return jsonOk(20) // 不存在的词也返回 20 条
    return jsonOk(20)
  })
  const r = await probe(src, RELAY)
  eq('verdict=polluting', r.relay.verdict, VERDICT.POLLUTING)
  eq('final=polluting', r.final, 'polluting')
}

console.log('\n=== 9. 自搜请求超时 → 不算搜索不可用 ===')
{
  let searchCount = 0
  stubFetch(({ isSearch }) => {
    if (isSearch) {
      searchCount++
      // 第 1 次搜索（关键词）正常，第 2 次（自搜真实标题）超时
      if (searchCount >= 2 && searchCount <= 2) throw new Error('aborted')
      return jsonOk(20)
    }
    return jsonOk(20)
  })
  const r = await probe(src, RELAY)
  eq('verdict=unreachable_search', r.relay.verdict, VERDICT.UNREACHABLE_SEARCH)
  check('不是 unsearchable', r.relay.verdict !== VERDICT.UNSERCHABLE)
}

globalThis.fetch = realFetch

console.log('\n' + '='.repeat(50))
if (fail === 0) {
  console.log(`通过 ${pass} / ${pass}`)
  console.log('全部通过 ✅')
} else {
  console.log(`通过 ${pass} / ${pass + fail}`)
  console.log('\n失败项：')
  failures.forEach((f) => console.log(`  - ${f.name}${f.detail ? ': ' + f.detail : ''}`))
  process.exitCode = 1
}

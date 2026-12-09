/**
 * Worker 路由与中转逻辑测试
 * 运行：node test/worker.test.mjs
 *
 * 用最小化的 mock 环境跑 Worker 的 fetch，验证：
 *   - 订阅路由
 *   - 中转的目标地址还原（重点：TVBox 把 ac/wd 拼在外层的情况）
 *   - 令牌校验
 *   - 自环防护
 *   - 错误处理
 */

import worker from '../worker/src/index.js'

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

function eq(name, a, b) {
  const s1 = JSON.stringify(a)
  const s2 = JSON.stringify(b)
  check(name, s1 === s2, s1 !== s2 ? `期望 ${s2}，实际 ${s1}` : '')
}

/** 构造 mock env */
function mkEnv(over = {}) {
  return { SUB_REPO: 'user/repo', SUB_BRANCH: 'main', ACCESS_TOKEN: '', ...over }
}

/** 内存版 KV，带 set/get 方便测试直接塞数据 */
function mkMemKV(initial = {}) {
  const store = new Map(Object.entries(initial))
  return {
    store,
    set(k, v) {
      store.set(k, v)
    },
    async get(k, type) {
      const v = store.get(k)
      if (v === undefined || v === null) return null
      return type === 'json' ? JSON.parse(v) : v
    },
    async put(k, v) {
      store.set(k, v)
    },
    async delete(k) {
      store.delete(k)
    },
  }
}

/** 记录被 fetch 的目标 URL */
let fetched = []
const realFetch = globalThis.fetch

/** 用 mock 替换 fetch，模拟源站和 GitHub */
function installMockFetch() {
  fetched = []
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    fetched.push(url)

    if (url.includes('raw.githubusercontent.com')) {
      if (url.includes('lite.json')) {
        return new Response(JSON.stringify({ spider: 'x', sites: [{ key: 'a', api: 'x' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('Not Found', { status: 404 })
    }

    if (url.includes('fail.com')) {
      throw new Error('upstream connection refused')
    }
    if (url.includes('html.com')) {
      return new Response('<html>hello</html>', { status: 200 })
    }

    // 正常源站
    return new Response(JSON.stringify({ code: 1, list: [1, 2, 3] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }
}

function restoreFetch() {
  globalThis.fetch = realFetch
}

/** mock ctx */
const mkCtx = () => ({ waitUntil: () => {} })

async function call(path, env = mkEnv(), init = {}) {
  const req = new Request(`https://mesh.example.com${path}`, init)
  return worker.fetch(req, env, mkCtx())
}

async function main() {
  console.log('\n=== 1. 健康检查 ===')
  {
    const res = await call('/health')
    eq('200', res.status, 200)
    eq('body OK', await res.text(), 'OK')
  }

  console.log('\n=== 1b. /version 部署自检 ===')
  {
    const res = await call('/version')
    eq('200', res.status, 200)
    const v = await res.json()
    check('有 version 字段', typeof v.version === 'string' && v.version.length > 0)
    eq('kvOnly 为 true', v.features.kvOnly, true)
    eq('noUpstreamFallback 为 true', v.features.noUpstreamFallback, true)
    eq('spiderRemoved 为 true', v.features.spiderRemoved, true)
  }

  console.log('\n=== 2. 首页 ===')
  {
    const res = await call('/')
    eq('200', res.status, 200)
    const html = await res.text()
    check('含有订阅地址', html.includes('/sub/lite.json'))
    check('含有中转说明', html.includes('?url='))
  }

  console.log('\n=== 3. 订阅路由（只读 KV，不回源）===')
  installMockFetch()
  {
    const kv = mkMemKV()
    kv.set(
      'sub:lite',
      JSON.stringify({ sites: [{ key: 'a', api: 'x' }], lives: [], parses: [], flags: [] })
    )
    fetched = []

    const res = await call('/sub/lite.json', mkEnv({ SUB_KV: kv }))
    eq('200', res.status, 200)
    const body = await res.json()
    check('返回 JSON', body && Array.isArray(body.sites))
    eq('完全没回源', fetched.length, 0)

    // 未知档位
    const resBad = await call('/sub/unknown.json', mkEnv({ SUB_KV: kv }))
    eq('未知档位 → 404', resBad.status, 404)

    // 任意 .json 不应被当成订阅
    const resNotSub = await call('/foo.json')
    eq('非订阅路径不误判', resNotSub.status, 200)
    check('返回的是首页', (await resNotSub.text()).includes('TVBox Mesh'))
  }

  console.log('\n=== 4. 中转：基本转发 ===')
  {
    fetched = []
    const target = 'https://src.com/api.php/provide/vod'
    const res = await call(`/?url=${encodeURIComponent(target)}`)
    eq('200', res.status, 200)
    const body = await res.json()
    check('透传了源站 JSON', body.list.length === 3)
    eq('转发到正确地址', fetched[0], target)
  }

  console.log('\n=== 5. 中转：TVBox 把参数拼在外层（实测 bug）===')
  {
    fetched = []
    // TVBox 拼出来的真实形态：url 值在前，ac/wd 平铺在外层
    const target = 'https://src.com/api.php/provide/vod'
    const q = `url=${encodeURIComponent(target)}&ac=videolist&wd=${encodeURIComponent('庆余年')}`
    const res = await call(`/?${q}`)
    eq('200', res.status, 200)

    const got = fetched[0]
    check('目标地址带上了 ac', got.includes('ac=videolist'), got)
    check('目标地址带上了 wd', got.includes('wd='), got)
    check('用的是 ? 不是 &', got.includes('?ac=videolist'), got)
    check('中文被正确编码', got.includes(encodeURIComponent('庆余年')), got)
  }

  console.log('\n=== 6. 中转：目标地址已有参数时不重复追加 ===')
  {
    fetched = []
    const target = 'https://src.com/api.php/provide/vod?ac=videolist'
    const q = `url=${encodeURIComponent(target)}&ac=detail&wd=x`
    await call(`/?${q}`)
    const got = fetched[0]
    const acCount = (got.match(/ac=/g) || []).length
    eq('ac 只出现一次', acCount, 1)
    check('保留原始的 ac=videolist', got.includes('ac=videolist'), got)
    check('追加了 wd', got.includes('wd=x'), got)
  }

  console.log('\n=== 7. 中转：错误处理 ===')
  {
    const res1 = await call('/?url=not-a-url')
    eq('非法 URL → 400', res1.status, 400)

    const res2 = await call('/?url=' + encodeURIComponent('https://fail.com/x'))
    eq('上游异常 → 504', res2.status, 504)

    const res3 = await call('/?url=' + encodeURIComponent('https://html.com/x'))
    eq('上游返回 HTML 也照常透传', res3.status, 200)
    check('内容是 HTML', (await res3.text()).includes('<html>'))
  }

  console.log('\n=== 8. 自环防护 ===')
  {
    const self = 'https://mesh.example.com/?url=' + encodeURIComponent('https://mesh.example.com/x')
    const res = await call(`/?url=${encodeURIComponent('https://mesh.example.com/x')}`)
    eq('代理自己 → 400', res.status, 400)
  }

  console.log('\n=== 9. 令牌：路径方式 ===')
  {
    const env = mkEnv({ ACCESS_TOKEN: 'secrettoken' })
    fetched = []

    const target = 'https://src.com/api.php/provide/vod'

    // 无令牌 → 401
    const r1 = await call(`/?url=${encodeURIComponent(target)}`, env)
    eq('无令牌 401', r1.status, 401)

    // 路径令牌 → 通过
    const r2 = await call(`/secrettoken/?url=${encodeURIComponent(target)}`, env)
    eq('路径令牌通过', r2.status, 200)

    // query 令牌 → 通过
    const r3 = await call(`/?url=${encodeURIComponent(target)}&token=secrettoken`, env)
    eq('query 令牌通过', r3.status, 200)

    // 错误令牌 → 401
    const r4 = await call(`/wrongtoken/?url=${encodeURIComponent(target)}`, env)
    eq('错误令牌 401', r4.status, 401)
  }

  console.log('\n=== 10. 令牌：订阅端点 ===')
  {
    const kv = mkMemKV({
      'sub:lite': JSON.stringify({ sites: [{ key: 'a', api: 'x' }], lives: [], parses: [], flags: [] }),
    })
    const env = mkEnv({ ACCESS_TOKEN: 'secrettoken', SUB_KV: kv })
    installMockFetch()

    const r1 = await call('/sub/lite.json', env)
    eq('订阅无令牌 401', r1.status, 401)

    const r2 = await call('/sub/lite.json?token=secrettoken', env)
    eq('订阅带 token 通过', r2.status, 200)

    const r3 = await call('/secrettoken/sub/lite.json', env)
    eq('订阅路径令牌通过', r3.status, 200)
  }

  console.log('\n=== 11. CORS ===')
  {
    const res = await call('/', mkEnv(), { method: 'OPTIONS' })
    eq('OPTIONS 204', res.status, 204)
    eq('允许跨域', res.headers.get('Access-Control-Allow-Origin'), '*')
  }

  console.log('\n=== 12. 配置缺失 ===')
  {
    // 没绑 KV → 503（不再因 SUB_REPO 缺失而报 500，因为根本不回源了）
    const res = await call('/sub/lite.json', mkEnv({ SUB_REPO: '' }))
    eq('没绑 KV → 503', res.status, 503)
  }

  console.log('\n=== 13. KV 里存的残缺/非法内容必须拒绝 ===')
  {
    // 实测出现过：客户端收到 345 字节的半截 JSON（sites 数组断在源中间），
    // TVBox 解析失败。现在 KV 内容必须校验后才能返回。
    //
    // 自从去掉回源兜底后，这里的输入是「KV 里存了什么」，
    // 不再是「上游返回了什么」。
    const cases = [
      { name: '半截 JSON', body: '{\n  "sites": [\n    {\n      "key": "a"' },
      { name: '不是 JSON', body: '<!DOCTYPE html><html>404</html>' },
      { name: '是 JSON 但没有 sites', body: '{"foo":1}' },
      { name: 'sites 不是数组', body: '{"sites":"oops"}' },
      { name: 'sites 是空数组', body: '{"sites":[]}' },
    ]
    for (const c of cases) {
      const kv = mkMemKV({ 'sub:lite': c.body })
      const res = await call('/sub/lite.json', mkEnv({ SUB_KV: kv }))
      check(`拒绝：${c.name}`, res.status >= 500, `实际 ${res.status}`)
    }
  }

  console.log('\n=== 14. 合法订阅完整返回 ===')
  {
    const good = JSON.stringify({ sites: [{ key: 'a', api: 'x' }], lives: [], parses: [], flags: [] })
    const res = await call('/sub/lite.json', mkEnv({ SUB_KV: mkMemKV({ 'sub:lite': good }) }))
    eq('200', res.status, 200)
    const body = await res.text()
    eq('内容完整', body, good)
    const parsed = JSON.parse(body)
    check('有 sites', Array.isArray(parsed.sites))
    check('有 lives', Array.isArray(parsed.lives))
    check('有 parses', Array.isArray(parsed.parses))
  }

  console.log('\n=== 15. KV 存储路径 ===')
  {
    // 模拟 KV
    const store = new Map()
    const kv = {
      async get(k, type) {
        const v = store.get(k)
        if (v === undefined) return null
        return type === 'json' ? JSON.parse(v) : v
      },
      async put(k, v) {
        store.set(k, v)
      },
      async delete(k) {
        store.delete(k)
      },
    }

    const good = {
      sites: [{ key: 'a', api: 'x' }],
      lives: [],
      parses: [],
      flags: [],
    }
    store.set('sub:lite', JSON.stringify(good))

    // 应优先读 KV，不回源
    fetched = []
    globalThis.fetch = async (u) => {
      fetched.push(String(u))
      throw new Error('should not fetch')
    }
    const env = mkEnv({ SUB_KV: kv })
    const res = await call('/sub/lite.json', env)
    eq('KV 命中 200', res.status, 200)
    const body = await res.json()
    eq('KV 内容正确', body.sites.length, 1)
    eq('没有回源', fetched.length, 0)

    // KV 里存了残缺内容 → 必须拒绝，且不能回源（回源不可靠）
    store.set('sub:adult', '{"sites":[{"key":')
    fetched = []
    globalThis.fetch = async (u) => {
      fetched.push(String(u))
      throw new Error('should not fetch')
    }
    const res2 = await call('/sub/adult.json', env)
    eq('KV 脏数据 → 503', res2.status, 503)
    eq('不尝试回源', fetched.length, 0)

    // KV 里没有这一档 → 503，不回源
    fetched = []
    const res3 = await call('/sub/full.json', env)
    eq('KV 缺该档 → 503', res3.status, 503)
    eq('缺数据也不回源', fetched.length, 0)
    const body3 = await res3.json()
    check('给出 hint', typeof body3.hint === 'string')

    // 没绑 KV → 503
    const res4 = await call('/sub/lite.json', mkEnv({}))
    eq('没绑 KV → 503', res4.status, 503)

    // KV 里存了空 sites → 503
    store.set('sub:lite', JSON.stringify({ sites: [], lives: [], parses: [], flags: [] }))
    const res5 = await call('/sub/lite.json', env)
    eq('空 sites → 503', res5.status, 503)
  }

  console.log('\n=== 16. /admin/push 端点 ===')
  {
    const store = new Map()
    const kv = {
      async get(k) {
        return store.get(k) ?? null
      },
      async put(k, v) {
        store.set(k, v)
      },
    }
    const env = mkEnv({ SUB_KV: kv, ADMIN_TOKEN: 'secret123' })

    // 未配 ADMIN_TOKEN → 503
    const noTok = await call('/admin/push', mkEnv({ SUB_KV: kv }), { method: 'POST' })
    eq('未配 ADMIN_TOKEN → 503', noTok.status, 503)

    // 错误令牌 → 401
    const bad = await call('/admin/push?token=wrong', env, { method: 'POST' })
    eq('错误令牌 → 401', bad.status, 401)

    // GET → 405
    const get = await call('/admin/push?token=secret123', env, { method: 'GET' })
    eq('GET → 405', get.status, 405)

    // 正确推送
    const payload = {
      tiers: {
        lite: { sites: [{ key: 'a' }], lives: [], parses: [], flags: [] },
        full: { sites: [{ key: 'a' }, { key: 'b' }], lives: [], parses: [], flags: [] },
      },
    }
    const ok = await call('/admin/push?token=secret123', env, {
      method: 'POST',
      body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json' },
    })
    eq('推送成功 200', ok.status, 200)
    const okBody = await ok.json()
    check('返回 ok', okBody.ok === true)
    eq('写入 2 档', okBody.written.length, 2)
    check('KV 有 sub:lite', store.has('sub:lite'))
    check('KV 有 sub:full', store.has('sub:full'))

    // 推空 sites 必须拒绝
    const empty = await call('/admin/push?token=secret123', env, {
      method: 'POST',
      body: JSON.stringify({ tier: 'lite', config: { sites: [] } }),
      headers: { 'Content-Type': 'application/json' },
    })
    eq('推送空 sites → 400', empty.status, 400)

    // 未知档位必须拒绝
    const badTier = await call('/admin/push?token=secret123', env, {
      method: 'POST',
      body: JSON.stringify({ tier: 'nope', config: { sites: [{ key: 'x' }] } }),
      headers: { 'Content-Type': 'application/json' },
    })
    eq('未知档位 → 400', badTier.status, 400)
  }

  console.log('\n=== 17. X-Admin-Token 请求头（回归测试）===')
  {
    /**
     * 曾经的真实 bug：
     *   const provided = queryToken || pathToken || request.headers.get('X-Admin-Token')
     * 对 /admin/push 来说 pathToken 恒为 "admin"（真值），
     * 于是 || 短路，永远读不到 header，无论客户端发什么令牌都 401。
     * 结果：GitHub Secret 与 Worker 的 ADMIN_TOKEN sha256 完全一致，
     * 推送却一直失败。
     */
    const store = new Map()
    const kv = {
      async get(k) {
        return store.get(k) ?? null
      },
      async put(k, v) {
        store.set(k, v)
      },
    }
    const env = mkEnv({ SUB_KV: kv, ADMIN_TOKEN: 'headertoken' })
    const payload = JSON.stringify({
      tiers: { lite: { sites: [{ key: 'a' }], lives: [], parses: [], flags: [] } },
    })

    const viaHeader = await call('/admin/push', env, {
      method: 'POST',
      body: payload,
      headers: { 'Content-Type': 'application/json', 'X-Admin-Token': 'headertoken' },
    })
    eq('header 令牌能通过（这条曾经失败）', viaHeader.status, 200)

    const wrongHeader = await call('/admin/push', env, {
      method: 'POST',
      body: payload,
      headers: { 'Content-Type': 'application/json', 'X-Admin-Token': 'nope' },
    })
    eq('错误 header → 401', wrongHeader.status, 401)

    const noHeader = await call('/admin/push', env, {
      method: 'POST',
      body: payload,
      headers: { 'Content-Type': 'application/json' },
    })
    eq('无 header 无 query → 401', noHeader.status, 401)

    const viaQuery = await call('/admin/push?token=headertoken', env, {
      method: 'POST',
      body: payload,
      headers: { 'Content-Type': 'application/json' },
    })
    eq('query 令牌也能通过', viaQuery.status, 200)
  }

  console.log('\n=== 18. /admin/whoami 令牌指纹 ===')
  {
    const env = mkEnv({ ADMIN_TOKEN: 'abcd1234', SUB_KV: { get: async () => null } })
    const res = await call('/admin/whoami', env)
    eq('200', res.status, 200)
    const info = await res.json()
    eq('长度', info.adminToken.length, 8)
    eq('首2位', info.adminToken.head, 'ab')
    eq('末2位', info.adminToken.tail, '34')
    check('有 sha256 指纹', /^[0-9a-f]{12}$/.test(info.adminToken.sha256_12))
    check('没泄露明文', !JSON.stringify(info).includes('abcd1234'))
    check('有 kvBound 字段', typeof info.kvBound === 'boolean')

    // 未配置时
    const env2 = mkEnv({})
    const res2 = await call('/admin/whoami', env2)
    const info2 = await res2.json()
    eq('未配置时 configured=false', info2.adminToken.configured, false)
  }

  restoreFetch()

  console.log('\n' + '='.repeat(50))
  console.log(`通过 ${pass} / ${pass + fail}`)
  if (fail > 0) {
    console.log('\n失败项:')
    for (const f of failures) console.log(`  - ${f.name}${f.detail ? ': ' + f.detail : ''}`)
    process.exit(1)
  }
  console.log('全部通过 ✅')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

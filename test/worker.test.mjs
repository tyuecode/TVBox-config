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

  console.log('\n=== 2. 首页 ===')
  {
    const res = await call('/')
    eq('200', res.status, 200)
    const html = await res.text()
    check('含有订阅地址', html.includes('/sub/lite.json'))
    check('含有中转说明', html.includes('?url='))
  }

  console.log('\n=== 3. 订阅路由 ===')
  installMockFetch()
  {
    const res = await call('/sub/lite.json')
    eq('200', res.status, 200)
    const body = await res.json()
    check('返回 JSON', body && Array.isArray(body.sites))
    check('去 fetch 了 GitHub', fetched.some((u) => u.includes('raw.githubusercontent.com')))

    const res404 = await call('/sub/adult.json')
    eq('上游 404 → 502', res404.status, 502)

    const resBad = await call('/sub/unknown.json')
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
    const env = mkEnv({ ACCESS_TOKEN: 'secrettoken' })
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
    const env = mkEnv({ SUB_REPO: '' })
    const res = await call('/sub/lite.json', env)
    eq('未配 SUB_REPO → 500', res.status, 500)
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

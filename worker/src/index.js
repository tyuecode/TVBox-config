/**
 * TVBox Mesh Relay + Subscriber
 *
 * 一个 Worker 干三件事：
 *   1. 中转   /?url=<encoded>           把请求转发到源站（订阅里每个 api 都指向这里）
 *   2. 订阅   /sub/lite|adult|full      从 KV 读取订阅并返回
 *   3. 写入   /admin/push               接收 Actions 推送的订阅，写进 KV
 *
 * ===== 为什么订阅存 KV =====
 * 早期版本让 Worker 每次请求都实时回源 raw.githubusercontent.com。
 * 2026-12-09 实测该域名对 Cloudflare 极不稳定：
 *   15 次请求里 8 次超过 30 秒 —— Cloudflare 边缘在 30s 硬切断连接，
 *   客户端收到半截 JSON（实测 345 / 4451 / 5476 / 7447 字节），
 *   TVBox 直接解析失败，表现为「配置地址无效」或片源列表空白。
 *
 * 现在改成：Actions 每天体检完后 POST /admin/push 写进 KV，
 * 订阅端点读 KV（毫秒级，不依赖任何外部网络）。
 *
 * 回源只是兜底 —— 仅当 KV 还没被写入时（比如刚部署还没跑过 Actions）。
 * 兜底路径的超时压到 20s，必须小于 Cloudflare 的 30s 硬切断，
 * 否则客户端会收到截断响应而不是明确的 504。
 *
 * ===== 令牌 =====
 * 中转令牌走**路径**而不是 query：
 *   https://域名/<TOKEN>/?url=<encoded>
 * 因为 TVBox 会在 api 后面追加 ?ac=videolist&wd=xxx，
 * 令牌放 query 会拼成畸形串。订阅端点则允许 ?token=。
 *
 * 不设 ACCESS_TOKEN 时完全公开。
 * ADMIN_TOKEN 用于保护 /admin/push，不设则拒绝一切推送（返回 503）。
 */

/**
 * 代码版本标识。
 *
 * 每次改动 Worker 逻辑都更新这里，配合 /version 端点可以确认
 * 「Dashboard 里粘贴的到底是不是最新代码」。
 *
 * 排查历史：
 *   2026-12-09-a  引入 KV 存储
 *   2026-12-09-b  修复 X-Admin-Token 被 pathToken 短路
 *   2026-12-09-c  加边缘缓存（无效，已弃）
 *   2026-12-09-d  **去掉回源兜底，只从 KV 读**（当前）
 */
const CODE_VERSION = '2026-12-09-d'

const RESERVED_PARAMS = new Set(['url', 'token'])

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

const EXCLUDE_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'set-cookie',
  'set-cookie2',
  'content-security-policy',
  'content-security-policy-report-only',
  'x-frame-options',
])

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Access-Token',
  'Access-Control-Max-Age': '86400',
}

const TIERS = ['lite', 'adult', 'full']

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url)
    const pathname = url.pathname

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS })
    }

    // ---- 健康检查 ----
    if (pathname === '/health') {
      return new Response('OK', { status: 200, headers: CORS })
    }

    /**
     * /version —— 部署自检。
     *
     * 手工在 Dashboard 里粘贴代码时，很容易出现"以为部署了其实没有"
     * （粘贴到了别的 Worker、点了 Save 没点 Deploy、浏览器缓存了旧页面）。
     * 这个端点直接告诉你跑的是哪一版代码。
     *
     * 排查时先打这个，比反复猜要快。
     */
    if (pathname === '/version') {
      return json({
        version: CODE_VERSION,
        // 关键特征：这个版本才有 KV-only 行为
        features: {
          kvOnly: true,
          noUpstreamFallback: true,
          searchQuality: true,
          spiderRemoved: true,
        },
        deployedHint:
          '如果 features.kvOnly 不是 true，说明 Worker 还在跑旧代码，需要重新粘贴部署',
      })
    }

    /**
     * /admin/whoami —— 回显服务端看到的令牌指纹，用于排查"令牌不一致"。
     *
     * 只返回长度 + 首尾各 2 位 + SHA-256 前 12 位，不返回明文，
     * 所以公开也无所谓。客户端拿自己的令牌算同样的指纹一比对，
     * 就知道是不是同一个值，不用来回改。
     *
     * 这是给「Actions 一直 401 但不知道两边差在哪」准备的。
     */
    if (pathname === '/admin/whoami') {
      const raw = env.ADMIN_TOKEN || ''
      const t = raw.trim()
      const access = (env.ACCESS_TOKEN || '').trim()
      return json({
        adminToken: t
          ? {
              length: t.length,
              lengthRaw: raw.length,
              hasWhitespace: raw !== t,
              head: t.slice(0, 2),
              tail: t.slice(-2),
              sha256_12: await sha256Hex(t).then((h) => h.slice(0, 12)),
            }
          : { configured: false },
        accessToken: access
          ? { length: access.length, sha256_12: (await sha256Hex(access)).slice(0, 12) }
          : { configured: false },
        kvBound: !!getKV(env),
      })
    }

    const token = (env.ACCESS_TOKEN || '').trim()
    const segs = pathname.split('/').filter(Boolean)
    const pathToken = segs[0] || ''
    const queryToken = url.searchParams.get('token') || ''

    // ---- 订阅端点（可用 ?token= 或路径令牌）----
    // 只认 /sub/<tier>.json 或 /<token>/sub/<tier>.json，避免把任意 .json 当成订阅
    const subMatch = pathname.match(/^(?:\/[^/]+)?\/sub\/([a-z]+)\.json$/)
    if (subMatch) {
      if (!TIERS.includes(subMatch[1])) {
        return json({ error: 'unknown tier', tiers: TIERS }, 404)
      }
      if (token && pathToken !== token && queryToken !== token) {
        return json({ error: 'Unauthorized' }, 401)
      }
      return handleSub(subMatch[1], env, ctx)
    }

    // ---- 管理：接收 Actions 推送的订阅 ----
    if (pathname === '/admin/push') {
      const adminToken = (env.ADMIN_TOKEN || '').trim()
      if (!adminToken) {
        return json(
          { error: 'ADMIN_TOKEN not configured; refusing to accept pushes' },
          503
        )
      }

      /**
       * 令牌来源优先级：query > header > 路径。
       *
       * 注意：这里**不能**把 pathToken 放进 || 链里随意短路。
       * 对 /admin/push 来说，路径第一段恒为 "admin"，
       * 它是真值，会短路掉后面的 X-Admin-Token ——
       * 导致无论客户端发什么令牌都读不到，永远 401。
       *
       * 这就是之前的 bug：GitHub Secret 和 Worker 的 ADMIN_TOKEN
       * sha256 完全一致（95db080a6e9e），但推送一直 401。
       */
      const headerToken = request.headers.get('X-Admin-Token') || ''
      const provided = queryToken || headerToken

      if (provided !== adminToken) {
        return json(
          {
            error: 'Unauthorized',
            // 调试信息：只给长度和是否存在，不泄露明文
            got: provided ? { length: provided.length } : 'none',
            hint: 'send X-Admin-Token header or ?token=',
          },
          401
        )
      }
      return handlePush(request, env)
    }

    // ---- 中转 ----
    // 令牌校验：带令牌时，路径首段必须是令牌
    if (token && pathToken !== token && queryToken !== token) {
      return json(
        { error: 'Unauthorized', hint: 'use /<ACCESS_TOKEN>/?url=...' },
        401
      )
    }

    const target = url.searchParams.get('url')
    if (target) {
      return handleProxy(request, url, target)
    }

    // ---- 首页 ----
    return handleHome(url.origin, token)
  },
}

// ============================================================
// 订阅
// ============================================================

/**
 * 订阅：优先读 KV，读不到再回源。
 *
 * ===== 为什么必须走 KV =====
 * 早期版本每次请求都实时回源 raw.githubusercontent.com。
 * 2026-12-09 实测该域名对 Cloudflare 极不稳定：
 *   15 次请求里 8 次超过 30 秒 —— Cloudflare 边缘在 30s 就切断连接，
 *   客户端收到半截 JSON（实测 345/4451/5476/7447 字节的残缺响应）。
 *   TVBox 拿到半个 JSON 直接解析失败。
 *
 * 现在改成：Actions 每天体检完后把订阅 POST 到 /admin/push 写进 KV，
 * 订阅端点读 KV。KV 读取是毫秒级，不依赖任何外部网络。
 *
 * 回源只是兜底（KV 还没被写入时，比如刚部署）。
 */
/**
 * 取 KV 绑定。
 *
 * 在 Dashboard 里手动绑定时，绑定名很容易填成别的（KV / SUB_KV / TVBOX_KV…），
 * 代码只认一个名字的话会静默退回回源，看起来像"KV 没生效"。
 * 这里按常见写法依次尝试，填哪个都能用。
 */
function getKV(env) {
  return (
    env.SUB_KV ||
    env.KV ||
    env.TVBOX_KV ||
    env.TVBOX_MESH_KV ||
    env.SUBS_KV ||
    null
  )
}

/** SHA-256 十六进制，用于令牌指纹比对（不泄露明文） */
async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * 订阅：只从 KV 读，不来回源。
 *
 * ===== 为什么彻底去掉回源兜底 =====
 * 2026-12-09 实测数据（每档连续 10 次请求）：
 *   lite  完整 3/10   平均 27.0s
 *   adult 完整 6/10   平均 16.9s
 *   full  完整 6/10   平均 16.0s
 *
 * 返回大小在 599 ~ 15231 之间乱跳，残缺的全部卡在 35 秒。
 * 追查下来是两个问题叠加：
 *
 *   1. KV 是最终一致存储。写入后全球传播需要时间，
 *      读请求落到未同步的节点会读不到 → 落到回源兜底。
 *
 *   2. 回源 raw.githubusercontent.com 对 Cloudflare 极不稳定，
 *      15 次里 8 次超过 30 秒 —— Cloudflare 边缘在 30s 硬切断，
 *      客户端拿到半截 JSON，TVBox 解析失败。
 *
 * 边缘缓存（caches.default）也试过，对合成的 cache key 不稳定，
 * 实测没有改善。
 *
 * 结论：**回源这条路本身不可靠，任何兜底都会把残缺数据传给用户。**
 * 所以彻底去掉——KV 有就返回，没有就明确报错。
 *
 * 上层保障：
 *   - Actions 每天体检后 POST /admin/push 写 KV
 *   - 推送脚本会立刻读回验证，写失败时 Actions 会标红
 *   - 所以"KV 为空"是异常状态，应该让用户看到明确错误，
 *     而不是让他拿到半截 JSON 以为能用
 */
async function handleSub(tier, env, ctx) {
  const kv = getKV(env)

  if (!kv) {
    return json(
      {
        error: 'KV not bound',
        tier,
        hint: '在 Cloudflare Dashboard 给 Worker 加 KV 绑定，变量名 SUB_KV',
      },
      503
    )
  }

  let raw
  try {
    raw = await kv.get(`sub:${tier}`, 'text')
  } catch (e) {
    console.error('[sub] kv read failed:', tier, e && e.message)
    return json({ error: 'KV read failed', tier, detail: String(e && e.message).slice(0, 100) }, 503)
  }

  if (!raw) {
    return json(
      {
        error: 'KV empty for this tier',
        tier,
        hint: '运行 Actions 的 daily-check 推送订阅，或手动 node scripts/push-kv.mjs',
      },
      503
    )
  }

  // 校验完整性：残缺内容绝不能返回给客户端
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return json({ error: 'KV content is not valid JSON', tier, bytes: raw.length }, 503)
  }
  if (!Array.isArray(parsed.sites) || parsed.sites.length === 0) {
    return json({ error: 'KV content missing sites', tier }, 503)
  }

  return jsonResponse(raw, 200)
}


function jsonResponse(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'application/json;charset=UTF-8',
      'Cache-Control': 'public, max-age=300',
      ...CORS,
    },
  })
}

/**
 * 接收 Actions 推送的订阅，写进 KV。
 *
 * 请求：POST /admin/push?token=<ADMIN_TOKEN>
 * Body：{ "tier": "lite", "config": {...} }   或   {"tiers": {...}}
 */
async function handlePush(request, env) {
  const kv = getKV(env)
  if (!kv) {
    return json({ error: 'SUB_KV binding not configured' }, 500)
  }

  if (request.method !== 'POST') {
    return json({ error: 'method not allowed, use POST' }, 405)
  }

  let payload
  try {
    payload = await request.json()
  } catch {
    return json({ error: 'invalid JSON body' }, 400)
  }

  const entries = []
  if (payload.tier && payload.config) {
    entries.push([payload.tier, payload.config])
  }
  if (payload.tiers && typeof payload.tiers === 'object') {
    for (const [k, v] of Object.entries(payload.tiers)) entries.push([k, v])
  }

  if (entries.length === 0) {
    return json({ error: 'body needs {tier, config} or {tiers: {...}}' }, 400)
  }

  const written = []
  for (const [tier, config] of entries) {
    if (!TIERS.includes(tier)) {
      return json({ error: `unknown tier: ${tier}`, valid: TIERS }, 400)
    }
    if (!config || !Array.isArray(config.sites)) {
      return json({ error: `tier ${tier} missing sites array` }, 400)
    }
    // 空 sites 一律拒绝：宁可保留旧订阅，也不能把用户订阅清空
    if (config.sites.length === 0) {
      return json({ error: `tier ${tier} has empty sites, refusing to overwrite` }, 400)
    }
    await kv.put(`sub:${tier}`, JSON.stringify(config))
    written.push({ tier, sites: config.sites.length })
  }

  console.log('[push]', JSON.stringify(written))
  return json({ ok: true, written, at: new Date().toISOString() })
}


// ============================================================
// 中转
// ============================================================

/**
 * 还原目标地址。
 *
 * TVBox 会在 api 后追加 ?ac=videolist&wd=xxx，拼出来是：
 *   https://域名/?url=https%3A%2F%2Fx.com%2Fvod&ac=videolist&wd=xxx
 *
 * url.searchParams.get('url') 能正确取出编码后的值，
 * 但外层多余的参数要补回到目标地址上，否则源站收不到查询条件。
 */
function resolveTarget(url, rawTarget) {
  let target = rawTarget
  const existing = new Set()
  try {
    for (const k of new URL(target).searchParams.keys()) existing.add(k)
  } catch {
    /* 非法 URL 交给后续校验 */
  }

  const extras = []
  for (const [k, v] of url.searchParams) {
    if (RESERVED_PARAMS.has(k)) continue
    if (existing.has(k)) continue
    extras.push([k, v])
  }

  if (extras.length) {
    const sep = target.includes('?') ? '&' : '?'
    target += sep + extras.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
  }
  return target
}

async function handleProxy(request, url, rawTarget) {
  if (!/^https?:\/\//i.test(rawTarget)) {
    return json({ error: 'Invalid target URL', url: rawTarget }, 400)
  }

  const target = resolveTarget(url, rawTarget)

  let targetURL
  try {
    targetURL = new URL(target)
  } catch {
    return json({ error: 'Invalid URL', url: target }, 400)
  }

  // 自环防护：不能代理自己
  if (targetURL.host === url.host) {
    return json({ error: 'Loop detected' }, 400)
  }

  const controller = new AbortController()
  const timeoutMs = Number(url.searchParams.get('timeout') || 20000)
  const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 25000))

  try {
    const proxyReq = new Request(targetURL.toString(), {
      method: request.method,
      headers: {
        'User-Agent': request.headers.get('User-Agent') || UA,
        Accept: request.headers.get('Accept') || 'application/json, text/plain, */*',
      },
      body:
        request.method !== 'GET' && request.method !== 'HEAD'
          ? await request.arrayBuffer()
          : undefined,
      redirect: 'follow',
      signal: controller.signal,
    })

    const res = await fetch(proxyReq)

    const headers = new Headers(CORS)
    for (const [k, v] of res.headers) {
      if (!EXCLUDE_HEADERS.has(k.toLowerCase())) headers.set(k, v)
    }

    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  } catch (err) {
    const msg = String((err && err.message) || err)
    console.error('[proxy]', targetURL.toString(), msg)
    return json(
      {
        error: /abort/i.test(msg) ? 'Upstream timeout' : 'Proxy Error',
        message: msg.slice(0, 120),
        target: targetURL.toString(),
      },
      504
    )
  } finally {
    clearTimeout(timer)
  }
}

// ============================================================
// 其他
// ============================================================

function handleHome(origin, token) {
  const esc = (s) =>
    String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

  const tk = token ? `/${esc(token)}` : ''
  const qt = token ? `?token=${esc(token)}` : ''

  return new Response(
    `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>TVBox Mesh</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;max-width:760px;margin:40px auto;padding:0 16px;line-height:1.8;color:#222}
h2{margin-top:28px;font-size:16px;border-bottom:1px solid #eee;padding-bottom:6px}
pre{background:#f6f6f6;padding:12px;border-radius:6px;overflow-x:auto;font-size:13px}
code{background:#f0f0f0;padding:2px 5px;border-radius:3px}
.muted{color:#888;font-size:13px}
</style></head><body>
<h1>TVBox Mesh</h1>
<p class="muted">订阅源托管与中转。所有源请求经本 Worker 转发。</p>

<h2>订阅地址</h2>
${TIERS.map(
    (t) =>
      `<pre>${esc(origin)}/sub/${t}.json${qt}</pre>`
  ).join('')}

<h2>中转</h2>
<pre>${esc(origin)}${tk}/?url=&lt;编码后的目标地址&gt;</pre>

<h2>档位</h2>
<table border="1" cellpadding="6" style="border-collapse:collapse;font-size:14px">
<tr><td>lite</td><td>精简版，无成人内容</td></tr>
<tr><td>adult</td><td>精简 + 成人</td></tr>
<tr><td>full</td><td>完整版</td></tr>
</table>

<p class="muted">订阅每天 01:10 (CST) 自动更新。连续失败 7 天的源会被自动剔除并用备源补位。</p>
</body></html>`,
    { headers: { 'Content-Type': 'text/html;charset=utf-8', ...CORS } }
  )
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json;charset=UTF-8', ...CORS },
  })
}


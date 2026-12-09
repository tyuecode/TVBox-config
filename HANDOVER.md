# TVBox Mesh 项目交接

> 写给接手的新会话。看完这份就能继续工作，不需要重新摸索。
> 最后更新：2026-12-09

## 一句话说清

一个跑在 GitHub Actions + Cloudflare Worker 上的 TVBox 订阅源自动运维系统：
每天体检全部源，连续失败 7 天自动剔除，搜索不可用的源立即隔离，空缺从备源池补位。

**项目路径**：`D:\DeepSeekHarness\日常区\deliverable\tvbox-mesh-20261204`
**GitHub 仓库**：https://github.com/tyuecode/TVBox-config （公开）

---

## 当前状态（2026-12-09）

```
订阅：lite 36 源 / adult 54 源 / full 72 源
registry：active 58 / degraded 14 / polluting 10（共 82）
备源池：2 个候选
Worker：2026-12-09-d  kvOnly=true
KV 与仓库：完全对齐
确诊：diagnose 五组检查全部 ✓
```

**订阅地址**：
```
https://tyue.cc.cd/sub/lite.json
https://tyue.cc.cd/sub/adult.json
https://tyue.cc.cd/sub/full.json
```

### ⚠️ 即将发生的事

**12 个源的 `failStreak` 已经是 6**，下次体检（每天自动跑）会触发剔除：

```
wolong  dbzy  mozhua  wwzy  p2100  api_wwzy_tv
souavzyw_com  www_xxibaozyw_com  xiangjiaozyw_com
dadizy11_com  semaozy1_com  aosikazy_com
```

这些都是确认真死的（域名出售、403、530 等）。剔除后备源池只有 2 个候选，
**会净减 10 个源**。如果在意源数，需要先跑一次源发现补充池子。

---

## 架构

```
GitHub Actions（每天 01:10 CST，实际延迟 6-12 小时）
  ├─ 体检 82 个源（经 Cloudflare 中转）
  ├─ 状态机：7 天剔除 + 补位
  ├─ 生成三档订阅 → commit
  └─ POST /admin/push → Worker 写进 KV
                ↓
Cloudflare Worker（tyue.cc.cd）
  ├─ /sub/{tier}.json   读 KV 返回订阅
  ├─ /?url=<encoded>    中转源站请求
  ├─ /admin/push        接收订阅（ADMIN_TOKEN 校验）
  ├─ /version           部署自检
  └─ /health, /admin/whoami
                ↓
TVBox 拉订阅 → 每个源的请求都经 Worker 中转 → 源站
```

---

## 三个必须知道的设计决策

### 1. 订阅只从 KV 读，不回源

Worker 不从 `raw.githubusercontent.com` 读订阅。原因：该域名对 Cloudflare 极不稳定
（15 次请求 8 次超 30 秒），Cloudflare 边缘在 30s 硬切断，客户端拿到**半截 JSON**。

KV 有就返回，没有就明确 503。**不要加回源兜底**——试过，加了之后残缺响应依旧。

### 2. 体检必须走中转

用户实际路径是 `TVBox → Worker → 源站`，所以判定口径必须是「Worker 能否取到数据」。

实测对比：Actions 直连只能测出 44 个可用，经 Worker 能测出 61 个。
按直连结果剔除会误杀 17 个好源。

### 3. 连不上 ≠ 源已死

判定分三态：

| 判定 | 条件 | 处理 |
|---|---|---|
| `ok` | 列表+搜索都过 | 正常 |
| `dead` | 源站明确报错（4xx/5xx/网页） | failStreak +1 |
| `unknown` | 连不上（超时/网络） | **不计数** |

不这么区分的话，7 天后会把一批健康源批量误杀。

---

## 源的状态机

```
                  ┌── 确认死亡 ──> degraded ──连续7天──> purged（墓园，永久移出）
    active ───────┤                    ↑
                  │                    └── 恢复 ──┘
                  │
                  └── 搜索不可用 ──> polluting（移出订阅，不删源，修好自动回来）
```

`polluting` 有三种来源：
- **忽略搜索词**：搜什么都返回自己的内容（用不存在的词探测，正常源应返回 0）
- **搜索接口不通**：带 `wd=` 就 403/超时
- **搜不到内容**：连自己库里的标题都搜不到

---

## 目录结构

```
worker/src/index.js        504 行，Worker（中转+订阅+推送接收）
worker/README.md           网页部署步骤（不用命令行）
scripts/
  daily-check.mjs          每日主流程（体检验→状态机→生成订阅）
  diagnose.mjs             一条命令查全链路，排查先跑这个
  push-kv.mjs              推送订阅到 KV
  seed.mjs                 一次性初始化（三份配置→登记表）
  discover.mjs             源发现，从公开配置抓新源
  test-feeds.mjs           验证候选 feed 是否可用
  lib/health.mjs           单源探测（列表/搜索/自搜/污染四关）
  lib/probe.mjs            经中转的探测 + 三态归一
  lib/registry.mjs         状态机、剔除、补位
  lib/render.mjs           订阅生成（api 改写为中转地址）
  lib/config.mjs           读 relay.json / 环境变量
state/                     registry / pool / report / last-run
subscription/              lite / adult / full.json
config/relay.json          中转地址（公开信息，不是机密）
docs/pollution-analysis.md 污染源问题的完整数据
seed/                      三份原始配置（registry 损坏时重建用）
```

---

## 配置与凭证

| 项 | 位置 | 说明 |
|---|---|---|
| 中转地址 | `config/relay.json` → `relayBase` | `https://tyue.cc.cd` |
| ADMIN_TOKEN | Cloudflare Worker 变量（Secret）+ GitHub Secrets | 两处必须一致 |
| KV 绑定名 | Cloudflare Worker → Settings → Bindings | 建议 `SUB_KV`，代码也认 `KV`/`TVBOX_KV` |
| 本地令牌 | 仓库根 `.admin-token`（已 gitignore） | 注意：这个文件是早期留下的 36 字符旧令牌，**与 Worker 的 8 字符 ADMIN_TOKEN 不一致**，拿它推 KV 会 401。真正要用的令牌去 GitHub Secrets / Cloudflare 取 |

**令牌指纹**（用于核对）：`sha256_12 = 95db080a6e9e`，长度 8。

---

## 常用命令

```powershell
cd D:\DeepSeekHarness\日常区\deliverable\tvbox-mesh-20261204

# 排查（先跑这个）
node scripts/diagnose.mjs

# 本地跑一次体检（不写文件）
node scripts/daily-check.mjs --dry-run

# 正式跑体检（写文件）
node scripts/daily-check.mjs

# 推送订阅到 KV（需要令牌）
$env:ADMIN_TOKEN="xxx"; node scripts/push-kv.mjs

# 补充备源池
node scripts/discover.mjs

# 测试
node test/state-machine.test.mjs   # 104 项
node test/simulation.test.mjs      # 17 项
node test/worker.test.mjs          # 83 项
node test/probe-classify.test.mjs  # 18 项（探测分类，stub fetch 不联网）

# 推送代码（直接用系统代理，2026-12-09 核实）
# 本机 git 配了 http.proxy=https://127.0.0.1:10808，该代理存活时可正常 fetch/push。
# 注意：不要加 -c http.proxy= 去「绕过」它 —— 绕过之后反而 Connection was reset。
git push origin main

# 万一代理挂了、又确认直连可用时，再临时绕过：
# git -c http.proxy= -c https.proxy= push origin main
```

---

## 踩过的坑（不要重犯）

| 坑 | 教训 |
|---|---|
| 怀疑令牌配置，反复改了一下午 | **401 时先读鉴权代码**。真实原因是 `pathToken \|\| header` 的短路 bug：`/admin/push` 的路径第一段恒为 `"admin"`，真值短路了 header 读取 |
| 加了回源兜底以为能容错 | 主路径不可靠时，任何兜底都是把问题往后推。删掉兜底反而稳定 |
| 用 curl 压测得出「50% 残缺」 | 本机 curl 对跨境链路处理差，换 node fetch 后内容 100% 一致 |
| 只看 HTTP 状态码判定健康 | `wolongzyw.com` 返回 200 但内容是域名出售页；`iqiyizyapi.com` 标 `text/html` 但内容是真 JSON。**只认响应体** |
| discover 给新源写死 `tiers:['full']` | 三档是包含关系，只标 full 的候选补不了 lite/adult 空缺 |
| 只测列表不测搜索 | 11 个源列表正常但搜索返回 0，用户搜什么都出不来 |
| 把 429 当「源已死」 | 限流是**我们探得太勤**造成的。`apilyzy`/`adminqt` 稳定 429，但它们没死。已改成 `RATE_LIMITED` 走「不可达」通道，不计数 |
| 「连不上≠源已死」只在列表关贯彻了 | 搜索关漏了：搜索请求超时被判 `listonly` → **立即移出订阅**。实测 `dyttzy`（seed 源、列表稳定 20 条）就这样被误杀，下次恢复了才回来。已加 `UNREACHABLE_SEARCH` 判定 |
| 只测状态机不测 probe | 单测 128 项全绿，但 `probe.mjs` 里引用了没导入的函数，真跑直接炸。所以补了 `test/probe-classify.test.mjs`（stub fetch，18 项） |

---

## 已知限制

1. **Cloudflare 免费额度 10 万请求/天**。一次搜索 ≈ 源数 次请求。不要公开订阅地址。
2. **国内到 Cloudflare LAX 偶发 TLS 握手失败**（3-19 秒后 reset）。表现为 TVBox 首次拉订阅偶尔失败，重试即可。这不是项目问题。
3. **Actions cron 不保证准时**。配置 01:10 CST，实测延迟 6-12 小时，多在 07:00-13:39 跑。
4. **KV 是最终一致存储**。推送后约 60 秒全球生效。
5. **git push 需要重试**。国内直连 GitHub 偶发 reset。

---

## 合规

这些是第三方影视采集接口。项目不存储、不分发视频文件，只对公开 JSON 接口做可用性探测。
`adult`/`full` 档含成人内容源，`lite` 档不含（有代码级硬保护，即使数据出错也不会泄漏）。
是否使用请按所在地法律自行判断。

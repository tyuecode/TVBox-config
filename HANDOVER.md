# TVBox Mesh 项目交接

> 写给接手的新会话。看完这份就能继续工作，不需要重新摸索。
> 最后更新：2026-12-25

## 一句话说清

一个跑在 GitHub Actions + Cloudflare Worker 上的 TVBox 订阅源自动运维系统：
每天体检全部源，连续失败 7 天自动剔除，搜索不可用的源立即隔离，空缺从备源池补位。

**项目路径**：`D:\DeepSeekHarness\日常区\deliverable\tvbox-mesh-20261204`
**GitHub 仓库**：https://github.com/tyuecode/TVBox-config （公开）

---

## 当前状态（2026-12-25）

```
订阅：lite 30 源 / adult 47 源 / full 58 源
registry：active 58 / polluting 13 / purged 15（共 86）
备源池：3 个候选（api_juliang_live / lzzyapi_com / apibfzy_com，均已实测可用，待命）
Worker：2026-12-09-d  kvOnly=true
KV 与仓库：完全对齐（三档逐字节核对一致）
确诊：diagnose 五组检查全部 ✓
```

**订阅地址**：
```
https://tyue.cc.cd/sub/lite.json
https://tyue.cc.cd/sub/adult.json
https://tyue.cc.cd/sub/full.json
```

### 近期变化（2026-12-10 ~ 12-25）

- **12-10**：12 个 `failStreak=6` 的源如期被剔除，补位 3 个，三档落到 32/49/62。
  备源池被补空（0）。
- **12-11**：3 个 polluting 源恢复，一度回到 34/52/65；同日另一轮审计修了 `tierLoad`
  口径等（见下方「2026-12-11 审计结论」）。
- **12-16**：再剔除 2 个（`bdzy`、`lovedan_net`）。
- **12-25**：剔除 1 个（`www_maoyanzy_com`）。当日手动跑了两轮源发现，补进 3 个候选到池子。
- **目前没有逼近剔除的源**：58 个 active 的 `failStreak` 全是 0。
  13 个 polluting（移出订阅、不删源）里：4 个忽略搜索词
  （`zuid`、`zuidazy_co`、`wujin`、`wujinzy_com`）、8 个搜索接口不通、1 个自搜失败（`ffzy_tv`）。
- **注意**：`discover` 只在手动 `workflow_dispatch` 带 `discover=true` 时才跑；
  每日定时体检不会自动补池。池子补满后要记得适时手动跑一次，否则又会空。

---

## 架构

```
GitHub Actions（每天 01:10 CST，实际延迟 6-12 小时）
  ├─ 体检全部未剔除源（当前 71 个，经 Cloudflare 中转）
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

## ⚠️ 采集源生态已经迁移到 JS spider（2026-12-09 实测）

**这是接手后最容易误判的一件事。**源发现两次跑出 `0/50 通过`，
第一反应是「探测逻辑坏了」或「源全死了」，都不对。

对 19 个能解析的 feed 做了站点类型统计：

| 类型 | 含义 | 数量 | 占比 |
|---|---|---:|---:|
| `type:1` | CMS 采集接口（api.php 等），走 HTTP | 259 | 7% |
| `type:3` | JS spider，`api` 是 `csp_Douban` 这类**代码标识符** | 3335 | **92%** |
| 其他 | — | 30 | 1% |

几个极端例子：`gao/js.json` 的 298 个站点**全部是 type:3**；
`Lightconer/feimao.json` 的 40 个站点也全是 type:3。这两个 feed 提取出 0 个端点属正常。

**为什么本项目不收 type:3：**

1. 它的 `api` 不是 URL，是 spider 类名（`csp_Douban`），无法拼成可探测的 HTTP 地址
2. 要跑起来必须挂 JAR spider，而订阅里挂 spider 有代价：
   TVBox 启动时无条件下载 JAR，失败就弹「网络错误 jar load err」
   （原配置的 `cdn.gitcode.net/.../XC.jar` 已 NXDOMAIN，项目因此整段移除了 spider）
3. 实测 `gao/jar/pg.jar` 能下到（2.6MB，magic `504b0304` 是合法 JAR），
   但里面只有 `classes.dex` + parser/js，**没有 spider 类**；而且 dex 是 Android 格式，
   本项目也没有运行它的路径

**所以口径是：只收 type:1，用「先 JSON 结构、后正则兜底」提取。**
见 `scripts/discover.mjs` 的 `extractFromJson()`。

**这也是为什么源会越来越少**：能供给 type:1 的公开配置在萎缩。
2026-12-09 把 feed 从 17 个扩到 22 个、`MAX_NEW` 20→30、`PROBE_LIMIT` 60→100，
从 97 个候选里只捞到 2 个可用（`taopianapi_com` 30 条、`xkykmovie_com` 20 条）。
两个都不是 `.php` 结尾（`/cjapi/mc/vod/json.html`、`/api/maccms`），
旧的正则提取器根本提不到它们 —— 这就是改造的收益所在。

---

## 2026-12-11 审计结论

项目**不臃肿**：核心逻辑约 2000 行（worker 443 + lib 1276 + 入口 1434），
零运行时依赖，无框架。真正的问题不在代码量，在下面三处。

### 已修

| 问题 | 现象 | 处理 |
|---|---|---|
| **tierLoad 口径不一致**（真 bug） | 补位算档位负载时只排除 `purged`，漏了 `polluting`，而订阅渲染排除 `polluting`。实测 lite +4 / adult +4 / full +9，导致按错误数字判断缺口、补错档位 | `isSubscribable` 收拢到 `registry.mjs` 唯一定义，新增 `countTier()`，render 反向导入。回归用例 10g 直接断言 `countTier === renderTier 条数` |
| **relayUsable 名不符实** | 存的是 `directOnly`（直连不通但中转救回来数），字面却是「中转可用数」。历史值 `0,0,0,0,0,2` 易误读成「中转不可用」 | 改名 `relayRescued` |
| **registry 冗余** | `site.key/name/api` 与顶层 86/86 逐字重复，`type/searchable/...` 全是固定 1。69KB 里约 1/4 是重复 | 只留推不出来的 `ext`（51 条里 19 条 host 与 api 不同），其余由 `buildSite()` 现拼。**69KB → 42KB（-40%）**，迁移脚本 `migrate-registry.mjs` 幂等 |
| **墓园占 14%** | 12 条 purged 还带完整 tiers/site/lastCheck | 只留 `key/name/api/purgedAt/failStreak/死因/source` |
| **死代码** | `health.mjs` 的 `probeBatch`（43 行）无人调用，与 `probe.mjs` 的 `probeAll` 重复 | 删除 |
| **脚本重复** | `push-kv.mjs` / `diagnose.mjs` 各写一份 fetch 重试 + sha256 | 抽到 `scripts/lib/http.mjs` |

**重构安全网**：迁移前后三档订阅输出**逐字节一致**（已核对），
测试从 132 项增至 **161 项**（新增 10g/10h/10i/10j/10k）。

### 未修（需要你决定）

**Worker 对源站请求零缓存** —— `handleProxy` 直接 fetch 转发，实测
`cf-cache-status: DYNAMIC`（未缓存）。影响：

- full 档 65 个源，**一次搜索 = 65 次回源请求**
- 10 万免费额度 ≈ 每天 1538 次搜索
- 每次搜索延迟 = 65 个源站真实延迟之和

源站列表数据变化是小时级，缓存 30~60 秒完全安全。这是「低改动、高收益」项，
但需要重新在 Cloudflare Dashboard 粘贴部署 Worker，故暂缓。

### 已知的架构约束（不是 bug）

- **源数会持续缓降**：type:1 供给在萎缩，池子 2026-12-11 已补空（0 个）。
  2026-12-25 手动跑两轮源发现补进 3 个候选（`api_juliang_live`、`lzzyapi_com`、`apibfzy_com`）。
  这是生态趋势，不是代码问题。
- **中转是单点**：Worker 挂了订阅全挂。但订阅本身存 KV，Worker 只负责转发，
  风险可控。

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
  discover.mjs             源发现（优先按 JSON 结构取 type:1，正则兜底）
  test-feeds.mjs           验证候选 feed 是否可用
  migrate-registry.mjs     一次性迁移：去 site 冗余、瘦身墓园（幂等）
  lib/health.mjs           单源探测（列表/搜索/自搜/污染四关）
  lib/probe.mjs            经中转的探测 + 三态归一
  lib/registry.mjs         状态机、剔除、补位、isSubscribable/countTier 唯一口径
  lib/render.mjs           订阅生成（buildSite 合成 + api 改写为中转地址）
  lib/config.mjs           读 relay.json / 环境变量
  lib/http.mjs             带重试的 fetch + sha256/令牌指纹（diagnose/push-kv 共用）
state/                     registry / pool / report / last-run
subscription/              lite / adult / full.json
config/relay.json          中转地址（公开信息，不是机密）
config/discovery-feeds.json 源发现用的 22 个公开配置
docs/pollution-analysis.md 污染源问题的完整数据
seed/                      三份原始配置（registry 损坏时重建用）
```

> **registry 格式约定（2026-12-11 起）**：只存 `ext`，不存 `site` 对象。
> `site` 由 `render.buildSite()` 从顶层字段现拼。
> 墓园记录只有 `key/name/api/purgedAt/failStreak/死因/source`，
> `validateRegistry()` 对墓园放宽检查（不要求 tiers）。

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
node test/state-machine.test.mjs   # 161 项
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
| 「发现为 0」就以为探测器坏了 | 先反测已知活跃源（`dyttzy`/`bfzy` 判 ok 说明探测器好的），再去查提取器。真因是 92% 的站点已转 `type:3` JS spider |
| 以为扩 feed 就能补池子 | 从 17 扩到 22 个 feed，97 个候选里只捞出 2 个可用。**供给在萎缩，不是 feed 不够多** |
| 973a1b4 以为修好了档位 bug | 只改了默认值那半边，`tiers \|\| ...` 仍然短路。每个 feed 都写着 `tiers:["full"]`，所以 bug 一直在。验证方式：看真实 `pool.json` 里合格候选有没有 `lite` |
| 同一语义写两遍 | 补位算负载自己写 `status !== PURGED`，渲染那边排除 `polluting`，两边口径分叉了两个月没人发现。**状态语义只能有一个定义处**，现在收拢到 `isSubscribable` |
| 瘦身墓园后忘了改校验 | 剔除时删掉 `tiers`，但 `validateRegistry` 仍要求所有源有 `tiers` → 下一次体检直接 `exit 1`。改动数据结构必须同步检查所有读取方 |
| 以为「没提交」=「没跑」 | 本地 `origin/main` 引用过期，我据此判断 12-10/12-11 的 Actions 没产生提交，实际两次都跑了。**判断远程状态前先 `git fetch`** |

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

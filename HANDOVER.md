# TVBox Mesh 项目交接

> 写给接手的新会话。看完这份就能继续工作，不需要重新摸索。
> 最后更新：2026-12-09

## 一句话说清

一个跑在 GitHub Actions + Cloudflare Worker 上的 TVBox 订阅源自动运维系统：
每天体检全部源，连续失败 7 天自动剔除，搜索不可用的源立即隔离，空缺从备源池补位。

**项目路径**：`D:\DeepSeekHarness\日常区\deliverable\tvbox-mesh-20261204`
**GitHub 仓库**：https://github.com/tyuecode/TVBox-config （公开）

---

## 当前状态（2026-12-09 晚，源发现改造后）

```
订阅：lite 36 源 / adult 55 源 / full 73 源
registry：active 57 / degraded 15 / polluting 10（共 82）
备源池：3 个候选（均已验证可用，待命）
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

### ⚠️ 即将发生的事

**12 个源的 `failStreak` 已经是 6**，下次体检（每天自动跑）会触发剔除：

```
wolong  dbzy  mozhua  wwzy  p2100  api_wwzy_tv
souavzyw_com  www_xxibaozyw_com  xiangjiaozyw_com
dadizy11_com  semaozy1_com  aosikazy_com
```

这 12 个我经中转逐个复核过，**0/12 可用**，死法对得上（域名出售页 / 530 / 返回网页 / RSS）。
剔除它们是正确的。备源池现在有 3 个候选，剔除 12 个最多补 3 个，
**净减 9 个**，预期落到 lite 33 / adult 49 / full 64 左右。

用户已确认**接受这个净减**（2026-12-09）。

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
| 「发现为 0」就以为探测器坏了 | 先反测已知活跃源（`dyttzy`/`bfzy` 判 ok 说明探测器好的），再去查提取器。真因是 92% 的站点已转 `type:3` JS spider |
| 以为扩 feed 就能补池子 | 从 17 扩到 22 个 feed，97 个候选里只捞出 2 个可用。**供给在萎缩，不是 feed 不够多** |
| 973a1b4 以为修好了档位 bug | 只改了默认值那半边，`tiers \|\| ...` 仍然短路。每个 feed 都写着 `tiers:["full"]`，所以 bug 一直在。验证方式：看真实 `pool.json` 里合格候选有没有 `lite` |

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

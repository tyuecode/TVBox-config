# TVBox Mesh

TVBox 订阅源托管。每天自动体检，连续 7 天失败自动剔除，搜索不可用的源立即隔离，空缺由备源池补位。

**订阅里每个源都经你自己的 Cloudflare Worker 中转**——这是它和普通配置仓库的核心区别。

```
GitHub Actions ──体检──> state/ + subscription/*.json ──commit──> GitHub
                                                                    │
TVBox ──拉订阅──> Cloudflare Worker ──读──> GitHub 上的订阅文件  <────┘
  └────播放/搜索──────> Worker ──────> 源站
```

---

## 用法

订阅地址（三档任选）：

```
https://tyue.cc.cd/sub/lite.json     29 源，无成人
https://tyue.cc.cd/sub/adult.json    46 源，含成人
https://tyue.cc.cd/sub/full.json     59 源
```

TVBox → 设置 → 配置地址 → 粘贴上面的 URL → 确定。

> 源数每天都在变（剔除/补位），以 `/sub/xxx.json` 实际返回为准。

---

## 三个设计要点

### 1. 必须中转

用户请求路径是 `TVBox → Worker → 源站`，所以订阅里的 api 全部改写成中转地址：

```json
"api": "https://tyue.cc.cd/?url=http%3A%2F%2Fcaiji.dyttzyapi.com%2Fapi.php%2Fprovide%2Fvod%2F"
```

不这么做的后果（第一版踩过）：Actions 直连只能测出 44 个可用，但订阅里放直连地址，用户实际也只有 44 个能用——**测的时候走中转、用的时候走直连，自相矛盾**。

实测对比：

| 路径 | 可用数 |
|---|---:|
| 直连 | 44 |
| 经 Worker | 61 |

很多源（如 `cj.lziapi.com`）DNS 正常但 TCP 443 超时，是 IP 层不通，只有中转能救。

**代价**：所有流量走你的 Cloudflare 免费额度（10 万请求/天，一次搜索 ≈ 源数 次）。不要公开订阅地址。
### 2. 判定标准：不信状态码，只认响应体

这些采集站的 HTTP 头不可信：

| 源 | HTTP | 实际内容 |
|---|---:|---|
| `wolongzyw.com` | 200 | 域名出售页 |
| `p2100.net` | 200 | 6 字节 `closed` |
| `iqiyizyapi.com` | 200 | 标 `text/html` 但内容是真 JSON |

判据：`200` + body 以 `{` 开头 + 能 `JSON.parse` + `.list` 非空。

而且要测**搜索**，不只测列表——有 11 个源列表正常但搜索返回 0 条，用户搜什么都出不来。

### 3. 连不上 ≠ 源已死

体检跑在特定网络上。某网络连不上，不代表源死了。实测 23 个源在 Actions 里完全不通但经 Worker 可用。

所以判定分三态，其中「连不上」**不计入剔除天数**：

| 判定 | 条件 | 处理 |
|---|---|---|
| `ok` | 列表+搜索都过 | 正常 |
| `dead` | 明确报错（4xx/5xx/网页） | failStreak +1 |
| `unknown` | 连不上（超时/网络） | **不计数**，只记 unreachableStreak |

不这么做的话，7 天后会把 23 个好源批量误杀。

---

## 源的状态

```
                  ┌── 确认死亡 ──> degraded ──连续7天──> purged（墓园，不再出订阅）
    active ───────┤                    ↑
                  │                    └── 恢复 ──┘
                  │
                  └── 搜索不可用 ──> polluting（移出订阅，不删源，修好自动回来）
```

| 状态 | 含义 | 在订阅里 |
|---|---|---|
| `active` | 正常 | ✅ |
| `degraded` | 本次失败，未满 7 天（容忍抖动） | ✅ |
| `purged` | 连续 7 天确认死亡 | ❌ 永久 |
| `polluting` | 搜索不可用 | ❌ 源站修好则恢复 |

`polluting` 单独成一类，因为它不该被 7 天剔除——这类源活着、列表正常，只是搜索废了。剔除前会清零 `failStreak`，避免之后累积误删。

---

## 搜索不可用的三种源

实测 71 个源里 13 个（18%）搜索有问题，分三类：

| 类型 | 特征 | 检测方法 |
|---|---|---|
| 忽略搜索词 | 搜什么返回什么 | 用不存在的词搜，仍返回内容 |
| 搜索接口被封 | 带 `wd=` 就 403 | 带关键词请求返回非 200 |
| 搜不到内容 | 连自己的标题都搜不到 | 从它列表取真实标题反搜 |

**最可靠的判据是「不存在的词」**：

```
zuid:  wd=庆余年      → 20 条，0 命中
       wd=xyzabc123  → 20 条，0 命中   ← 不存在的词也返回 20 条
```

47 个正常源用同样的词全部返回 0 条，零误判。

效果：订阅 71 → 59 源，但**每个都真的能用**，完全无关的源 4 → 0，搜索命中率 62.2% → 67.2%。

---

## 三档订阅

严格包含关系 `lite(29) ⊂ adult(46) ⊂ full(59)`，只有 `sites` 不同，`lives`/`parses`/`flags` 共用。

`lite` 档有第二道闸：即使数据出错，成人源也不会泄漏进去。

> 源数会随体检变化。上面的数字是 2026-12-09 的快照。

---

## 部署

**Worker 部分全程在 Cloudflare Dashboard 网页操作，不用命令行** —— 详见 [worker/README.md](worker/README.md)。

概述：

| 步骤 | 操作 |
|---|---|
| 1 | Workers & Pages → KV → 建命名空间 `tvbox-mesh-kv` |
| 2 | 打开现有 Worker → Edit code → 粘贴 `worker/src/index.js` → Deploy |
| 3 | Settings → Bindings → 加 KV，变量名填 **`SUB_KV`** |
| 4 | Settings → Variables → 加 `SUB_REPO`=`tyuecode/TVBox-config`、`SUB_BRANCH`=`main`、`ADMIN_TOKEN`=<随机串，选 Secret> |
| 5 | Settings → Domains & Routes → 确认绑定了 `tyue.cc.cd` |
| 6 | GitHub 仓库 Settings → Secrets → 加 `ADMIN_TOKEN`（值与上面一致） |
| 7 | Actions → Run workflow 跑一次，它会自动推 KV |

之后每天由 Actions 自动体检 + 自动推送，你不需要再管。

> 定时任务 `cron: '10 17 * * *'` = 北京时间 01:10，但 GitHub 的 cron 是排队执行，
> **实测延迟 6~12 小时**，实际多在 07:00-13:39 之间跑。

---

## 为什么订阅只从 KV 读，且不设回源兜底

Worker 早期版本每次请求都回源 `raw.githubusercontent.com`。2026-12-09 实测该域名对 Cloudflare 极不稳定：

```
15 次请求里 8 次超过 30 秒
```

Cloudflare 边缘在 30s 硬切断连接，客户端收到**半截 JSON**（实测 345 / 4451 / 5476 / 7447 字节），TVBox 解析失败。

于是改成 **Actions 每天体检完 POST 到 `/admin/push` 写进 KV**，订阅端点读 KV。

但保留"KV 读不到就回源"的兜底后，问题依旧——连续 10 次请求的实测：

| 档位 | 完整响应 | 平均耗时 |
|---|---:|---:|
| lite | 3 / 10 | 27.0s |
| adult | 6 / 10 | 16.9s |
| full | 6 / 10 | 16.0s |

原因是两个问题叠加：

1. **KV 是最终一致存储**，写入后传播需要时间，读请求落到未同步节点会读不到
2. 读不到就落到回源兜底，而**回源本身不可靠**，于是又产生残缺响应

试过加边缘缓存（`caches.default`），对合成 cache key 不稳定，没有改善。

**最终决策：彻底去掉回源兜底。** KV 有就返回，没有就返回明确的 503。

| 情况 | 行为 |
|---|---|
| KV 有数据 | 200 + 完整 JSON |
| KV 没绑 | 503 `KV not bound` |
| KV 该档为空 | 503 `KV empty for this tier` |
| KV 内容残缺 | 503 `KV content is not valid JSON` |

宁可让 TVBox 显示"配置地址无效"，也不让它拿到半截 JSON 后表现得更隐蔽（有的源能播、有的不能，用户以为是源的问题）。

**保障链条**：Actions 每天推送后会立刻读回验证，写失败时 Actions 会标红，所以"KV 为空"是异常状态而不是常态。

`/admin/push` 有三道校验：`ADMIN_TOKEN` 匹配、拒绝空 sites、档位名合法。

---

## 关于定时任务

`cron: '10 17 * * *'` = UTC 17:10 = **北京时间 01:10**。

但 GitHub 的 cron 是排队执行，**实测延迟 6~12 小时**，实际多在 07:00-13:39 之间跑。这不影响功能（每天一次），但别指望准点。

---

## 测试

```powershell
node test/state-machine.test.mjs   # 99 项：状态机、剔除、补位、污染
node test/simulation.test.mjs      # 17 项：8 天闭环模拟
node test/worker.test.mjs          # 67 项：路由、中转、KV、push、残缺响应
```

关键用例：

- 23 个「直连不通但中转可用」的源连测 10 天，一个不删
- 污染源标记 30 天不会被误剔除
- 剔除 1 个只补 1 个，源总数不膨胀
- 上游返回半截 JSON 必须拒绝（实测踩过 345 字节残缺响应）
- KV 里存了脏数据时必须丢弃并回源
- 推送空 sites 必须拒绝（否则会把用户订阅清空）
- TVBox 把 `ac`/`wd` 拼在外层时，地址还原成 `?ac=` 不是 `&ac=`

---

## 目录

```
.github/workflows/
  daily-check.yml                   每日体检 + 自动 commit + 推送 KV
  diagnose.yml                      手动诊断（跑 scripts/diagnose.mjs）
worker/
  src/index.js                      中转 + 订阅托管 + 推送接收
  wrangler.toml                     仅 wrangler CLI 部署时需要
  README.md                         网页部署步骤
config/
  relay.json                        中转地址（公开信息，不是机密）
  discovery-feeds.json              源发现用的公开配置列表
scripts/
  seed.mjs                          一次性：三份配置 → 登记表
  daily-check.mjs                   每日主流程
  push-kv.mjs                       把订阅 POST 到 Worker 的 KV
  diagnose.mjs                      一条命令查清全链路状态
  discover.mjs                      从公开配置抓新源（可选）
  test-feeds.mjs                    验证候选 feed 是否可用
  lib/config.mjs                    读 relay.json / 环境变量
  lib/health.mjs                    单源探测与判定（列表/搜索/自搜/污染）
  lib/probe.mjs                     经中转的探测 + 三态归一
  lib/registry.mjs                  状态机、剔除、补位
  lib/render.mjs                    订阅生成（api 改写为中转地址）
state/
  registry.json                     源登记表
  pool.json                         备源池
  report.json                       体检历史（90 天）
  last-run.json                     最近一次运行详情
subscription/                       lite / adult / full.json
docs/pollution-analysis.md          污染源问题的完整数据与方案
seed/                               三份原始配置（初始化用）
```

---

## 排查

**先跑一条命令：**

```powershell
node scripts/diagnose.mjs
```

它会依次检查 Worker 版本、端点、令牌一致性、KV 内容、中转，有问题的地方标 ✗ 并给处理建议。

**订阅拉不下来**
先打 `https://你的域名/health`，应返回 `OK`。不通说明 Worker 挂了或域名没绑好。

**某个源搜不到东西**
它在 `state/registry.json` 里的状态。`polluting` = 搜索不可用已隔离，`degraded` = 正在计天。

**可用数突然掉很多**
看 `state/last-run.json` 的 `unknownKeys`。大量 unknown 通常是 Worker 或网络问题，不是源死了——这些不计入剔除。

**想手动触发体检**
Actions → TVBox Mesh Daily Check → Run workflow（可勾 `dry_run` 只看不写）。

---

## 合规

这些是第三方影视采集接口。项目**不存储、不分发任何视频文件**，只对公开 JSON 接口做可用性探测并聚合元数据。

`adult`/`full` 档含成人内容源。是否使用请按你所在地法律自行判断。

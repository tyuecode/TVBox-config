# TVBox Mesh

TVBox 订阅源托管。每天自动体检，连续 7 天失败自动剔除，搜索不可用的源立即隔离，空缺从备源池补位。

**订阅里每个源都经你自己的 Cloudflare Worker 中转**——这是它和普通配置仓库的核心区别。

```
GitHub Actions ──体检──> subscription/*.json ──push──> Cloudflare KV
                                                          │
TVBox ──拉订阅──> Worker ──读──> KV                      <─┘
  └────播放/搜索──────> Worker ──────> 源站
```

---

## 用法

```
https://tyue.cc.cd/sub/lite.json     lite 档，无成人
https://tyue.cc.cd/sub/adult.json    adult 档，含成人
https://tyue.cc.cd/sub/full.json     full 档
```

TVBox → 设置 → 配置地址 → 粘贴 → 确定。

源数每天随体检变化，以实际返回为准。

---

## 三个设计要点

### 1. 必须中转

订阅里每个 `api` 都改写成了中转地址：

```json
"api": "https://tyue.cc.cd/?url=http%3A%2F%2Fcaiji.dyttzyapi.com%2Fapi.php%2Fprovide%2Fvod%2F"
```

因为用户实际路径是 `TVBox → Worker → 源站`，体检口径必须和这个一致。很多源（如 `cj.lziapi.com`）DNS 正常但 TCP 443 超时，是 IP 层不通，只有中转能救。

**代价**：流量走 Cloudflare 免费额度（10 万请求/天，一次搜索 ≈ 源数 次）。不要公开订阅地址。

### 2. 只认响应体，不信状态码

这些采集站的 HTTP 头不可信：

| 源 | HTTP | 实际内容 |
|---|---:|---|
| `wolongzyw.com` | 200 | 域名出售页 |
| `p2100.net` | 200 | 6 字节 `closed` |
| `iqiyizyapi.com` | 200 | 标 `text/html` 但内容是真 JSON |

判据：`200` + body 以 `{` 开头 + 能 `JSON.parse` + `.list` 非空。

而且要测**搜索**，不只测列表——有源列表正常但搜索返回 0 条，用户搜什么都出不来。

### 3. 连不上 ≠ 源已死

体检跑在 Actions 机房，某网络连不上不代表源死了。

| 判定 | 条件 | 处理 |
|---|---|---|
| `ok` | 列表+搜索都过 | 正常 |
| `dead` | 源站明确报错（4xx/5xx/网页） | failStreak +1 |
| `unknown` | 连不上（超时/网络/**429 限流**） | **不计数** |

不区分的话，7 天后会把一批健康源批量误杀。

**429 特别说明**：限流是我们探得太勤造成的（一天 82 个源、并发 8，每个源还要打 4~5 次请求），
不是源站挂了。所以它走 `unknown` 通道，连 `unreachableStreak` 都不涨，状态原封不动。

**搜索关同样适用**：搜索请求这一次超时，不等于搜索接口坏了。
只有明确的 4xx / 非 JSON / 空结果才判「搜索不可用」；超时判 `unknown`，源留在订阅里。

---

## 源的状态

```
                  ┌── 确认死亡 ──> degraded ──连续7天──> purged（永不出订阅）
    active ───────┤                    ↑
                  │                    └── 恢复 ──┘
                  │
                  └── 搜索不可用 ──> polluting（移出订阅，不删源，修好自动回来）
```

`polluting` 有三种来源：

| 类型 | 特征 | 检测方法 |
|---|---|---|
| 忽略搜索词 | 搜什么返回什么 | 用不存在的词搜，仍返回内容 |
| 搜索接口被封 | 带 `wd=` 就 403 | 带关键词请求返回非 200 |
| 搜不到内容 | 连自己的标题都搜不到 | 从它列表取真实标题反搜 |

最可靠的判据是「不存在的词」——正常源应该返回 0 条，返回内容的说明压根不看 `wd` 参数。

---

## 三档订阅

严格包含 `lite ⊂ adult ⊂ full`，只有 `sites` 不同，`lives`/`parses`/`flags` 共用。

`lite` 档有代码级硬保护：即使数据出错，成人源也不会泄漏进去。

---

## 订阅为什么只从 KV 读

Worker 不回源 GitHub。`raw.githubusercontent.com` 对 Cloudflare 极不稳定（15 次请求 8 次超 30 秒），Cloudflare 边缘在 30s 硬切断，客户端会拿到**半截 JSON**，TVBox 解析失败。

KV 有就返回，没有就明确 503：

| 情况 | 行为 |
|---|---|
| KV 有数据 | 200 + 完整 JSON |
| KV 没绑 | 503 `KV not bound` |
| KV 该档为空 | 503 `KV empty for this tier` |
| KV 内容残缺 | 503 `KV content is not valid JSON` |

明确报错比半截 JSON 好——后者表现为"有的源能播有的不能"，会被误认为是源的问题。

---

## 部署

Worker 部分全程在 Cloudflare Dashboard 网页操作，不用命令行。详细步骤见 [worker/README.md](worker/README.md)。

| 步骤 | 操作 |
|---|---|
| 1 | Workers & Pages → KV → 建命名空间 |
| 2 | 打开 Worker → Edit code → 粘贴 [worker/src/index.js](worker/src/index.js) → Deploy |
| 3 | Settings → Bindings → 加 KV，变量名填 **`SUB_KV`** |
| 4 | Settings → Variables → 加 `SUB_REPO`、`SUB_BRANCH`、`ADMIN_TOKEN`（选 Secret） |
| 5 | Settings → Domains & Routes → 确认绑定了自定义域名 |
| 6 | GitHub 仓库 Settings → Secrets → 加 `ADMIN_TOKEN`（与上面一致） |
| 7 | Actions → Run workflow 跑一次，它会自动推 KV |

之后每天由 Actions 自动体检 + 自动推送。

> cron 配置的是北京时间 01:10，但 GitHub 的 cron 是排队执行，实测延迟 6~12 小时，多在 07:00-13:39 跑。

---

## 排查

```powershell
node scripts/diagnose.mjs
```

一条命令检查 Worker 版本、端点、令牌一致性、KV 内容、中转，有问题标 ✗ 并给处理建议。

其他常用命令：

```powershell
node scripts/daily-check.mjs --dry-run   # 本地跑体检，不写文件
$env:ADMIN_TOKEN="xxx"; node scripts/push-kv.mjs   # 手动推 KV
node scripts/discover.mjs                # 补充备源池
DRY_RUN=1 node scripts/discover.mjs      # 只看能发现什么，不写 pool.json
```

> 源发现只收 `type:1`（CMS 采集接口）。公开配置里 92% 的站点已经改成
> `type:3`（JS spider），那些需要 JAR，本项目不挂 spider，收了也用不了。
> 详见 [HANDOVER.md](HANDOVER.md) 的「采集源生态」一节。

---

## 测试

```powershell
node test/state-machine.test.mjs   # 161 项：状态机、剔除、补位、污染、限流、档位口径
node test/simulation.test.mjs      # 17 项：8 天闭环模拟
node test/worker.test.mjs          # 83 项：路由、中转、KV、push
node test/probe-classify.test.mjs  # 18 项：探测分类（stub fetch，不联网）
```

关键用例：

- 「直连不通但中转可用」的源连测 10 天，一个不删
- 污染源标记 30 天不会被误剔除
- 剔除 N 个最多补 N 个，源总数不膨胀
- KV 里存了残缺数据必须拒绝，且不尝试回源
- TVBox 把 `ac`/`wd` 拼在外层时，地址还原成 `?ac=` 不是 `&ac=`
- 被 429 限流的源连测 10 天，一个不剔（限流是探得勤，不是源死）
- 发现的新源档位不被 feed 的 `tiers` 带偏（否则补不进 lite）
- `countTier()` 的结果必须等于 `renderTier()` 实际输出的条数
- 搜索这一次超时不算搜索已坏，源留在订阅里

---

## 目录

```
.github/workflows/
  daily-check.yml      每日体检 + commit + 推 KV
  diagnose.yml         手动诊断
worker/src/index.js    中转 + 订阅托管 + 推送接收
worker/README.md       网页部署步骤
scripts/
  daily-check.mjs      每日主流程
  diagnose.mjs         全链路诊断
  push-kv.mjs          推送订阅到 KV
  seed.mjs             一次性初始化
  discover.mjs         源发现（优先按 JSON 结构取 type:1，正则兜底）
  test-feeds.mjs       验证候选 feed
  lib/                 health / probe / registry / render / config
state/                 registry / pool / report / last-run
subscription/          三档订阅
config/relay.json      中转地址
config/discovery-feeds.json  源发现用的 22 个公开配置
docs/                  污染源分析
seed/                  三份原始配置（registry 损坏时重建用）
```

---

## 合规

这些是第三方影视采集接口。项目不存储、不分发视频文件，只对公开 JSON 接口做可用性探测。

`adult`/`full` 档含成人内容源，`lite` 档不含。是否使用请按所在地法律自行判断。

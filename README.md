# TVBox Mesh — 源托管与自动运维（方案 A：全流量走 Cloudflare）

每天体检全部源，连续失败 7 天自动剔除，从备源池补位。**订阅里每个源的请求都经你自己的 Cloudflare Worker 中转。**

## 为什么必须中转

这是整个项目最重要的一条，也是第一版设计踩过的坑。

用户的实际请求路径是：

```
TVBox  →  你的 Worker  →  源站
```

2026-12-04 实测 71 个源：

| 路径 | 可用数 |
|---|---:|
| Actions 机房直连 | **44** |
| 经 Cloudflare Worker | **61** |

差 17 个源。根因：`cj.lziapi.com` 这类站 DNS 解析正常（`103.252.115.169`），但 **TCP 443 直接超时**，是 IP 层不通。

第一版把体检做成「双通道救回来」，但订阅里放的是**直连地址**。结果：体检说 61 个健康，TVBox 实际只有 44 个能用——**测的时候走中转，用的时候走直连，自相矛盾**。

现在的做法：**订阅里每个 api 都改写成中转地址**。

```json
{
  "key": "dyttzy",
  "api": "https://tyue.cc.cd/?url=http%3A%2F%2Fcaiji.dyttzyapi.com%2Fapi.php%2Fprovide%2Fvod%2F"
}
```

实测效果：`dyttzy / lzi / bfzy / ukuapi / 1080zyk / yzzy` 这 6 个 Actions 直连全不通的源，用中转地址请求**全部返回 200 且有结果**。

---

## 判定口径 = 使用口径

### 只测列表会漏判

2026-12-04 实测 71 个源里有 **11 个**：

| 源 | 裸请求（列表） | `?wd=你好`（搜索） |
|---|---|---|
| `jisu` | 20 条，total 118293 | **0 条** |
| `wujin` | 20 条，total 126544 | **0 条** |
| `guangsuapi` | 20 条，total 119962 | **0 条** |
| `tyyszy` | 20 条，total 77976 | **0 条** |

用这些源自己库里**真实存在的片名**去搜，也是 0 条（实测 `觉醒天赋：斩杀第二季`、`原声带`、`FX战士久留美` 全部无结果）。

这类源在 TVBox 里是废的——用户搜任何东西都不会有结果。只测列表会把它们判成健康。

**所以判定分两级**：先测列表，通过后再测搜索，两个都过才算 `ok`。

### 三态判定

| 判定 | 条件 | 处理 |
|---|---|---|
| `ok` | 列表 + 搜索都返回非空 list | 清零，active |
| `dead` | 明确报错（4xx/5xx/网页/有列表但搜不到） | failStreak + 1 |
| `unknown` | 连不上（超时/网络） | **不计入 failStreak** |

第三条是防误杀护栏。2026-12-04 实测 23 个源在 Actions 直连完全不通，若按「连不上=死」处理，第 7 天会集体误杀。

### 其他实测踩到的坑

| 现象 | 结论 |
|---|---|
| `iqiyizyapi.com` 返回合法 JSON 但标 `text/html` | 不能信 Content-Type |
| `wolongzyw.com` 返回 200 但内容是**域名出售页** | 不能信 HTTP 状态码 |
| `p2100.net` 返回 200 但只有 6 字节 `closed` | 同上 |
| 滴滴/虎牙/大地首次探测失败，重测 3 次全通 | **必须重试**，否则 7 天误杀 |
| `raw.githubusercontent.com` 国内超时 15s | 不用它做分发 |

---

## 架构

```
GitHub Actions（每天 01:10 CST）
  ├─ 体检：经 Worker 测列表 + 搜索
  ├─ 状态机：7 天剔除 + 备源补位
  └─ 生成订阅（api 全部改写为中转地址）→ commit
                    ↓
Cloudflare Worker
  ├─ /sub/lite|adult|full.json   读仓库订阅并返回（边缘缓存 5 分钟）
  └─ /?url=<encoded>             中转所有源请求
```

**一个 Worker 同时干中转和托管**，不依赖 jsDelivr 或任何第三方 CDN。

---

## 状态机

```
        ┌──────────┐  确认死亡   ┌──────────┐
        │  active  │───────────>│ degraded │
        └──────────┘             └──────────┘
             ^                        │ 连续 7 天
             │ 恢复                    v
             └─────────────────── ┌──────────┐
                                 │  purged  │ 进墓园，不再出订阅
                                 └──────────┘
                                        │
                          备源池补位（数量 = 剔除数）
```

- `degraded` 期间**仍留在订阅里**，容忍单日抖动
- `purged` 进墓园保留记录，便于排查
- 补位数量 = 剔除数量，源总数不膨胀

## 三档订阅

`lite(35) ⊂ adult(54) ⊂ full(71)`，`lite` 有第二道闸：即使数据出错，成人源也不会进。

---

## 部署

### 1. 建仓库（必须公开）

Worker 需要读 `raw.githubusercontent.com`，需公开仓库。

### 2. 部署 Worker

把 `worker/` 下的东西部署上去：

```powershell
cd worker
npm i -D wrangler
npx wrangler login
```

改 `wrangler.toml`：

```toml
[vars]
SUB_REPO = "你的用户名/你的仓库名"
SUB_BRANCH = "main"
ACCESS_TOKEN = ""        # 留空=公开；建议填一串随机字符
```

```powershell
npx wrangler deploy
```

**绑自定义域名**（必做）：Dashboard → Workers → Triggers → Custom Domains。`*.workers.dev` 在国内大概率不可达。

### 3. 配 Secret

仓库 Settings → Secrets and variables → Actions：

| Secret | 值 |
|---|---|
| `FALLBACK_URL` | `https://你的域名`（不带末尾斜杠也可） |
| `FALLBACK_TOKEN` | 与 Worker 的 `ACCESS_TOKEN` 一致；未设则留空 |

### 4. 首次初始化

```powershell
node scripts/seed.mjs
FALLBACK_URL="https://你的域名" node scripts/daily-check.mjs --dry-run
```

确认没问题后 commit + push。

### 5. TVBox 填订阅

```
https://你的域名/sub/lite.json
https://你的域名/sub/adult.json
https://你的域名/sub/full.json
```

设了 `ACCESS_TOKEN` 的话加 `?token=你的令牌`。

首页 `https://你的域名/` 会列出所有地址。

---

## 额度

所有源流量走 Cloudflare 免费额度：**10 万请求/天**。

| 项 | 估算 |
|---|---|
| 一次搜索 | ≈ 源数量（lite 35 / full 71）次请求 |
| 理论上每天可搜 | 约 1400 次（full 档） |
| 订阅拉取 | 每次 1 请求，边缘缓存 5 分钟 |

个人用绰绰有余。**但订阅地址不能公开**，否则会被白嫖并耗尽额度——这也是建议设 `ACCESS_TOKEN` 的原因。

---

## 测试

```powershell
node test/state-machine.test.mjs   # 72 项，逻辑与判定
node test/simulation.test.mjs      # 17 项，8 天闭环模拟
node test/worker.test.mjs          # 38 项，路由与中转
```

关键用例：

- 23 个「直连不通但中转可用」的源连测 10 天，**一个都不删**
- 剔除 1 个只补 1 个，源总数不膨胀
- TVBox 把 `ac`/`wd` 拼在外层时，地址还原成 `?ac=` 而不是 `&ac=`
- 订阅里每个 api 都必须以 Worker 域名开头（护栏，不通过直接 exit 1）
- 成人源永不进 `lite` 档
- 墓园源不出现在任何订阅里

---

## 目录

```
.github/workflows/daily-check.yml   每日 01:10 CST
worker/
  src/index.js                      中转 + 订阅托管
  wrangler.toml
config/discovery-feeds.json         源发现用的公开配置
scripts/
  seed.mjs                          一次性：三份配置 → 登记表
  daily-check.mjs                   每日主流程
  discover.mjs                      源发现（可选）
  lib/health.mjs                    单源探测（列表 + 搜索）
  lib/probe.mjs                     中转探测 + 三态判定
  lib/registry.mjs                  状态机、剔除、补位
  lib/render.mjs                    订阅生成（api 改写为中转地址）
state/
  registry.json                     源登记表
  pool.json                         备源池
  report.json                       体检历史 90 天
subscription/
  lite.json / adult.json / full.json
seed/                               三份原始配置（初始化用）
```

---

## 排查

**订阅里某个源没结果**
先在浏览器打开 Worker 首页，把该源的原始地址套进 `?url=` 手测。如果直接能出结果但搜索为空，说明它不支持搜索，会被下次体检剔掉。

**可用数突然掉很多**
看 `state/last-run.json` 的 `unknownKeys`。大量 unknown 通常是 Worker 挂了或网络问题，不是源死了——这些不会计入剔除。

**订阅不更新**
Worker 边缘缓存 5 分钟。改完仓库等 5 分钟，或直接 `curl https://你的域名/sub/lite.json` 看返回内容。

**Worker 报 401**
配了 `ACCESS_TOKEN` 但请求没带令牌。中转用 `/<TOKEN>/?url=`，订阅用 `?token=`。

---

## 合规

这些源是第三方影视采集接口。本项目**不存储、不分发任何视频文件**，只对公开 JSON 接口做可用性探测并聚合元数据。

`adult` / `full` 档含成人内容源。是否使用、如何使用，请按你所在地法律自行判断。原配置作者亦声明不建议在中国大陆地区使用。

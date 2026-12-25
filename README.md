# TVBox Mesh

TVBox 订阅源托管。每天自动体检，连续 7 天失败自动剔除，搜索不可用的源立即隔离，空缺从备源池补位。所有源请求经自己的 Cloudflare Worker 中转。

## 使用

把 `<你的域名>` 换成你部署 Worker 时绑定的域名：

```
https://<你的域名>/sub/lite.json     lite 档，无成人
https://<你的域名>/sub/adult.json    adult 档，含成人
https://<你的域名>/sub/full.json     full 档
```

TVBox → 设置 → 配置地址 → 粘贴 → 确定。源数每天随体检变化，以实际返回为准。

## 工作原理

```
GitHub Actions ──体检──> subscription/*.json ──push──> Cloudflare KV
                                                          │
TVBox ──拉订阅──> Worker ──读──> KV
  └────播放/搜索──────> Worker ──────> 源站
```

- **体检经 Worker 中转**，口径与用户实际路径一致
- **只认响应体**：JSON 且 `.list` 非空才算可用，同时要测搜索可用
- **连不上 ≠ 源已死**：超时、网络错误、429 限流不计入失败天数
- **搜索不可用立即隔离**：移出订阅但不删源，修好自动回来
- **订阅只从 KV 读**：KV 没有就明确返回 503，不回源 GitHub，避免半截 JSON

## 三档订阅

`lite ⊂ adult ⊂ full`，只有 `sites` 不同。`lite` 有代码级保护，成人源不会进入。

## 部署与排查

Worker 部署（全程 Cloudflare Dashboard 网页操作）见 [worker/README.md](worker/README.md)。

```powershell
node scripts/diagnose.mjs                # 全链路诊断，先跑这个
node scripts/daily-check.mjs --dry-run   # 本地体检，不写文件
node scripts/discover.mjs                # 补充备源池（只收 type:1 的 CMS 采集源）
```

测试：

```powershell
node test/state-machine.test.mjs   # 状态机、剔除、补位、污染、限流
node test/simulation.test.mjs      # 8 天闭环模拟
node test/worker.test.mjs          # 路由、中转、KV、push
node test/probe-classify.test.mjs  # 探测分类（stub fetch，不联网）
```

## 合规

这些是第三方影视采集接口。项目不存储、不分发视频文件，只对公开 JSON 接口做可用性探测。

`adult` / `full` 档含成人内容源，`lite` 档不含。是否使用请按所在地法律自行判断。

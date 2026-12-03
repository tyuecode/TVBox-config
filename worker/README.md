# Worker 部署说明

> 仓库已就绪：<https://github.com/tyuecode/TVBox-config>
> 订阅文件已生成并验证可读，**不需要配置任何 Secret**。

---

## 你要做的只有一件事：部署 Worker

中转地址 `https://tyue.cc.cd` 已经写进 `config/relay.json`，所有订阅里的源都指向它。但这个地址目前是**旧版 Worker**（只有中转，没有订阅托管）。需要换成新代码。

### 方式一：网页粘贴（最省事）

1. 打开 <https://dash.cloudflare.com> → **Workers & Pages**
2. 找到现有的 `tyue.cc.cd` 对应的 Worker（或新建一个）
3. 点 **Edit code**
4. **全选删除**编辑器里的内容
5. 粘贴 [`worker/src/index.js`](../worker/src/index.js) 全文
6. **Settings → Variables and Secrets** 里加两个**普通变量**（不是 Secret）：

   | 变量名 | 值 |
   |---|---|
   | `SUB_REPO` | `tyuecode/TVBox-config` |
   | `SUB_BRANCH` | `main` |

7. **Save and Deploy**

### 方式二：wrangler 命令行

```powershell
cd D:\DeepSeekHarness\日常区\deliverable\tvbox-mesh-20261204\worker
npm i -D wrangler
npx wrangler login
npx wrangler deploy
```

`wrangler.toml` 里 `SUB_REPO` 已经填好。

---

## 部署后验证

按顺序打这三个（把域名换成你的）：

**① 健康检查** → 应返回纯文本 `OK`

```
https://tyue.cc.cd/health
```

**② 订阅端点** → 应返回 JSON，`sites` 有 71 个

```
https://tyue.cc.cd/sub/full.json
```

**③ 中转** → 应返回 `{"code":1,...,"list":[...]}`

```
https://tyue.cc.cd/?url=https%3A%2F%2Fcj.lziapi.com%2Fapi.php%2Fprovide%2Fvod%2F
```

**④ 最关键的：拿订阅里的地址做真实搜索**

```powershell
$sub = (Invoke-WebRequest 'https://tyue.cc.cd/sub/full.json' -UseBasicParsing).Content | ConvertFrom-Json
$s = $sub.sites | Where-Object { $_.key -eq 'dyttzy' }
Invoke-WebRequest ($s.api + '?ac=videolist&wd=' + [uri]::EscapeDataString('庆余年')) -UseBasicParsing
```

应返回带 `list` 的 JSON。**这一条通了，才算真的部署成功。**

---

## 首页

部署后打开 `https://tyue.cc.cd/` 会看到所有订阅地址。

---

## TVBox 填什么

```
https://tyue.cc.cd/sub/lite.json     精简版，35 源，无成人
https://tyue.cc.cd/sub/adult.json    精简+成人，54 源
https://tyue.cc.cd/sub/full.json     完整版，71 源
```

> `lite` 档无成人内容，家庭环境用这个。

---

## 关于令牌

`config/relay.json` 里 `relayToken` 现在是空的，意思是**完全公开**——任何人拿到地址都能用你的 Cloudflare 额度。

想加限制的话：

1. Worker 里加变量 `ACCESS_TOKEN`（随便一串随机字符）
2. 把同一个串填进 `config/relay.json` 的 `relayToken`
3. 重新跑一次体检生成订阅：
   ```powershell
   node scripts/daily-check.mjs
   git add -A; git commit -m "chore: 启用访问令牌"; git push
   ```
4. 之后订阅地址变成 `https://tyue.cc.cd/sub/full.json?token=你的令牌`

**不加也能正常用**，只是别把地址发到群里。

---

## 已经验证过的事

| 项 | 结果 |
|---|---|
| 仓库文件已上线 | ✅ 三档订阅均可读 |
| `.admin-token` 未泄露 | ✅ 404 |
| 订阅里 71 个源全部走中转 | ✅ 0 个漏改 |
| Worker 能读仓库订阅 | ✅ 200 / 1.15s |
| Actions workflow 已注册 | ✅ state=active |
| 单元测试 | ✅ 127 项全过 |

## 明天的第一件事

Actions 会在北京时间每天 **01:10** 自动跑。想现在就试：

**Actions 标签 → TVBox Mesh Daily Check → Run workflow → 勾 `dry_run` → 运行**

看 Summary 里的数字，应该和这里一致：

```
可用 47 / 71   不可用 24   剔除 0   补位 0
```

那 24 个每天计一天，第 7 天自动清出订阅（约 12 月 11 日）。

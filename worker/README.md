# Worker 部署（全程网页操作）

> 不需要命令行，不需要装任何东西。全部在 Cloudflare Dashboard 里点。

---

## 你要改动的 4 个地方

| 项 | 在哪 | 值 |
|---|---|---|
| Workers KV 绑定 | Worker → Settings → Bindings | 新建 KV 并绑定，**变量名填 `SUB_KV`** |
| `ADMIN_TOKEN` | Worker → Settings → Variables | 一串随机字符 |
| `SUB_REPO` | 同上 | `tyuecode/TVBox-config` |
| `SUB_BRANCH` | 同上 | `main` |

---

## 第 1 步：找到你的 Worker

<https://dash.cloudflare.com> → 左边 **Workers & Pages** → 点你 `tyue.cc.cd` 对应的那个

> 不确定是哪个？看 **Settings → Domains & Routes**，里面写着 `tyue.cc.cd` 的就是。

---

## 第 2 步：粘贴新代码

1. 点 **Edit code**（或 `< >` 图标）
2. 编辑器里**全选删除**（Ctrl+A → Delete）
3. 打开本地文件 [src/index.js](src/index.js)，**全选复制**，粘贴进去
4. 右上角 **Deploy**（或 Save and deploy）

---

## 第 3 步：创建并绑定 KV

### 3.1 先建一个 KV 命名空间

左侧菜单 **Workers & Pages** → **KV**（在 Storage 分类下）

点 **Create a namespace** → 名字填 `tvbox-mesh-kv` → **Add**

### 3.2 回到 Worker 绑定它

Worker → **Settings** → **Bindings**（或 Variables and Secrets）

点 **Add** → 选 **KV Namespace**

| 字段 | 填什么 |
|---|---|
| Variable name | **`SUB_KV`** ← 必须是这个，注意大小写 |
| KV namespace | 选刚建的 `tvbox-mesh-kv` |

点 **Deploy** 保存。

> ⚠️ 变量名写错会导致读不到 KV，表现为订阅一直走回源、仍然可能残缺。
> 代码兼容 `SUB_KV` / `KV` / `TVBOX_KV` 等几个常见写法，但建议就用 `SUB_KV`。

---

## 第 4 步：加两个变量

Worker → **Settings** → **Variables and Secrets** → **Add**

### 变量一

| 字段 | 值 |
|---|---|
| Type | **Text**（普通变量） |
| Variable name | `SUB_REPO` |
| Value | `tyuecode/TVBox-config` |

### 变量二

| 字段 | 值 |
|---|---|
| Type | **Text** |
| Variable name | `SUB_BRANCH` |
| Value | `main` |

### 变量三（这个选 Secret）

先生成一串随机令牌。**在浏览器里按 F12 打开控制台**，粘贴：

```javascript
crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '')
```

回车，会输出一串 64 位字符。**复制它。**

然后：

| 字段 | 值 |
|---|---|
| Type | **Secret**（加密，部署后看不到） |
| Variable name | `ADMIN_TOKEN` |
| Value | 刚才那串 |

点 **Deploy**。

> 这串令牌要记下来，后面 GitHub 那边要用。
> 丢了也不要紧——重新生成一个，两边都改就行。

---

## 第 5 步：确认域名

Worker → **Settings** → **Domains & Routes**

应该能看到 `tyue.cc.cd`。

没有的话点 **Add** → **Custom domain** → 填 `tyue.cc.cd` → **Add domain**。

---

## 第 6 步：验证 Worker 活着

浏览器打开：

```
https://tyue.cc.cd/health
```

应该显示 `OK`。

再打开：

```
https://tyue.cc.cd/sub/lite.json
```

应该返回一坨 JSON。**这时候还没推 KV，它走的是回源兜底，可能慢或残缺，正常。**

---

## 第 7 步：加 GitHub Secret

打开 <https://github.com/tyuecode/TVBox-config/settings/secrets/actions>

**New repository secret**：

| 字段 | 值 |
|---|---|
| Name | `ADMIN_TOKEN` |
| Secret | 第 4 步那串令牌 |

点 **Add secret**。

---

## 第 8 步：推一次订阅进 KV

**方法 A：让 Actions 跑一次（推荐）**

<https://github.com/tyuecode/TVBox-config/actions/workflows/daily-check.yml>

点右边 **Run workflow** → 分支选 `main` → 不勾任何选项 → **Run workflow**

等 3-5 分钟，跑完会看到绿色的 ✓。

**方法 B：手动触发一次体检后自动推送**

Actions 里的 "Push subscriptions to Worker KV" 这一步就是推送。

---

## 第 9 步：验证 KV 生效

浏览器打开（多刷新几次）：

```
https://tyue.cc.cd/sub/full.json
```

**判断标准**：

- ✅ 每次都能完整显示（能拉到最底部看到 `"flags": [...]`）
- ✅ 每次打开都很快（1 秒内）
- ❌ 只显示一半就断了 → KV 没生效
- ❌ 要等 10 秒以上 → 还在回源

也可以在浏览器 F12 → Network 里看大小：**应该稳定在 20 KB 左右**。

---

## 出问题对照

| 现象 | 原因 | 解决 |
|---|---|---|
| `/health` 打不开 | Worker 没部署成功或域名没绑 | 回第 2、5 步 |
| `/sub/xxx.json` 一直残缺 | KV 没绑好 | 检查 Bindings 里的变量名是否**正好**是 `SUB_KV` |
| Actions 推送那步报 401 | `ADMIN_TOKEN` 两边不一致 | Worker 和 GitHub 里改成同一个值 |
| Actions 推送报 503 | Worker 没设 `ADMIN_TOKEN` | 回第 4 步变量三 |
| 订阅内容几天不更新 | Actions 没跑或推送失败 | 看 Actions 运行记录 |

---

## 为什么不用命令行了

命令行唯一的额外价值是 `wrangler.toml` 里写死 KV id，方便版本管理。
但网页绑定一次就永久生效，不需要每次部署都填。

`wrangler.toml` 里的 KV 段已经注释掉了，你走网页的话**不用碰那个文件**。

---

## 可选：加访问令牌防白嫖

如果担心订阅地址被人拿去用（消耗你的 Cloudflare 额度）：

Worker → Settings → Variables → 加一个 **Secret**：

| Name | Value |
|---|---|
| `ACCESS_TOKEN` | 又串随机字符 |

部署后订阅地址要带令牌：

```
https://tyue.cc.cd/sub/lite.json?token=你的ACCESS_TOKEN
```

然后改 `config/relay.json` 的 `relayToken` 为同一个值，重新跑一次体检让订阅里的中转地址带上令牌。

**不加也能正常用**，只是别把地址发出去。

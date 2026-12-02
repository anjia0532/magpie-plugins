# 超算互联网 · SCNet（magpie 插件）

把[超算互联网](https://www.scnet.cn)的模型服务接进 [magpie](https://usemagpie.ai)：登录一次，`scnet/<模型>` 就出现在模型列表里，带上下文长度与图片 / 工具 / 思考能力位，可以给任何接网关的 Agent 用。

三条登录路径，落盘的结果都一样——一把长效的模型 Key（`sk-…`）：

| 登录方式 | 适合 | 拿到什么 |
| --- | --- | --- |
| 手机验证码 | 任意系统（Windows / 无桌面都行），**主推** | 平台自动领取的模型 Key + 长效登录票（可自动续期） |
| 粘贴 accessToken / Key | 手里已有桌面端登录态或现成 Key | 同上（accessToken）/ 直接保存（Key） |
| 浏览器登录（macOS） | 已在本机浏览器登录过 SCNet 网站 | 控制台**已有**的 Token Plan Key + 套餐 + Credits |

provider id 是 `scnet`，模型写作 `scnet/GLM-5.3`。

## 安装

```bash
magpie plugin add ./packages/scnet-auth
```

**包名里的 `@your-scope` 是占位**，发版前改成自己的 scope。

## 登录

### 手机验证码（推荐）

填 11 位大陆手机号 → 插件调平台发码接口 → 填 6 位验证码 → 登录成功后自动领取模型 Key。发码 5 分钟内有效，同一手机号只发一次。

领取顺序与桌面端一致：先试「活动 Key」，形态或探活不过就退回标准链路（团队 Leader → 开通模型服务 → 查/建 `scnet-client-member-*` Key）。这条路径**会在服务端产生副作用**（领 Key、必要时开通模型服务授权），和桌面端自己的行为一致。

### 粘贴 accessToken / Key

- 粘贴桌面端登录态里的 accessToken（JWT，`a.b.c` 三段）：换会话、领 Key，并把 accessToken 存成长效票，之后能自动续期。
- 粘贴 `sk-` 开头的模型 Key：只做一次 `GET /models` 探活，明确 401/403 才判无效，没网也能先存下来。这种账号没有长效票，续期只能重新登录。

### 浏览器登录（macOS）

magpie 用默认浏览器打开 SCNet 的 SSO 页，你在那边登录；插件每 2.5 秒只读一次浏览器里 `scnet.cn` 的会话，控制台一接受就自动完成。

- 只支持**默认浏览器**，且必须是 Chrome（含 Beta / Dev / Canary）、Edge 或 Brave。
- macOS 可能弹钥匙串授权，需要点「允许」（用来解开浏览器 Cookie 加密）。
- 五分钟内没读到会话就超时，不保存任何东西。

## 自动续期

- 登录票默认 7 天有效；插件让 magpie 按 **6 小时**节奏续期一次（`expires` = 6 小时 + 提前 30 分钟提醒）。
- 续期时**先探活已保存的 Key**：还活着就只刷新登录票并复用，不会每次都在平台新建一把活动 Key；只有 Key 真的被撤销 / 被风控才重新领取。
- 任意请求收到上游 **401/403** 时，带内续期一次并重放该请求（30 秒冷却，避免并发风暴）。
- 续期失败不会把旧 Key 删掉，它照常可用；持久化登录票过期后，重新按短信登录一次即可。

## 模型能力

`provider.models` 会把三路来源合并后给出上下文与能力位：

| 来源 | 提供什么 |
| --- | --- |
| ① 平台目录 `GET /acx/llm/api/console/model` | `maxToken`（单位 **K token**，1024 → 1,048,576）、`maxOutputToken`、`modalities.input`（IMAGE / VIDEO）、`tags`（`deep_reasoning`）、`protocols`（`OPENAI_CHAT` / `ANTHROPIC` → 支持工具调用） |
| ② 模型面 `GET /api/llm/v1/models` | 只给 id，用来补齐平台目录没列出的模型 |
| ③ 内置静态声明 | 只补缺不覆盖，目前只声明 `SCNet-Max`（1,000,000 上下文 / 256,000 输出） |

映射到 magpie 的模型对象是 `limit.context` / `limit.output` + `capabilities.{reasoning, toolcall, attachment, input.image, input.video}`。**不知道的能力不谎报**：目录只给 id 的模型按保守默认（图片 false、工具调用 true、思考 false）。

目录缓存 10 分钟；刷新失败保留上一次成功的结果，绝不让列表变空。`SCNet-Max` 置顶（限时免费、欠费仍可调用）。

### 免费标记

`SCNet-Max` 会带 magpie 的三个字段，模型列表里显示为免费：

```js
{ free: true, rate: 0, rateWas: 0, cost: { input: 0, output: 0, cache: { read: 0, write: 0 } } }
```

- `free: true`：不消耗套餐积分（magpie 自己的字段，qoder / codearts 等插件同款）。
- `rate` / `rateWas`：消耗系数与折扣前系数，`0` 表示不计费。
- `cost` 全 0：按 token 计价的展示字段。

平台目录如果也列了 `SCNet-Max`，它给的上下文等值保留，`free` 这类空位由静态声明补上（只补缺不覆盖）。要给别的模型标免费，在 [`lib/catalog.mjs`](./lib/catalog.mjs) 的条目上加 `free: true` 即可。

## 额度

只有浏览器登录会带控制台会话，账号下显示剩余 Credits、已用 / 总额、百分比与到期时间。Credits 由 SCNet 按模型折算，不等于 token 数。额度查询绑定登录时选中的套餐，换套餐要重新浏览器登录一次。

额度读失败（会话过期、网络）只影响额度显示，**不会**把账号标成退出登录。

## 账号管理

选「管理已保存账号（移除旧的 Key）」：只删本机 `plugin-auth.json` 里属于本插件的那条记录，不撤销官网 Key，也不影响其他账号。

```bash
magpie plugin logout scnet
```

## 安全边界

- **读什么**：浏览器登录只读默认浏览器当前资料里 `scnet.cn` 那几个 host、`/`、`/acx`、`/acx/` 路径、非分区的 Cookie，最多 64 条；不复制 Cookie 数据库，不读其他站点、密码或历史记录。
- **存什么**：模型 Key、长效登录票、账号显示名、套餐 id、模型列表、控制台 Cookie（仅浏览器登录）。都在 magpie 的 `~/.config/magpie/plugin-auth.json`。
- **发到哪**：对话请求只发 `https://api.scnet.cn/api/llm/v1/chat/completions`；平台 / 控制台请求只发 `https://www.scnet.cn`。两边都不跟随重定向，也不混用凭据。
- **不做**：不购买或续订套餐、不撤销官网 Key、不改浏览器或系统设置。

上游错误体不进错误文案（只在必要处截断），避免把凭据或内部信息带出去。

## 已知限制

- **没有用真实账号验证过**：单测覆盖协议解析、错误映射、URL 守卫、Cookie 解密、目录合并与续期分支，但没有一次端到端登录。
- 浏览器路径只在 macOS 生效，且要求默认浏览器是 Chrome / Edge / Brave。
- 控制台与平台接口都是内部接口（`/ac/api/auth/...`、`/acx/...`），SCNet 更新网站就可能失效；失效时插件报中文原因，不猜。
- 短信登录需要账号是团队 Leader 且已开通模型服务，否则领 Key 会失败并给出原因。
- SCNet 条款写的是 Token Plan 仅限本人在 AI 工具里交互式使用，自动化脚本、应用后端、批量调用可能违规。

## 开发

```bash
cd packages/scnet-auth
node --test "test/*.test.mjs"   # 57 项
node --check index.mjs
```

| 文件 | 负责 |
| --- | --- |
| `index.mjs` | 插件入口：`config` / `auth`（三条登录 + usage + refresh + loader）/ `provider.models` |
| `lib/endpoints.mjs` | 固定端点、客户端标识、错误类型 |
| `lib/platform.mjs` | 平台面：短信 / accessToken 登录、`/acx` 调用、领 Key、续期、平台模型目录 |
| `lib/console.mjs` | 控制台面：账号、套餐、已有 Key、套餐模型、Credits |
| `lib/catalog.mjs` | 模型目录合并与缓存（上下文 + 能力位） |
| `lib/browser.mjs` | macOS 浏览器会话读取与 Chromium `v10` Cookie 解密 |
| `lib/accounts.mjs` | 移除本机保存的账号 |
| `lib/keys.mjs` | Key / 手机号的形态校验与归一化 |
| `scripts/make-icon.py` | 从官方图标生成 `icon.png` / `icon-512.png`（Pillow） |

### 图标

三处显示位共用同一份 `icon.png`（128×128，2.7 KB）：

| 位置 | 读哪里 |
| --- | --- |
| 插件市场卡片 | `package.json` 的 `magpie.icon`（PNG data URI） |
| 供应商卡片 | `config.provider.scnet.icon` |
| 账号 / 登录方式卡片 | `auth.icon` |

后两处由 `index.mjs` 读 `package.json` 得到（读不到就留空，不拖累加载）。

图用的是 **SCNet 官方客户端的图标**，原样缩放、没有重绘：

```
https://cdn.scnet.cn/landing/scnet-client/releases/20261103-a5195ad/assets/a3ec4.png
```

原图（1024×1024）存在 `assets/scnet-icon-1024.png`，`python scripts/make-icon.py` 会重新生成 128 / 512 两个尺寸并给出 data URI。这是 SCNet 的品牌标识，只在标识本服务时使用；要分发或商用请先确认对方的商标使用条款。

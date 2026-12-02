# 超算互联网 · SCNet Token Plan（magpie 插件）

把[超算互联网的 Token Plan](https://www.scnet.cn/help/docs/mainsite/mass/plans/token-plan.html)接进 [magpie](https://usemagpie.ai)：登录一次，`scnet/<模型>` 就出现在模型列表里，可以给任何接网关的 Agent 用。

三条登录路径，落盘的结果都一样——一把长效的模型 Key（`sk-…`）：

| 登录方式 | 适合 | 拿到什么 |
| --- | --- | --- |
| 浏览器登录（macOS） | 已经在本机浏览器里登录过 SCNet | 控制台**已有**的套餐 Key + 套餐 + 模型 + 剩余 Credits |
| 手机验证码 | 任意系统，包括 Windows / 无桌面 | 自动领取的模型 Key（不含 Credits） |
| 粘贴 accessToken / Key | 想手动控制，或前面两条都不可用 | accessToken 换 Key，或直接用现成 Key |

Provider id 是 `scnet`，模型写作 `scnet/DeepSeek-V4.1-Flash-1017-Event`。

## 安装

在本仓库里：

```bash
magpie plugin add ./packages/scnet-auth
```

发布到 npm 之后也可以按包名安装。**包名里的 `@your-scope` 是占位**，发版前改成自己的 scope。

## 登录

### 浏览器登录（macOS）

选「浏览器登录超算互联网（macOS 官网）」。magpie 用默认浏览器打开 SCNet 的 SSO 页，你在那边用密码 / 短信 / 扫码登录都可以；插件每 2.5 秒只读一次浏览器里 `scnet.cn` 的会话，控制台一接受就自动完成。

- 只支持**默认浏览器**，且必须是 Chrome（含 Beta / Dev / Canary）、Edge 或 Brave；Safari 和 Firefox 不支持。
- 读的是「当前资料」（`Local State` 里 `profile.last_used` 那个），不遍历其他资料。
- macOS 可能弹钥匙串授权，需要点「允许」，用来解开浏览器的 Cookie 加密。
- 五分钟内没读到会话就超时，不保存任何东西。

### 手机验证码

1. 填 11 位大陆手机号，插件调用平台面发码接口，短信 5 分钟内有效。
2. 填 6 位验证码，登录成功后自动走「活动 Key → 标准链路」拿模型 Key。

这条路径会**在服务端产生副作用**（领取活动 Key、必要时开通模型服务授权、创建 `scnet-client-member-*` Key），和桌面端自己的行为一致。介意的话用浏览器登录。

### 粘贴 accessToken / Key

- 粘贴桌面端登录态里的 accessToken（JWT，`a.b.c` 三段）：插件换会话、领 Key，并把 accessToken 当作长效票存下来，之后 Key 失效能自动重领。
- 或者直接粘贴 `sk-` 开头的模型 Key：只做一次 `GET /models` 探活，明确 401/403 才判无效，没网也能先存下来。

## 模型与额度

- **模型**：浏览器登录时只列**套餐内**的模型（套餐行里的 `models`，读不到就按 `resourceId` 去目录里找）；短信 / 粘贴登录没有套餐信息，则读一次模型面的真实目录；都失败时退回内置的两个 ID。
- **上下文与输出上限**：SCNet 没有公布，插件不设（显示为 0 = 未指定）。
- **额度**：只有浏览器登录会带控制台会话，账号下显示剩余 Credits、已用 / 总额、百分比和到期时间。Credits 由 SCNet 按模型折算，不等于 token 数。
- 额度查询绑定登录时选中的套餐；换了套餐要重新浏览器登录一次。
- 额度读失败（会话过期、网络）只影响额度显示，**不会**把账号标成退出登录。

## 账号管理

选「管理已保存账号（移除旧的 Key）」：只删本机 `plugin-auth.json` 里属于本插件的那条记录，不撤销官网 Key，也不影响其他账号。

```bash
magpie plugin logout scnet
```

## 安全边界

- **读什么**：浏览器登录只读默认浏览器当前资料里 `scnet.cn` 那几个 host、`/`、`/acx`、`/acx/` 路径、非分区的 Cookie，最多 64 条；不复制 Cookie 数据库，不读其他站点、密码或历史记录。钥匙串密钥只在本次登录内存里，结束即清零。
- **存什么**：模型 Key、桌面端长效票（有的话）、账号显示名、套餐 id、模型列表、控制台 Cookie（仅浏览器登录）。都在 magpie 的 `~/.config/magpie/plugin-auth.json`。
- **发到哪**：模型请求只发 `https://api.scnet.cn/api/llm/v1/chat/completions`；平台 / 控制台请求只发 `https://www.scnet.cn`。两边都不跟随重定向，也不混用凭据。
- **不做**：不购买或续订套餐、不撤销官网 Key、不改浏览器或系统的安全设置。

上游返回的错误体不进错误文案，只在必要处截断展示，避免把凭据或内部信息带出去。

## 已知限制

- **没有用真实账号验证过**。本机是 Windows，没有 SCNet 账号；单测覆盖的是协议解析、错误映射、URL 守卫与本地 Cookie 解密，不是端到端登录。
- 浏览器路径只在 macOS 生效，且要求默认浏览器是 Chrome / Edge / Brave。
- 控制台（`/acx/charge/...`、`/llm/api-key/token-plan/query`）和平台（`/ac/api/auth/...`、`/acx/llm/api-key/...`）都是内部接口，SCNet 更新网站就可能失效；失效时插件会报中文原因，不会猜。
- SCNet 的条款写的是 Token Plan 仅限本人在 AI 工具里交互式使用，自动化脚本、应用后端、批量调用可能违规。用不用、怎么用自己判断。

## 开发

```bash
cd packages/scnet-auth
node --test "test/*.test.mjs"   # 39 项
node --check index.mjs
```

模块分工：

| 文件 | 负责 |
| --- | --- |
| `index.mjs` | 插件入口：`config` / `auth`（三种登录 + usage + loader）/ `provider.models` |
| `lib/endpoints.mjs` | 固定端点、客户端标识、错误类型 |
| `lib/platform.mjs` | 平台面：accessToken / 短信登录、`/acx` 调用、领 Key（活动 Key → 标准链路） |
| `lib/console.mjs` | 控制台面：账号、套餐、已有 Key、套餐模型、Credits |
| `lib/browser.mjs` | macOS 浏览器会话读取与 Chromium `v10` Cookie 解密 |
| `lib/accounts.mjs` | 移除本机保存的账号 |
| `lib/keys.mjs` | Key / 手机号的形态校验与归一化 |

# magpie-plugins

[magpie](https://usemagpie.ai)（usemagpie.ai）的插件库。

本仓库只收录**magpie 自己的扩展点**：网关中间件、网关钩子、路由策略、工具、Web 搜索 API、页面、Agent 与技能。参考仓库 [magpie-community/plugins](https://github.com/magpie-community/plugins) 里另有一大类 OpenCode 供应商登录包（`@magpie-community/opencode-*-auth`），用于接入各家订阅套餐，**不属于本仓库的范围**。

当前状态：骨架 + 第一个插件 [`packages/scnet-auth`](./packages/scnet-auth)（超算互联网 Token Plan）。

## 已收录

| 插件 | 类型 | 说明 |
| --- | --- | --- |
| [`scnet-auth`](./packages/scnet-auth) | 供应商（provider `scnet`） | 把超算互联网的 Token Plan 接进 magpie：浏览器登录（macOS）、手机验证码、粘贴 accessToken/Key 三条路径，带套餐模型与 Credits 额度 |

## 目录结构

```text
magpie-plugins/
├── packages/            每个插件一个目录，目录名即插件短名（如 middleware-think-tags）
├── skills/              给 agent 用的技能，skills/<名字>/SKILL.md
├── scripts/
│   └── check.mjs        插件库自检（清单字段 + 包结构 + 入口文件）
├── registry.json        magpie 插件市场清单，Plugins 页按它拉取
├── package.json         工作区根配置（private，不发布）
├── LICENSE
└── README.md
```

`packages/` 采用**平铺**结构，不按类型分子目录：插件类型由 `package.json` 里的 `magpie` 字段与包名前缀共同表达，magpie 也是按字段识别，而不是按路径。

## 插件类型

| 类型 | 目录/包名前缀 | `package.json` 关键字段 | 运行环境 | 作用 |
| --- | --- | --- | --- | --- |
| 网关中间件 | `middleware-` | `magpie.middleware`、`magpie.options` | magpie 网关（moejs，单文件、无 import） | 改写每个 agent 发出的请求、观察返回的回复 |
| 网关钩子 | `gateway-` | `magpie.hooks`、`magpie.options` | magpie 的 Bun 宿主 | 能等异步服务、保留状态、用 Node 内置模块（需 Magpie 0.1.1273+） |
| 路由策略 | 任意 | `magpie.gateway`、`magpie.options` | magpie 网关（moejs） | 给号池/账号池/分组决定顺序，出现在每个路由选择器里 |
| 工具 | `tools-` | `main` 指向 `index.mjs` | magpie 插件宿主 | 经 `/mcp/magpie/tools` 给每个 agent 提供 `<plugin>_<tool>` |
| Web 搜索 API | `tools-` / `search-` | 同工具包，导出 `search` 钩子 | magpie 插件宿主 | 出现在「设置 › 模型 › Web 搜索」里，与内置搜索并列 |
| 页面 | `page-` | `magpie.page`（`title`/`file`/`icon`）、`permissions`、`options` | 沙箱 iframe | 在 magpie 窗口侧栏 Plugins 下加一个页面 |
| Agent | `agent-` | `magpie.agent`，需要运行时再加 `main` | magpie（moejs 或 Bun 宿主） | 把 magpie 的模型接进第三方 agent 的配置 |
| 技能 | `skills/<名字>/` | 无（只需 `SKILL.md`） | agent 侧 | 教 agent 用 magpie 自己的命令与 HTTP API |

几处容易踩的约定：

- **中间件、路由策略、Agent 单文件**：跑在 moejs 上，`import` 不到任何东西，也不要 `require`。要网络就用全局 `fetch`，要哈希就用 `crypto`。
- **页面没有网络**：iframe 的 CSP 是 `connect-src 'none'`，也不许内联脚本；页面只能通过 `_magpie/bridge.js` 和 magpie 通信，且读取的每一项都必须在 `permissions` 里声明，多读一项 magpie 会拒绝。
- **工具包的 `execute` 自己做校验**：`args` 是 JSON Schema，但 magpie 原样透传参数，不会替你校验。
- **`magpie.options`** 是「用户没配置时 magpie 展示的示例值」，不是默认值兜底，代码里仍要按缺省处理。

## 快速开始

环境：Node.js ≥ 20（自检脚本零依赖）、pnpm、已安装 magpie。

```bash
pnpm install      # 只有工作区声明，目前没有第三方依赖
pnpm check        # 等同于 node scripts/check.mjs
```

自检会做三件事：

1. `registry.json` 能被解析，`version` 为 `1`，每条记录有 `package`、`name` 与 `summary.en` + `summary.zh`，`kind` 在允许集合内，`package` 不重复；
2. `packages/*/package.json` 有 `name`、`version`、`license`；
3. 声明了 `magpie.middleware` / `magpie.hooks` / `magpie.gateway` / `magpie.page` / `magpie.agent` / `main` 的包，其入口文件真实存在。

## 新建一个插件

1. 在 `packages/` 下建目录，目录名用前缀 + 短名，例如 `packages/middleware-think-tags/`。
2. 写 `package.json`。以网关中间件为例：

   ```json
   {
     "name": "@your-scope/middleware-think-tags",
     "version": "0.1.0",
     "type": "module",
     "license": "MIT",
     "magpie": {
       "middleware": "./think-tags.middleware.js",
       "options": {}
     },
     "scripts": { "test": "node test/run.mjs" }
   }
   ```

   注意：中间件、钩子、路由、Agent 包**不要写 `main`**；只有工具包（`main: ./index.mjs`）和需要 Bun 运行时的 Agent 包才写。

3. 写入口文件（`think-tags.middleware.js`）。导出 `onRequest`、`onEvent`、`onResponse` 中的至少一个：

   ```js
   export async function onRequest(body, ctx) {
     // body 是被改写的请求体，ctx.state 在本请求内共享
     return body
   }
   ```

4. 写测试。约定是「按网关调用钩子的方式调用一遍」，上游示例见 [think-tags](https://github.com/magpie-community/plugins/tree/main/packages/think-tags)。
5. 写 `README.md`：这个插件改了什么、有什么限制、怎么关掉。
6. 跑 `pnpm check`，再本地装一遍（见下）。

各类型的最小骨架可以直接抄上游同类型包再改名：

| 要做 | 抄这个 |
| --- | --- |
| 工具 | [calc](https://github.com/magpie-community/plugins/tree/main/packages/calc) |
| 页面 | [usage](https://github.com/magpie-community/plugins/tree/main/packages/usage) |
| 路由策略 | [reserve](https://github.com/magpie-community/plugins/tree/main/packages/reserve) |
| 网关中间件 | [think-tags](https://github.com/magpie-community/plugins/tree/main/packages/think-tags) |
| 网关钩子 | [notify](https://github.com/magpie-community/plugins/tree/main/packages/notify) |
| Agent | [aider](https://github.com/magpie-community/plugins/tree/main/packages/aider) |

## 本地调试

不要直接装进自己正在用的 magpie，先把 HOME 指到沙箱目录：

```bash
magpie plugin add ./packages/<目录名>
magpie plugin                      # 列出已装插件及其工具
magpie plugin options <名字> '{"键":"值"}'
```

Windows PowerShell 里临时改 HOME 用 `$env:USERPROFILE="<沙箱目录>"`，macOS / Linux 用 `HOME=<沙箱目录>`。调试完删掉沙箱目录即可，自己的 magpie、agent 和登录态不受影响。

装完在 magpie 的 **Plugins** 页确认这一行出现、开关能开、Options 能改；页面类插件再看侧栏是否多出入口。**安装成功不等于生效**，中间件和钩子要在下一个请求里才能看出效果。

## 上架到插件市场

`registry.json` 是 magpie 的 Plugins 页读取的清单，字段：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `package` | 是 | npm 包名。源码不在 `packages/` 下的包，必须先发到 npm 才能上架 |
| `name` | 是 | 市场里显示的名字 |
| `kind` | 视情况 | 不接入任何供应商的包必须写；取值 `middleware`、`hooks`、`gateway`、`tools`、`page`、`agent` |
| `summary` | 是 | `{"en": "...", "zh": "..."}`，两个都要有；中文是主文案 |
| `icon` | 否 | magpie 内置图标名，或一个图标 URL |
| `providers` | 否 | 接入的 provider id 列表（本仓库基本用不到） |

新增一条：

```json
{
  "package": "@your-scope/middleware-think-tags",
  "name": "思考块折叠",
  "kind": "middleware",
  "summary": {
    "en": "Move a leading <think> block out of the reply text.",
    "zh": "把回复正文开头的 <think> 思考块挪出正文。"
  }
}
```

## 文案与命名约定

- **中文优先**：README、插件自带文档、`summary.zh`、页面标题与按钮文字都写中文；`summary.en` 是清单结构的硬性要求，按实译，不要留空。
- **包名**：`@<scope>/<前缀>-<短名>`，短名用小写字母与连字符；不带 scope 时用 `magpie-<短名>`。同一个 provider/渠道只应有一个包。
- **版本**：语义化版本；安装行为或默认值变了就升 minor，修 bug 升 patch。
- **不写死凭据**：任何 key、token、cookie、端点地址都不进仓库；示例配置里只放占位值，并在注释里写明「改成你自己的」。测试用虚构数据。
- **不声明多余权限**：页面插件的 `permissions` 只写实际读的那几项。

## 发布

上游的做法是版本号推到 `main` 后自动发布，两条路并行：一条把每个版本的 tgz 与 sha512 清单推到 `dist` 分支（magpie 0.1.1243+ 在 npm 没有该版本时从那里装），另一条发 npm。本仓库目前**没有配 CI**，发版前先补 `.github/workflows/publish.yml`，或者手工打包上传。

## 参考

- 插件开发文档：<https://usemagpie.ai/docs/plugins>
- 参考实现（含 OpenCode 供应商登录包）：<https://github.com/magpie-community/plugins>
- 清单里 `package` 与 `kind` 的实际用法，见上游 `registry.json`

## 许可

MIT，见 [LICENSE](./LICENSE)。各插件包在自己的 `package.json` 里声明 `license`。

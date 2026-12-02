/**
 * SCNet（超算互联网）的固定端点与公共约定。
 *
 * 平台面（www.scnet.cn）发的是"桌面端身份"的请求：表单 + `source: Electron` 头，
 * 登录后拿到会话 Cookie 与 accessToken；模型面（api.scnet.cn）是标准 OpenAI Chat，
 * 只认 `Authorization: Bearer sk-…`。两边不共用凭据，也不共用域名。
 */

/** 平台面 origin（网页、控制台、`/acx` 接口都在这一个域名下）。 */
export const WEB_ORIGIN = "https://www.scnet.cn"

/** 模型面 base（含 `/v1`）。 */
export const MODEL_BASE = "https://api.scnet.cn/api/llm/v1"

/** 平台面要求的客户端标识，与桌面端一致。 */
export const CLIENT_VERSION = "4.1.0"
export const CLIENT_UA = `scnet-client/${CLIENT_VERSION}`

/** 一次平台请求的超时。 */
export const TIMEOUT_MS = 15_000

/** 控制台读取（额度、套餐、已有 Key、模型目录）。 */
export const CONSOLE = {
  profile: "/user/users/current-user-info",
  plans: "/charge/account/currentuser/tokenplan/list",
  key: "/llm/api-key/token-plan/query",
  catalog: "/llm/api/package/overview?packageType=TokenPlan",
  /** 平台模型目录：带上下文长度与图片/工具/思考等能力位。 */
  models: "/llm/api/console/model",
}

/**
 * 插件自己的错误：带上一个稳定的分类，界面据此决定是"重新登录"还是"稍后重试"。
 * 文案里从不回显上游响应体，避免把凭据或内部信息带出去。
 */
export class ScnetError extends Error {
  constructor(message, kind = "error") {
    super(message)
    this.name = "ScnetError"
    this.kind = kind
  }
}

/** 上游响应体只用于日志之外的判断，绝不拼接进错误文案。 */
export function snippet(value, limit = 200) {
  return String(value ?? "").slice(0, limit)
}

/**
 * SCNet（超算互联网）Token Plan 的 magpie 插件。
 *
 * 三条登录路径，落盘的结果都一样：一把长效的模型 Key（`sk-…`）。
 *
 *   1. 浏览器登录（macOS）：读默认浏览器里 scnet.cn 的会话 → 控制台已有 Token Plan Key
 *      + 套餐 + 模型 + Credits。只读，不创建 Key。
 *   2. 手机验证码：平台面短信登录 → 自动领取 / 创建模型 Key（Windows、无桌面环境可用）。
 *   3. 粘贴 accessToken（JWT）或现成的模型 Key。
 *
 * 模型面是标准 OpenAI Chat（`https://api.scnet.cn/api/llm/v1`），请求一律重新签名成
 * 本账号的 Bearer，客户端自带的鉴权头会被丢掉。
 */

import { MODEL_BASE } from "./lib/endpoints.mjs"
import { normalizeKey, keyTail, maskPhone, shapeOk, stripBearer } from "./lib/keys.mjs"
import { accountInfo, usage } from "./lib/console.mjs"
import { accountManagement } from "./lib/accounts.mjs"
import { startBrowserLogin } from "./lib/browser.mjs"
import {
  accountFromSession, keyWorks, listModelIds, loginByDesktopToken, loginByPhoneCode, sendPhoneCode,
} from "./lib/platform.mjs"
import { isAbsolute } from "node:path"

/** 供应商 id：模型写作 `scnet/<模型 ID>`。 */
export const ID = "scnet"

const NPM = "@ai-sdk/openai-compatible"
const DEFAULT_MODEL = "DeepSeek-V4.1-Flash-1017-Event"
/** 什么都读不到时的兜底清单（SCNet 的通用型号 + DeepSeek 活动套餐型号）。 */
const FALLBACK_MODELS = [DEFAULT_MODEL, "SCNet-Max"]

const phoneError = (value) => /^1\d{10}$/.test(String(value ?? "").trim())
  ? undefined
  : "请输入 11 位大陆手机号"

const codeError = (value) => /^\d{6}$/.test(String(value ?? "").trim())
  ? undefined
  : "请输入短信里的 6 位数字验证码"

/** 逗号 / 换行分隔的模型 ID 列表，去重且不合法就抛错。 */
export function modelIds(value) {
  if (value === undefined || value === "") return []
  if (typeof value !== "string") throw new Error("模型 ID 必须是逗号或换行分隔的文本")
  const ids = value.split(/[,，\n]/).map((id) => id.trim()).filter(Boolean)
  if (ids.some((id) => !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id))) {
    throw new Error("模型 ID 只能用字母、数字和 . _ : -，请从控制台复制完整 ID")
  }
  return [...new Set(ids)]
}

function model(id, known) {
  return {
    ...known,
    id,
    name: known?.name ?? id,
    providerID: ID,
    api: { id, url: MODEL_BASE, npm: NPM },
    // SCNet 没有公布上下文与输出上限，0 表示"未指定"。
    limit: known?.limit ?? { context: 0, output: 0 },
    capabilities: known?.capabilities ?? {
      reasoning: true,
      toolcall: true,
      input: { text: true },
      output: { text: true },
    },
  }
}

function requireKey(auth) {
  if (auth?.type !== "api" || typeof auth.key !== "string" || !auth.key.trim()) {
    throw new Error("缺少超算互联网模型 Key，请重新登录")
  }
  return auth.key.trim()
}

/** 手机验证码：两段式（手机号 → 验证码），发码只在需要时发生一次。 */
function smsMethod() {
  const tickets = new Map()
  const phonePrompt = {
    type: "text", key: "phone", message: "手机号 · 与 SCNet 账号绑定的一致",
    placeholder: "13800138000", validate: phoneError,
  }
  const codePrompt = {
    type: "text", key: "code", message: "短信验证码",
    placeholder: "6 位数字", validate: codeError,
  }

  async function ticketFor(phone) {
    const hit = tickets.get(phone)
    if (hit && Date.now() - hit.at < 300_000) return hit.promise
    const entry = { at: Date.now() }
    entry.promise = sendPhoneCode(phone)
    tickets.set(phone, entry)
    try {
      return await entry.promise
    } catch (error) {
      tickets.delete(phone)
      throw error
    }
  }

  return {
    type: "api",
    label: "手机验证码登录（自动领取模型 Key）",
    placeholder: "11 位大陆手机号",
    prompts: [phonePrompt, codePrompt],
    async ask(inputs = {}) {
      if (!inputs.phone) return phonePrompt
      const invalid = phoneError(inputs.phone)
      if (invalid) throw new Error(invalid)
      if (!inputs.code) {
        await ticketFor(String(inputs.phone).trim())
        return {
          ...codePrompt,
          message: `验证码已发送到 ${maskPhone(inputs.phone)}，5 分钟内有效`,
        }
      }
      return null
    },
    async authorize(inputs = {}) {
      const phone = String(inputs.phone ?? "").trim()
      const code = String(inputs.code ?? "").trim()
      const invalid = phoneError(phone) || codeError(code)
      if (invalid) return { type: "failed", error: invalid }
      let session
      try {
        session = await loginByPhoneCode(phone, code, await ticketFor(phone))
      } catch (error) {
        return { type: "failed", error: error.message }
      }
      try {
        const secret = await accountFromSession(session)
        return {
          type: "success",
          key: secret.apiKey,
          metadata: {
            email: `超算互联网 · ${session.userName || maskPhone(phone)}`,
            scnetUserId: session.userId,
            models: "",
            quota: "skip",
          },
        }
      } catch (error) {
        return { type: "failed", error: error.message }
      }
    },
  }
}

/** 粘贴 accessToken 或现成 Key。 */
function tokenMethod() {
  return {
    type: "api",
    label: "粘贴桌面端 accessToken 或模型 API Key",
    placeholder: "eyJ…（accessToken）或 sk-…（模型 Key）",
    prompts: [{
      type: "password", key: "key",
      message: "accessToken 会自动换会话并领取模型 Key；已经是 sk- 开头的 Key 则直接保存",
      placeholder: "eyJ… 或 sk-…", secret: true,
      validate: (value) => typeof value === "string" && value.trim()
        ? undefined
        : "请粘贴 accessToken 或 sk- 开头的模型 API Key",
    }],
    async authorize(inputs = {}) {
      const raw = stripBearer(inputs.key)
      if (!raw) return { type: "failed", error: "请粘贴 accessToken 或模型 Key" }

      // 三段点分：桌面端 accessToken，走平台面换会话再领 Key。
      if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(raw)) {
        let session
        try {
          session = await loginByDesktopToken(raw)
        } catch (error) {
          return { type: "failed", error: error.message }
        }
        try {
          const secret = await accountFromSession(session, { longToken: raw })
          return {
            type: "success",
            key: secret.apiKey,
            metadata: {
              email: `超算互联网 · ${session.userName || keyTail(secret.apiKey)}`,
              scnetUserId: session.userId,
              models: "",
              quota: "skip",
            },
          }
        } catch (error) {
          return { type: "failed", error: error.message }
        }
      }

      const key = normalizeKey(raw)
      if (!shapeOk(key)) {
        return {
          type: "failed",
          error: "这段内容既不是 JWT 形态的桌面端 accessToken，也不是 sk- 开头的模型 Key",
        }
      }
      // 探活：只有明确的 401/403 才判无效，网络抖动放行。
      try {
        const response = await fetch(`${MODEL_BASE}/models`, {
          headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        })
        if (response.status === 401 || response.status === 403) {
          return { type: "failed", error: `模型 Key 无效或已失效（HTTP ${response.status}），请在控制台重新获取` }
        }
      } catch {
        // 没网也要能先把账号存下来。
      }
      return {
        type: "success",
        key,
        metadata: { email: `超算互联网 · 手动 Key ${keyTail(key)}`, models: "", quota: "skip" },
      }
    },
  }
}

/** 浏览器登录（macOS 才有；其他系统直接给出手动方式）。 */
function browserMethod() {
  return {
    type: "oauth",
    label: "浏览器登录超算互联网（macOS 官网）",
    authorize: () => startBrowserLogin({ accountInfo }),
  }
}

export async function SCNetAuthPlugin(input = {}) {
  const management = input.project?.id === "magpie"
    && typeof input.directory === "string" && isAbsolute(input.directory)
    && typeof input.client?.auth?.remove === "function"
    ? [accountManagement({ directory: input.directory, client: input.client, providerId: ID })]
    : []

  return {
    async config(config) {
      config.provider ??= {}
      config.provider[ID] ??= {
        name: "超算互联网 · SCNet Token Plan",
        npm: NPM,
        api: MODEL_BASE,
        models: Object.fromEntries(FALLBACK_MODELS.map((id) => [id, {
          name: id,
          limit: { context: 0, output: 0 },
          reasoning: true,
          tool_call: true,
        }])),
      }
    },
    auth: {
      provider: ID,
      methods: [browserMethod(), smsMethod(), tokenMethod(), ...management],
      usage,
      async loader(getAuth) {
        requireKey(await getAuth())
        return {
          baseURL: MODEL_BASE,
          // 真正的 Key 在下面的 fetch 里按账号现取；这里给个占位避免透传客户端凭据。
          apiKey: "scnet-plugin",
          async fetch(resource, init) {
            const request = new Request(resource, init)
            const url = new URL(request.url)
            if (url.origin !== "https://api.scnet.cn"
              || url.pathname !== "/api/llm/v1/chat/completions"
              || url.username || url.password || url.hash) {
              throw new Error("拒绝转发到 SCNet Chat Completions 以外的地址")
            }
            const key = requireKey(await getAuth())
            const headers = new Headers(request.headers)
            for (const name of ["authorization", "x-api-key", "x-goog-api-key", "cookie", "proxy-authorization"]) {
              headers.delete(name)
            }
            headers.set("authorization", `Bearer ${key}`)
            // 保留 body、工具调用、流式与取消；绝不跟随重定向，也不解析上游响应。
            return fetch(new Request(request, { headers, redirect: "error" }))
          },
        }
      },
    },
    provider: {
      id: ID,
      async models(provider, { auth } = {}) {
        if (auth?.type !== "api") return provider.models
        // 浏览器登录时只列套餐内的模型；手动登录则读一次模型面的真实目录。
        const planned = modelIds(auth.metadata?.models)
        if (planned.length) {
          return Object.fromEntries(planned.map((id) => [id, model(id, provider.models?.[id])]))
        }
        try {
          const ids = await listModelIds(requireKey(auth))
          if (ids.length) {
            return Object.fromEntries(ids.map((id) => [id, model(id, provider.models?.[id])]))
          }
        } catch {
          // 目录读不到就退回兜底表，不影响已有账号调用。
        }
        return provider.models
      },
    },
  }
}

export default SCNetAuthPlugin

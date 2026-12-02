/**
 * SCNet（超算互联网）的 magpie 插件。
 *
 * 三条登录路径，落盘的结果都一样：一把长效模型 Key（`sk-…`）。
 *
 *   1. 短信验证码：平台面短信登录 → 自动领取模型 Key（任意系统可用，主推）。
 *   2. 粘贴 accessToken（JWT）/ 现成模型 Key：accessToken 会换会话领 Key 并留下长效票。
 *   3. 浏览器登录（macOS）：读默认浏览器里 scnet.cn 的会话 → 控制台已有 Token Plan Key。
 *
 * 模型面是标准 OpenAI Chat（`https://api.scnet.cn/api/llm/v1`），请求一律重新签名成
 * 本账号的 Bearer，客户端自带的鉴权头会被丢掉。
 *
 * 自动续期：登录票默认 7 天有效，插件按 6 小时节奏用它在平台重登一次；重登后先探活
 * 现有 Key，还活着就复用（只刷新登录票），避免每次续期都在平台新建一把 Key。上游
 * 返回 401/403 时还会带内续期一次并重放该请求。
 */

import { MODEL_BASE } from "./lib/endpoints.mjs"
import { keyTail, maskPhone, normalizeKey, shapeOk, stripBearer } from "./lib/keys.mjs"
import { accountInfo, usage } from "./lib/console.mjs"
import { accountManagement } from "./lib/accounts.mjs"
import { startBrowserLogin } from "./lib/browser.mjs"
import { createCatalog, toModel } from "./lib/catalog.mjs"
import {
  accountFromSession, consoleModels, listModelIds, loginByDesktopToken,
  loginByPhoneCode, renewCredential, sendPhoneCode,
} from "./lib/platform.mjs"
import { isAbsolute } from "node:path"
import { readFileSync } from "node:fs"

/** 供应商 id：模型写作 `scnet/<模型 ID>`。 */
export const ID = "scnet"

/**
 * 图标走 package.json 的 `magpie.icon`（data URI）：市场卡片读它，供应商卡片与
 * 账号卡片读下面传给 `auth.icon` / `config.provider[].icon` 的同一份。
 * 读不到就返回空串，不让图标拖累插件加载。
 */
function readIcon() {
  try {
    const manifest = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
    return typeof manifest?.magpie?.icon === "string" ? manifest.magpie.icon : ""
  } catch {
    return ""
  }
}

export const ICON = readIcon()

const NPM = "@ai-sdk/openai-compatible"

/** 续期节奏：与参考实现的 6 小时定时续期对齐。 */
const RENEW_LEAD_MS = 30 * 60 * 1000
const SESSION_TTL_MS = 6 * 60 * 60 * 1000
/** 带内续期（401/403 后重登）的冷却，避免并发风暴。 */
const INBAND_RENEW_COOLDOWN_MS = 30 * 1000

const phoneError = (value) => /^1[3-9]\d{9}$/.test(String(value ?? "").trim())
  ? undefined
  : "请输入 11 位大陆手机号"

const codeError = (value) => /^\d{6}$/.test(String(value ?? "").trim())
  ? undefined
  : "请输入短信里的 6 位数字验证码"

/**
 * 逗号 / 换行分隔的模型 ID。
 *
 * 这里**不能抛错**：magpie 在插件加载阶段就会调 `provider.models`，一条脏数据
 * （例如老记录里的 `null`）抛出去会让整个插件「没有加载成功」。一律退化成空列表。
 */
export function modelIds(value) {
  const text = Array.isArray(value) ? value.join(",") : value
  if (typeof text !== "string" || !text.trim()) return []
  const ids = text.split(/[,，\n]/).map((id) => id.trim()).filter(Boolean)
  if (ids.some((id) => !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id))) return []
  return [...new Set(ids)]
}

/** 账号记录里的凭据与身份（auth 记录的形状在两条链路间略有不同）。 */
function secretOf(auth = {}) {
  const metadata = auth?.metadata ?? {}
  return {
    apiKey: typeof auth?.key === "string" ? auth.key.trim() : "",
    desktopToken: String(metadata.desktopToken ?? auth?.desktopToken ?? "").trim(),
    userId: String(metadata.scnetUserId ?? "").trim(),
    userName: String(metadata.scnetUser ?? "").trim(),
  }
}

function requireKey(auth) {
  if (auth?.type !== "api" || typeof auth.key !== "string" || !auth.key.trim()) {
    throw new Error("缺少超算互联网模型 Key，请重新登录")
  }
  return auth.key.trim()
}

/** 平台目录 + 模型面 id 的合并目录，10 分钟 TTL。 */
const catalog = createCatalog({
  fetchIds: (apiKey) => listModelIds(apiKey),
  fetchConsole: (longToken) => consoleModels(longToken),
})

const modelBase = { providerID: ID, npm: NPM, url: MODEL_BASE }

/** 模型目录里的条目 → magpie 模型对象；拿不到的能力位按保守默认处理。 */
function modelsFrom(entries) {
  return Object.fromEntries(entries.map((entry) => [entry.id, toModel(entry, modelBase)]))
}

/** 固定清单（套餐模型）与目录条目取交集，顺带补上能力位。 */
function plannedModels(ids, entries) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const byFold = new Map(entries.map((entry) => [entry.id.toLowerCase(), entry]))
  return ids.map((id) => byId.get(id) ?? byFold.get(id.toLowerCase()) ?? { id, name: id })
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

  /**
   * 提前发码，但**不阻塞**。
   *
   * `ask()` 是在画表单的时候调用的：这里一旦 await 网络请求，界面就会卡在
   * 「正在提交」，输入框是灰的、打不了字。所以把发码挂到后台跑，错误留给
   * authorize 阶段再报（那时已经有缓存好的 promise）。
   */
  function prefetch(phone) {
    const hit = tickets.get(phone)
    if (hit && Date.now() - hit.at < 300_000) return
    const entry = { at: Date.now() }
    entry.promise = sendPhoneCode(phone)
    // 先占位，避免重复发码；失败由 authorize 里的 await 抛给用户。
    entry.promise.catch(() => tickets.delete(phone))
    tickets.set(phone, entry)
  }

  return {
    type: "api",
    label: "手机验证码登录（自动领取模型 Key）",
    placeholder: "11 位大陆手机号",
    prompts: [phonePrompt, codePrompt],
    async ask(inputs = {}) {
      if (!inputs.phone) return phonePrompt
      const phone = String(inputs.phone).trim()
      const invalid = phoneError(phone)
      if (invalid) throw new Error(invalid)
      if (!inputs.code) {
        prefetch(phone)
        return {
          ...codePrompt,
          message: `验证码正在发往 ${maskPhone(phone)}（5 分钟内有效）；没收到就重新选择本登录方式再发一次`,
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
      return finish(session, { label: maskPhone(phone) })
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
        return finish(session, { longToken: raw })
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
      catalog.invalidate()
      return {
        type: "success",
        key,
        // 没有长效票：这个账号续期只能靠重新登录。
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

/** 三条登录路径共用：领 Key、拼 metadata。 */
async function finish(session, { longToken, label } = {}) {
  try {
    const secret = await accountFromSession(session, { longToken })
    catalog.invalidate()
    const metadata = {
      email: `超算互联网 · ${session.userName || label || keyTail(secret.apiKey)}`,
      scnetUserId: secret.userId || "",
      scnetUser: secret.userName || "",
      models: "",
      quota: "skip",
    }
    if (secret.desktopToken) {
      metadata.desktopToken = secret.desktopToken
      metadata.renewedAt = new Date().toISOString()
    }
    // 不要给 api 账号塞 `expires`：magpie 把带过期时间的账号当成「临时凭据、
    // 需要续期」，续期拿不到结果就会退回重新登录。续期只走 auth.refresh 与
    // 请求失败时的带内重登。
    return { type: "success", key: secret.apiKey, metadata }
  } catch (error) {
    return { type: "failed", error: error.message }
  }
}

export async function SCNetAuthPlugin(input = {}) {
  // 测试可注入假目录 / 假续期；magpie 宿主不会传这些字段。
  const store = input.catalog ?? catalog
  const renew = input.renewCredential ?? renewCredential
  const management = input.project?.id === "magpie"
    && typeof input.directory === "string" && isAbsolute(input.directory)
    && typeof input.client?.auth?.remove === "function"
    ? [accountManagement({ directory: input.directory, client: input.client, providerId: ID })]
    : []

  let lastInBandRenewAt = 0

  /** 401/403 后带内续期一次，返回新 Key（失败返回空）。 */
  async function renewInBand(auth) {
    if (Date.now() - lastInBandRenewAt < INBAND_RENEW_COOLDOWN_MS) return ""
    lastInBandRenewAt = Date.now()
    try {
      const renewed = await renew(secretOf(auth))
      store.invalidate()
      return renewed?.apiKey || ""
    } catch {
      return ""
    }
  }

  return {
    async config(config) {
      config.provider ??= {}
      config.provider[ID] ??= {
        name: "超算互联网 · SCNet",
        npm: NPM,
        api: MODEL_BASE,
        // 供应商卡片上的图标（与市场卡片同一份）。
        ...(ICON ? { icon: ICON } : {}),
        // 兜底清单：登录后会被真实目录覆盖（含上下文与能力位）。
        models: modelsFrom([{
          id: "SCNet-Max", name: "SCNet-Max", context: 1_000_000, output: 256_000,
          images: true, toolcall: true, reasoning: true, free: true,
        }]),
      }
    },
    auth: {
      provider: ID,
      // 登录方式与账号卡片上的图标。
      ...(ICON ? { icon: ICON } : {}),
      // 有长效票的账号：过期前 30 分钟让 magpie 调一次 refresh。
      refreshLead: RENEW_LEAD_MS,
      // 登录票是一次性的服务端会话：续期成功后才写回新票。
      rotating: true,
      methods: [smsMethod(), tokenMethod(), browserMethod(), ...management],
      usage,
      /** magpie 的续期钩子：用长效票重登，复用还活着的 Key。 */
      async refresh(auth) {
        const secret = secretOf(auth)
        if (!secret.desktopToken) return undefined
        const renewed = await renew(secret)
        store.invalidate()
        return {
          type: "api",
          key: renewed.apiKey,
          metadata: {
            ...(auth?.metadata ?? {}),
            ...(renewed.userId ? { scnetUserId: renewed.userId } : {}),
            ...(renewed.userName ? { scnetUser: renewed.userName } : {}),
            desktopToken: renewed.desktopToken,
            renewedAt: new Date().toISOString(),
          },
          expires: Date.now() + SESSION_TTL_MS,
        }
      },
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
            request.signal.throwIfAborted()

            // 请求体只读一次成字节，续期重放时才能再造一个 Request
            // （undici 不允许用已用过的 Request 再构造一个）。
            const body = request.body ? await request.arrayBuffer() : undefined
            const template = new Headers(request.headers)
            const sign = (key) => {
              const headers = new Headers(template)
              for (const name of ["authorization", "x-api-key", "x-goog-api-key", "cookie", "proxy-authorization"]) {
                headers.delete(name)
              }
              headers.set("authorization", `Bearer ${key}`)
              // 保留 body、工具调用、流式与取消；绝不跟随重定向，也不解析上游响应。
              return new Request(url, {
                method: request.method,
                headers,
                body: body ? Buffer.from(body) : undefined,
                redirect: "error",
                signal: request.signal,
              })
            }

            const auth = await getAuth()
            const first = await fetch(sign(requireKey(auth)))
            if (first.status !== 401 && first.status !== 403) return first

            // 401/403：带内续期一次后重放（请求体未被消费，可直接复用）。
            const renewed = await renewInBand(auth)
            if (!renewed) return first
            return fetch(sign(renewed))
          },
        }
      },
    },
    provider: {
      id: ID,
      async models(provider, { auth } = {}) {
        // 加载期就会调到这里：任何异常都必须退化成兜底表，不能让插件加载失败。
        try {
          if (auth?.type !== "api") return provider.models
          const secret = secretOf(auth)
          const entries = await store.get({ apiKey: secret.apiKey, longToken: secret.desktopToken })
          // 浏览器登录的账号只列套餐内的模型；其余列出目录全集。
          const planned = modelIds(auth.metadata?.models)
          if (planned.length) {
            const picked = plannedModels(planned, entries)
            if (picked.length) return modelsFrom(picked)
          }
          if (entries.length) return modelsFrom(entries)
        } catch {
          // 掉到兜底表。
        }
        return provider.models
      },
    },
  }
}

export default SCNetAuthPlugin

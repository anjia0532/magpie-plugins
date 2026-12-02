/**
 * 模型目录：上下文长度 + 图片 / 视频 / 工具调用 / 深度思考等能力位。
 *
 * 数据来自两面，按优先级合并：
 *
 *   ① 平台目录 `GET /acx/llm/api/console/model`（需平台会话）——带 `maxToken`（单位 K token）、
 *      `modalities.input`、`tags`、`protocols`，是唯一能给出能力位的地方；
 *   ② 模型面 `GET /api/llm/v1/models`——只给 id，用来补齐平台目录没列出的模型；
 *   ③ 内置静态声明——只补缺不覆盖，目前只声明 SCNet-Max。
 *
 * 目录缓存 10 分钟；刷新失败保留上一次成功的结果，绝不让列表变空。
 */

import { MODEL_BASE } from "./endpoints.mjs"

export const CATALOG_TTL_MS = 10 * 60 * 1000

/** SCNet-Max：限时免费、欠费仍可调用，已知 1,000,000 上下文 / 256,000 输出。 */
export const STATIC_MODELS = [{
  id: "SCNet-Max",
  context: 1_000_000,
  output: 256_000,
  images: true,
  video: false,
  toolcall: true,
  reasoning: true,
  /** magpie 的「免费」标记：不消耗套餐积分。 */
  free: true,
}]

const asObject = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : undefined)
const asArray = (value) => (Array.isArray(value) ? value : [])
const text = (value) => (typeof value === "string" ? value.trim() : "")

function firstText(object, keys) {
  if (!object) return ""
  for (const key of keys) {
    const value = object[key]
    if (typeof value === "string" && value.trim()) return value.trim()
    if (typeof value === "number" && Number.isFinite(value)) return String(value)
  }
  return ""
}

function numberOf(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

const stringSet = (rows) => new Set(asArray(rows).map((row) => text(row).toUpperCase()).filter(Boolean))

/**
 * 平台目录 → 本地条目。
 *
 * `maxToken` 的单位是 **K token**（SCNet-Max 实测 1024 → 1,048,576），
 * `modalities.input` 里出现 IMAGE / VIDEO 表示支持图片 / 视频输入，
 * `tags` 含 `deep_reasoning` 表示支持深度思考，
 * `protocols` 含 `OPENAI_CHAT` / `ANTHROPIC` 表示能走对话协议（按支持工具调用处理）。
 */
export function parseConsoleModels(rows) {
  const entries = []
  for (const row of asArray(rows)) {
    const object = asObject(row)
    if (!object) continue
    if (firstText(object, ["modelType"]) !== "LLM") continue
    if (object.disabled === true) continue
    const id = firstText(object, ["modelName", "id"])
    if (!id) continue

    const entry = { id, name: firstText(object, ["displayName", "name"]) || id }

    const kilo = numberOf(object.maxToken)
    if (kilo !== undefined && kilo > 0) entry.context = Math.round(kilo * 1024)

    const output = numberOf(object.maxOutputToken ?? object.maxOutputTokens)
    if (output !== undefined && output > 0) entry.output = output

    const modalities = asObject(object.modalities)
    if (modalities) {
      const inputs = stringSet(modalities.input)
      entry.images = inputs.has("IMAGE") || inputs.has("VISION")
      entry.video = inputs.has("VIDEO")
    }

    const tags = asArray(object.tags)
    if (tags.length) {
      entry.reasoning = tags.some((tag) => firstText(asObject(tag), ["code"]) === "deep_reasoning")
    }

    const protocols = asArray(object.protocols)
    if (protocols.length) {
      entry.toolcall = protocols.some((protocol) => {
        const code = firstText(asObject(protocol), ["code"])
        return code === "OPENAI_CHAT" || code === "ANTHROPIC"
      })
    }

    entries.push(entry)
  }
  return entries
}

/** 换个大小写也能对上同一个模型（上游 id 的大小写并不稳定）。 */
function fold(id) {
  return String(id ?? "").trim().toLowerCase()
}

/**
 * 合并三路来源：平台目录优先，模型面 id 补位，静态声明只补缺。
 * SCNet-Max 置顶——它是目前唯一「限时免费 / 欠费仍可用」的模型，客户端默认取第一条。
 */
export function mergeCatalog(consoleEntries, upstreamIds) {
  const byId = new Map()
  const order = []
  const put = (entry) => {
    const key = fold(entry.id)
    if (!key) return
    if (!byId.has(key)) order.push(key)
    byId.set(key, entry)
  }

  for (const entry of consoleEntries) put(entry)
  for (const id of upstreamIds) {
    const key = fold(id)
    if (!key || byId.has(key)) continue
    put({ id: String(id).trim(), name: String(id).trim() })
  }
  for (const declared of STATIC_MODELS) {
    const existing = byId.get(fold(declared.id))
    if (!existing) {
      put({ ...declared })
      continue
    }
    // 只补空位，平台明确给过的值一律保留。
    for (const [key, value] of Object.entries(declared)) {
      if (key !== "id" && existing[key] === undefined) existing[key] = value
    }
  }

  const models = order.map((key) => byId.get(key))
  const index = models.findIndex((entry) => fold(entry.id) === "scnet-max")
  if (index > 0) models.unshift(...models.splice(index, 1))
  return models
}

/**
 * 本地条目 → magpie 的模型对象。
 *
 * 能力位「不知道」时按保守默认处理：图片/视频 false、工具调用 true、深度思考 false。
 * 上游没公布的能力，宁可少报也不要谎报支持。
 *
 * 免费标记走 magpie 自己的三个字段（与 qoder / codearts 等插件一致）：
 * `free: true` 表示不消耗套餐积分，`cost` 全 0，`rate` / `rateWas` 是消耗系数与折扣前系数。
 */
export function toModel(entry, { providerID, npm, url = MODEL_BASE } = {}) {
  const id = entry.id
  const image = entry.images === true
  const free = entry.free === true
  return {
    id,
    name: entry.name || id,
    providerID,
    api: { id, url, npm },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: entry.context ?? 0, output: entry.output ?? 0 },
    capabilities: {
      temperature: true,
      reasoning: entry.reasoning ?? false,
      attachment: image,
      toolcall: entry.toolcall ?? true,
      input: { text: true, image, audio: false, video: entry.video === true, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: {},
    // magpie 自己的：免费（不消耗套餐积分）、消耗系数、折扣前系数。
    free,
    rate: 0,
    rateWas: 0,
  }
}

/**
 * 带 TTL 与 single-flight 的目录缓存。
 *
 * @param {{ fetchIds: (apiKey: string) => Promise<string[]>,
 *           fetchConsole: (longToken: string) => Promise<unknown[]> }} loaders
 */
export function createCatalog({ fetchIds, fetchConsole, ttl = CATALOG_TTL_MS, now = () => Date.now() }) {
  let entries = []
  let fetchedAt = 0
  let inflight = null

  async function load({ apiKey, longToken }) {
    const ids = apiKey ? await fetchIds(apiKey) : []
    let consoleEntries = []
    if (longToken) {
      try {
        consoleEntries = parseConsoleModels(await fetchConsole(longToken))
      } catch {
        // 平台目录拿不到就只用 id 列表，能力位留空。
        consoleEntries = []
      }
    }
    return mergeCatalog(consoleEntries, ids)
  }

  return {
    /** 取目录；force 时忽略 TTL。失败保留上一次成功的结果。 */
    async get({ apiKey = "", longToken = "" } = {}, { force = false } = {}) {
      const fresh = entries.length > 0 && now() - fetchedAt < ttl
      if (!force && fresh) return entries
      inflight ??= (async () => {
        try {
          const next = await load({ apiKey, longToken })
          if (next.length > 0) {
            entries = next
            fetchedAt = now()
          }
        } finally {
          inflight = null
        }
      })()
      try {
        await inflight
      } catch {
        // 全部失败也不抛：调用方拿旧目录继续。
      }
      return entries.length > 0 ? entries : mergeCatalog([], [])
    },

    invalidate() {
      fetchedAt = 0
    },

    snapshot() {
      return entries
    },
  }
}

/**
 * 控制台面：用浏览器里的 SCNet 会话 Cookie 读账号、套餐、已有 Token Plan Key 与 Credits。
 *
 * 这些是 SCNet 网页控制台自己调的内部接口，没有公开文档，可能随网站更新变化。
 * 一律只读：不创建、不重置 Key，不购买或续订套餐。额度读取失败只影响额度展示，
 * 绝不把账号标成"已退出"，模型 Key 照常可用。
 */

import { CONSOLE, ScnetError, TIMEOUT_MS, WEB_ORIGIN } from "./endpoints.mjs"

const isText = (value) => typeof value === "string" && value.trim().length > 0

/** Cookie 请求头形态检查（只填值，不带 `Cookie:` 前缀）。 */
export function cookieError(value) {
  if (!isText(value)) return "请粘贴 SCNet 控制台请求的 Cookie，或改用其他登录方式"
  if (/[\r\n]/.test(value) || !/^[^\s=;:]+=[^;]+/.test(value.trim()) || value.length > 16_384) {
    return "只填写 Cookie 请求头的值（名称=值; 名称=值），不要包含 Cookie:、换行或整段请求"
  }
  return undefined
}

async function consoleJson(path, cookie, { fetchImpl = fetch, signal } = {}) {
  const invalid = cookieError(cookie)
  if (invalid) throw new ScnetError(invalid, "input")
  let response
  let body
  try {
    response = await fetchImpl(`${WEB_ORIGIN}/acx${path}`, {
      headers: { Accept: "application/json", Cookie: cookie.trim() },
      redirect: "error",
      signal: AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(TIMEOUT_MS)]),
    })
    if (response.status === 401 || response.status === 403) {
      throw new ScnetError("SCNet 登录已失效，请重新登录", "expired")
    }
    if (!response.ok) {
      throw new ScnetError(`读取 SCNet 账号信息失败（HTTP ${response.status}），请稍后重试`)
    }
    body = await response.json()
  } catch (error) {
    if (error instanceof ScnetError) throw error
    throw new ScnetError("读取 SCNet 账号信息失败，请检查网络后重试")
  }
  const code = body?.code === undefined ? undefined : String(body.code)
  if (code === "401" || code === "403") {
    throw new ScnetError("SCNet 登录已失效，请重新登录", "expired")
  }
  if (code !== "0") {
    throw new ScnetError("SCNet 返回异常，请稍后重新登录", "denied")
  }
  return body.data
}

/** 逗号 / 换行分隔的模型 ID，非法整体视为空。 */
export function modelList(value) {
  if (typeof value !== "string") return ""
  const ids = value.split(/[,，\n]/).map((id) => id.trim()).filter(Boolean)
  const ok = ids.length > 0 && ids.every((id) => /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id))
  return ok ? [...new Set(ids)].join(",") : ""
}

const asList = (value) => Array.isArray(value) ? value : value?.list ?? value?.records ?? value?.packages ?? []

/** 金额字段名不统一：取第一个合法数值（负数、空串、非数字都不算 0）。 */
export function firstNumber(row, fields) {
  for (const field of fields) {
    const raw = row?.[field]
    if (typeof raw !== "number" && typeof raw !== "string") continue
    if (typeof raw === "string" && !raw.trim()) continue
    const value = Number(raw)
    if (Number.isFinite(value) && value >= 0) return value
  }
  return undefined
}

export const TOTAL_FIELDS = ["totalAmount", "All", "planCredits", "monthlyCredits", "totalCredits"]
export const USED_FIELDS = ["usedAmount", "used", "usedCredits", "consumeCredits", "consumedCredits", "consume", "usage"]

export const planId = (row) => String(row?.resourceAccountId ?? "")
export const planName = (row) => row?.name || row?.resourceName || row?.packageName || "Token Plan"

/** 还剩可用 Credits（total > 0 且 used < total）。 */
export function hasCredits(row) {
  const total = firstNumber(row, TOTAL_FIELDS)
  const used = firstNumber(row, USED_FIELDS)
  return total !== undefined && total > 0 && used !== undefined && used < total
}

/** 控制台时间戳没有时区，按北京时间解释。 */
export function date(value) {
  if (!isText(value)) return undefined
  const text = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(value)
    ? `${value.replace(" ", "T")}+08:00`
    : value
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}

/** 套餐列表（原样返回，调用方自己筛）。 */
export async function plans(cookie, options = {}) {
  const rows = await consoleJson(CONSOLE.plans, cookie, options)
  if (!Array.isArray(rows) || rows.some((row) => !row || typeof row !== "object" || Array.isArray(row))) {
    throw new ScnetError("套餐接口结构已变化，请在 SCNet 控制台核对", "denied")
  }
  return rows
}

/**
 * 从套餐列表里挑一个：启用中、未过期、ID 不重复；先要有剩余 Credits，再比到期时间。
 * SCNet 一个账号同时只有一个 Token Plan，用尽的旧套餐可能与新买的同时存在。
 */
export function pickPlan(rows, now = Date.now()) {
  const expiryOf = (row) => date(row.maxExpireTime || row.expireTime || row.endTime)
  const active = rows.filter((row) => planId(row)
    && (!row.status || row.status === "enable")
    && (!expiryOf(row) || Date.parse(expiryOf(row)) > now))
  if (active.length === 0) {
    throw new ScnetError("此账号没有可用的 Token Plan 套餐，请先在超算互联网开通或续订", "ineligible")
  }
  if (new Set(active.map(planId)).size !== active.length) {
    throw new ScnetError("套餐标识重复，无法安全选择，请在超算互联网核对", "denied")
  }
  const withCredits = active.filter(hasCredits)
  const pool = withCredits.length ? withCredits : active
  return pool
    .slice()
    .sort((a, b) => (Date.parse(expiryOf(a) ?? "") || Infinity) - (Date.parse(expiryOf(b) ?? "") || Infinity))[0]
}

async function modelsOfPlan(row, cookie, options) {
  const direct = modelList(row.models)
  if (direct) return direct
  let catalog = []
  try {
    catalog = asList(await consoleJson(CONSOLE.catalog, cookie, options))
  } catch {
    // 退到用套餐自己的 code 再问一次。
  }
  let matches = catalog.filter((item) => String(item?.code) === String(row.resourceId))
  if (matches.length === 0 && isText(row.resourceId)) {
    try {
      catalog = asList(await consoleJson(`${CONSOLE.catalog}&code=${encodeURIComponent(row.resourceId)}`, cookie, options))
      matches = catalog.filter((item) => String(item?.code) === String(row.resourceId))
    } catch {
      // 下面统一报错。
    }
  }
  if (matches.length === 1) {
    const models = modelList(matches[0].models)
    if (models) return models
  }
  throw new ScnetError("未能读取此套餐的模型列表，请稍后重新登录，或用手动方式填写模型 ID", "no-models")
}

/**
 * 一次读全：账号身份、套餐、已有 Token Plan Key、套餐模型。
 * 只读取**已存在**的 Key，不创建、不重置。
 */
export async function accountInfo(cookie, options = {}) {
  const profile = await consoleJson(CONSOLE.profile, cookie, options)
  const userId = profile?.id ?? profile?.userId
  if (!profile || typeof profile !== "object" || !userId) {
    throw new ScnetError("SCNet 未返回账号身份，请重新登录", "denied")
  }
  const rows = await plans(cookie, options)
  const row = pickPlan(rows)
  const keyData = await consoleJson(CONSOLE.key, cookie, options)
  const raw = typeof keyData === "string"
    ? keyData
    : keyData?.apiKey ?? keyData?.apikey ?? keyData?.key ?? keyData?.secret ?? keyData?.token
  const key = typeof raw === "string" ? raw.trim() : ""
  if (!key || /[\s*…]/.test(key)) {
    throw new ScnetError("未能读取现有套餐密钥，请在 Token Plan 页面确认密钥可用后重试；本插件不会创建或重置密钥", "no-key")
  }
  return {
    user: String(profile.userName || profile.id || userId),
    userId: String(userId),
    key,
    plan: { id: planId(row), name: planName(row), models: await modelsOfPlan(row, cookie, options) },
  }
}

/** magpie 的 `auth.usage`：显示剩余 Credits、已用/总额与到期时间。 */
export async function usage(getAuth, options = {}) {
  const auth = await getAuth()
  const metadata = auth?.metadata ?? {}
  // 额度读失败绝不能让一把有效的推理 Key 变成"已退出"。
  const base = { user: metadata.email || "", signIn: "kept" }
  if (auth?.type !== "api" || metadata.quota !== "console" || !metadata.consoleCookie || !metadata.quotaPlan) {
    return { ...base, error: "未连接账号额度 · 重新登录并连接额度查询后显示 Credits" }
  }
  try {
    const rows = await plans(metadata.consoleCookie, options)
    const matches = rows.filter((row) => planId(row) === metadata.quotaPlan)
    if (matches.length !== 1) throw new ScnetError("找不到唯一的已选套餐，请重新登录并选择套餐", "denied")
    const row = matches[0]
    const total = firstNumber(row, TOTAL_FIELDS)
    const used = firstNumber(row, USED_FIELDS)
    if (total === undefined || total <= 0 || used === undefined) {
      throw new ScnetError("套餐未返回完整 Credits 用量，请在 SCNet 控制台核对", "denied")
    }
    const until = date(row.maxExpireTime || row.expireTime || row.endTime)
    const plan = String(planName(row))
    if (until && Date.parse(until) <= Date.now()) {
      return { ...base, plan, until, error: "所选套餐已到期，请在 SCNet 控制台核对续订状态" }
    }
    if (row.status && row.status !== "enable") {
      return { ...base, plan, until, error: "所选套餐当前未启用，请在 SCNet 控制台核对" }
    }
    const remaining = Math.max(0, total - used)
    const format = (value) => value.toLocaleString("en-US", { maximumFractionDigits: 6 })
    return {
      ...base,
      plan,
      until,
      balance: `${format(remaining)} Credits`,
      windows: [{
        name: "套餐 Credits",
        used: used / total * 100,
        amount: used,
        limit: total,
        unit: "Credits",
        display: `已用 ${format(used)} / ${format(total)} · 剩余 ${format(remaining)} Credits`,
        resetsAt: date(row.resetTime || row.resetAt || row.nextResetTime || row.monthResetTime),
      }],
    }
  } catch (error) {
    return { ...base, error: error?.message || "额度查询失败，请稍后重试" }
  }
}

export { consoleJson }

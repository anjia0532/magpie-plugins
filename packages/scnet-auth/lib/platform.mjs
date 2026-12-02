/**
 * 平台面：桌面端 accessToken / 手机验证码 → 平台会话 → 模型 API Key。
 *
 * 模型面只认 `Bearer sk-…`，而用户手上的 accessToken 是平台面登录票，中间必须换一次：
 *
 *   POST /ac/api/auth/loginDesktopClientByToken.action   → Set-Cookie + X-Jwt-Access-Token
 *   POST /acx/llm/api-key/createActivityApiKey           → 活动 Key（形态不保证合法）
 *   ↳ 不合格则走标准链路：集群账号 → 开通模型服务 → 查/建 scnet-client-member-* Key
 *
 * 会话 Cookie 只在本次登录的内存里用，不写进账号凭据。
 */

import {
  CLIENT_UA, CLIENT_VERSION, MODEL_BASE, ScnetError, TIMEOUT_MS, WEB_ORIGIN, snippet,
} from "./endpoints.mjs"

const isText = (value) => typeof value === "string" && value.trim().length > 0

/** 只保留平台会话真正需要的两个 Cookie，且顺序固定。 */
export function mergeCookie(base, fresh) {
  const pairs = new Map()
  for (const source of [base, fresh]) {
    for (const part of String(source ?? "").split(";")) {
      const at = part.indexOf("=")
      if (at < 0) continue
      const name = part.slice(0, at).trim()
      if (name === "Token" || name === "jsessionid") pairs.set(name, part.slice(at + 1).trim())
    }
  }
  return ["jsessionid", "Token"]
    .filter((name) => pairs.get(name))
    .map((name) => `${name}=${pairs.get(name)}`)
    .join("; ")
}

/** 从响应的 Set-Cookie 里取会话 Cookie。 */
function sessionCookieFrom(headers) {
  const list = typeof headers?.getSetCookie === "function"
    ? headers.getSetCookie()
    : [headers?.get("set-cookie")].filter(Boolean)
  return mergeCookie("", list.join("; "))
}

/** accessToken 的形态：三段非空（JWT）。 */
export function looksLikeJwt(value) {
  const parts = String(value ?? "").trim().split(".")
  return parts.length === 3 && parts.every((part) => part.length > 0)
}

function platformEnvelope(op, body) {
  let value
  try {
    value = JSON.parse(body)
  } catch {
    throw new ScnetError(`${op}响应不是 JSON：${snippet(body)}`)
  }
  const code = value?.code === undefined ? undefined : String(value.code)
  if (code !== undefined && code !== "0") {
    const reason = value?.msg ?? value?.message ?? "（上游未返回原因）"
    throw new ScnetError(`${op}被拒（code=${code}）：${snippet(reason, 120)}`, "denied")
  }
  return value
}

/** 发一次平台面表单请求，返回状态码、响应体与本轮下发的 Cookie。 */
export async function postForm(path, form, cookie, { fetchImpl = fetch } = {}) {
  const headers = {
    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
    source: "Electron",
    version: CLIENT_VERSION,
    "User-Agent": CLIENT_UA,
  }
  if (cookie) headers.Cookie = cookie
  let response
  try {
    response = await fetchImpl(`${WEB_ORIGIN}${path}`, {
      method: "POST",
      headers,
      body: form.toString(),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch {
    throw new ScnetError(`连不上超算互联网（${path}），请检查网络后重试`)
  }
  return {
    status: response.status,
    body: await response.text(),
    cookie: sessionCookieFrom(response.headers),
  }
}

function parseSession(op, status, body, cookie) {
  if (!(status >= 200 && status < 300)) {
    throw new ScnetError(`${op}失败（HTTP ${status}）：${snippet(body)}`)
  }
  const value = platformEnvelope(op, body)
  const data = value?.data ?? {}
  const accessToken = ["X-Jwt-Access-Token", "token", "accessToken"]
    .map((key) => data[key])
    .find((candidate) => isText(candidate))
  if (!isText(accessToken)) {
    throw new ScnetError(`${op}没有返回 accessToken，请确认复制的是桌面端 accessToken`)
  }
  if (!isText(cookie)) {
    throw new ScnetError(`${op}响应缺少会话 Cookie（Token / jsessionid），无法继续`)
  }
  return {
    cookie,
    accessToken: accessToken.trim(),
    longToken: isText(data.token) ? data.token.trim() : "",
    userId: String(data.id ?? "").trim(),
    userName: isText(data.userName) ? data.userName.trim() : "",
  }
}

/** 桌面端 accessToken → 平台会话。 */
export async function loginByDesktopToken(token, options = {}) {
  if (!isText(token)) throw new ScnetError("desktopToken 不能为空")
  const form = new URLSearchParams({ desktopToken: token.trim(), sensors_anon_id: "" })
  const { status, body, cookie } = await postForm(
    "/ac/api/auth/loginDesktopClientByToken.action", form, null, options,
  )
  return parseSession("超算互联网登录", status, body, cookie)
}

/** 发送手机验证码，返回"本轮登录的票"（会话 Cookie）。 */
export async function sendPhoneCode(phone, options = {}) {
  if (!isText(phone)) throw new ScnetError("手机号不能为空")
  const form = new URLSearchParams({ phoneNum: phone.trim() })
  const { status, body, cookie } = await postForm(
    "/ac/api/auth/sendDesktopClientPhoneCode.action", form, null, options,
  )
  if (!(status >= 200 && status < 300)) {
    throw new ScnetError(`发送验证码失败（HTTP ${status}）：${snippet(body)}`)
  }
  platformEnvelope("发送验证码", body)
  if (!isText(cookie)) throw new ScnetError("发码响应缺少会话 Cookie，请重新获取验证码")
  return cookie
}

/** 手机号 + 短信验证码登录。 */
export async function loginByPhoneCode(phone, code, cookie, options = {}) {
  if (!isText(code)) throw new ScnetError("验证码不能为空")
  if (!isText(cookie)) throw new ScnetError("登录会话已失效：请重新获取验证码", "expired")
  const form = new URLSearchParams({
    messageCode: code.trim(), sensors_anon_id: "", isSevenDaysValidity: "true",
  })
  const { status, body, cookie: fresh } = await postForm(
    "/ac/api/auth/loginDesktopClientByPhoneCode.action", form, cookie, options,
  )
  const session = parseSession("超算互联网手机号登录", status, body, mergeCookie(cookie, fresh))
  if (!session.userName) session.userName = phone.trim()
  return session
}

/** 平台面 JSON 调用（`/acx`），返回信封里的 `data`。 */
export async function acx(session, method, path, query = {}, body, { fetchImpl = fetch } = {}) {
  const url = new URL(`${WEB_ORIGIN}/acx${path}`)
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value))
  const headers = {
    Cookie: session.cookie,
    token: session.accessToken,
    source: "Electron",
    version: CLIENT_VERSION,
    "User-Agent": CLIENT_UA,
  }
  const init = {
    method,
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }
  if (body !== undefined) {
    headers["Content-Type"] = "application/json"
    init.body = JSON.stringify(body)
  }
  let response
  try {
    response = await fetchImpl(url, init)
  } catch {
    throw new ScnetError(`平台请求失败（${path}），请检查网络后重试`)
  }
  const text = await response.text()
  if (!(response.status >= 200 && response.status < 300)) {
    throw new ScnetError(`平台请求失败（${path}，HTTP ${response.status}）：${snippet(text)}`)
  }
  const value = platformEnvelope(`平台请求（${path}）`, text)
  return value?.data ?? null
}

/** 从平台返回里找出 Key 本体（字段名不统一，且可能再套一层 `data`）。 */
export function findKey(value) {
  if (isText(value)) return value.trim()
  if (!value || typeof value !== "object") return ""
  for (const name of ["apiKey", "apikey", "key", "secret"]) {
    if (isText(value[name])) return value[name].trim()
  }
  return value.data ? findKey(value.data) : ""
}

/** 用 `GET /models` 探活一把 Key（只有 2xx 才算可用）。 */
export async function keyWorks(apiKey, { fetchImpl = fetch } = {}) {
  try {
    const response = await fetchImpl(`${MODEL_BASE}/models`, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    return response.status >= 200 && response.status < 300
  } catch {
    return false
  }
}

/** 模型面的真实目录（`GET /models`），取 `data[].id`。 */
export async function listModelIds(apiKey, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${MODEL_BASE}/models`, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!(response.status >= 200 && response.status < 300)) {
    throw new ScnetError(`模型目录读取失败（HTTP ${response.status}）`)
  }
  const payload = await response.json()
  const rows = Array.isArray(payload?.data) ? payload.data : []
  return rows
    .map((row) => (isText(row?.id) ? row.id.trim() : ""))
    .filter((id) => id.length > 0)
    .filter((id, index, list) => list.indexOf(id) === index)
}

/** 活动 Key：桌面端"一键领取"，形态不保证合法，调用方要再验一次。 */
async function activityKey(session, options) {
  const data = await acx(session, "POST", "/llm/api-key/createActivityApiKey", {}, {}, options)
  const apiKey = findKey(data)
  if (!apiKey) {
    throw new ScnetError("平台没有返回活动模型 Key（可能需要先在平台开通模型服务）", "no-key")
  }
  return apiKey
}

async function clusterUsers(session, options) {
  const data = await acx(session, "GET", "/user/users/cluster-user-detail", {}, undefined, options)
  return Array.isArray(data) ? data : []
}

/** 取"主团队账号"：唯一且为 Leader、状态正常。 */
export function primaryClusterUser(users) {
  const seen = new Set()
  const leaders = users
    .filter((row) => isText(row?.accountId) && !seen.has(row.accountId) && seen.add(row.accountId))
    .filter((row) => String(row.memberType ?? "").toLowerCase() === "leader")
  if (leaders.length === 0) throw new ScnetError("当前账号不是团队 Leader，请联系团队管理员", "ineligible")
  if (leaders.length > 1) throw new ScnetError("当前账号管理的团队账号不唯一，请联系团队管理员确认", "ineligible")
  const user = leaders[0]
  if (!isText(user.groupId) || !isText(user.userId)) {
    throw new ScnetError("团队账号信息不完整，请联系团队管理员", "ineligible")
  }
  const status = String(user.accountDetail?.status ?? "").toLowerCase()
  if (status && status !== "normal" && status !== "active") {
    throw new ScnetError("团队账号已停用，请联系团队管理员", "ineligible")
  }
  return { accountId: user.accountId, groupId: user.groupId, createUser: user.userId }
}

async function ensureModelService(session, accountId, options) {
  const query = { accountId }
  const read = async () => {
    const data = await acx(session, "GET", "/llm/account/config/status", query, undefined, options)
    return String(data?.modelServiceEnabled ?? "")
  }
  const state = await read()
  if (state === "1") return
  if (state !== "" && state !== "0") throw new ScnetError("模型服务授权状态不可用", "denied")
  await acx(session, "POST", "/llm/account/config/authorize", query, undefined, options)
  if (await read() !== "1") {
    throw new ScnetError("模型服务授权未生效，请先在平台开通模型服务", "ineligible")
  }
}

async function standardKey(session, options) {
  const user = primaryClusterUser(await clusterUsers(session, options))
  await ensureModelService(session, user.accountId, options)
  const apiKeyName = `scnet-client-member-${user.createUser}`

  for (const record of await listKeys(session, user, options)) {
    if (String(record?.apiKeyName ?? "") !== apiKeyName) continue
    if (String(record?.accountId ?? "") !== user.accountId) continue
    if (String(record?.keyStatus ?? "") !== "100") {
      throw new ScnetError("客户端 API Key 已失效或受限，请在平台检查该 Key 状态后重试", "denied")
    }
    const detail = await acx(session, "GET", "/llm/api-key/detail", { id: record.id }, undefined, options)
    if (String(detail?.accountId ?? "") !== user.accountId || String(detail?.createUser ?? "") !== user.createUser) {
      throw new ScnetError("API Key 归属与当前账号不一致", "denied")
    }
    const apiKey = findKey(detail)
    if (!apiKey) throw new ScnetError("API Key 明文不可用", "no-key")
    if (apiKey.includes("*")) throw new ScnetError("API Key 明文不可用（上游只返回了脱敏值）", "no-key")
    return apiKey
  }

  const created = await acx(session, "POST", "/llm/api-key/create", {}, {
    createUser: user.createUser,
    apiKeyName,
    serviceTypes: ["model"],
    accessibleModelScope: "ALL",
    groupId: user.groupId,
    accountId: user.accountId,
  }, options)
  const apiKey = findKey(created)
  if (!apiKey) throw new ScnetError("创建模型 Key 时上游没有返回 apiKey", "no-key")
  return apiKey
}

async function listKeys(session, user, options) {
  const rows = []
  for (let page = 1; page <= 10; page += 1) {
    const data = await acx(session, "POST", "/llm/api-key/query", {}, {
      createUser: user.createUser,
      accountId: user.accountId,
      groupId: user.groupId,
      serviceType: "model",
      page,
      size: 100,
    }, options)
    const records = Array.isArray(data?.records) ? data.records : Array.isArray(data) ? data : []
    rows.push(...records)
    const pages = Number(data?.pages ?? 1)
    if (!Number.isFinite(pages) || page >= pages) break
  }
  return rows
}

/** 会话 → 可用模型 Key：活动 Key 优先（按形态与探活验收），否则走标准链路。 */
export async function ensureModelKey(session, options = {}) {
  try {
    const candidate = await activityKey(session, options)
    if (candidate.startsWith("sk-") && !candidate.includes("*") && await keyWorks(candidate, options)) {
      return candidate
    }
  } catch (error) {
    // 活动 Key 不可用就退回标准链路；真正的拒绝（如未开通模型服务）由标准链路再说一遍。
    if (error?.kind === "expired") throw error
  }
  return standardKey(session, options)
}

/** 把一次平台会话落成账号记录（三条登录入口共用）。 */
export async function accountFromSession(session, { longToken, ...options } = {}) {
  const apiKey = await ensureModelKey(session, options)
  const secret = { apiKey, userId: session.userId, userName: session.userName }
  const ticket = isText(longToken) ? longToken.trim() : session.longToken
  if (isText(ticket)) secret.desktopToken = ticket
  return secret
}

/**
 * 续期：用长效票（登录响应里的 `token`，默认 7 天）重登一次。
 *
 * 先探活已保存的模型 Key——**还活着就复用，只刷新登录票**，避免每次续期都在平台
 * 新建一把活动 Key；只有 Key 真的不可用（被撤销 / 被风控）才重新领取。
 */
export async function renewCredential(secret = {}, options = {}) {
  const ticket = String(secret.desktopToken ?? "").trim()
  if (!ticket) {
    throw new ScnetError("账号没有长效登录票，请重新用短信验证码或 accessToken 登录", "expired")
  }
  const session = await loginByDesktopToken(ticket, options)
  const current = String(secret.apiKey ?? "").trim()
  if (isText(current) && !current.includes("*") && await keyWorks(current, options)) {
    return {
      ...secret,
      apiKey: current,
      // 重登有时会换发新票；有新的就用新的，否则沿用旧的。
      desktopToken: session.longToken || ticket,
      userId: session.userId || secret.userId || "",
      userName: session.userName || secret.userName || "",
    }
  }
  const fresh = await accountFromSession(session, { longToken: session.longToken || ticket, ...options })
  return { ...secret, ...fresh }
}

/** 平台模型目录：带 `maxToken` 与 `modalities` / `tags` / `protocols`，需要平台会话。 */
export async function consoleModels(longToken, options = {}) {
  const session = await loginByDesktopToken(longToken, options)
  const data = await acx(session, "GET", "/llm/api/console/model", {}, undefined, options)
  if (Array.isArray(data)) return data
  return Array.isArray(data?.data) ? data.data : []
}

/**
 * 模型 Key 的形态校验与归一化。
 *
 * 用户可能从控制台、桌面端或文档里复制到各种形状：带 `Bearer `、带引号、
 * 带整行说明、尾部带 `=`。这里只做"看起来像不像一把 Key"的判断，真正的
 * 有效性由一次 `GET /models` 探活确认。
 */

/** Token Plan 与按量付费 Key 都以 `sk-` 开头。 */
export const KEY_PREFIX = "sk-"

/** `Bearer xxx` 前缀可以叠多层，统一剥掉。 */
export function stripBearer(raw) {
  let value = String(raw ?? "").trim()
  while (/^bearer\s+/i.test(value)) value = value.replace(/^bearer\s+/i, "").trim()
  return value
}

/** 从整段文本里抽出第一把 `sk-` Key；抽不到返回空串。 */
export function extractKey(text) {
  const at = text.indexOf(KEY_PREFIX)
  if (at < 0) return ""
  const body = text.slice(at + KEY_PREFIX.length).match(/^[A-Za-z0-9_\-+/=]*/)?.[0] ?? ""
  return body ? `${KEY_PREFIX}${body}` : ""
}

/** 粘贴归一化：去前缀、去引号、抽裸 Key。 */
export function normalizeKey(raw) {
  const value = stripBearer(raw).replace(/^["'`]+|["'`]+$/g, "").trim().replace(/[;,\s]+$/, "")
  return extractKey(value) || value.replace(/\s+/g, "")
}

/** 形态检查：`sk-` + base64 字符集（平台下发的 Key 尾部可能带 `=`）。 */
export function shapeOk(key) {
  const value = String(key ?? "")
  return value.startsWith(KEY_PREFIX)
    && value.length > KEY_PREFIX.length
    && /^[A-Za-z0-9_\-+/=]+$/.test(value.slice(KEY_PREFIX.length))
}

/** Key 尾四位，界面只展示这个。 */
export function keyTail(key) {
  const value = String(key ?? "")
  return value.length > 4 ? `…${value.slice(-4)}` : ""
}

/** 手机号只展示中段打码后的形态。 */
export function maskPhone(phone) {
  const value = String(phone ?? "").trim()
  return value.length === 11 ? `${value.slice(0, 3)}****${value.slice(-4)}` : value
}

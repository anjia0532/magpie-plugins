import test from "node:test"
import assert from "node:assert/strict"
import {
  accountInfo, cookieError, date, firstNumber, hasCredits, modelList, pickPlan, usage,
} from "../lib/console.mjs"

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } })

function router(routes) {
  const calls = []
  const fetchImpl = async (input, init = {}) => {
    const url = typeof input === "string" ? input : (input.url ?? String(input))
    calls.push({ url, init })
    for (const [pattern, handler] of routes) if (url.includes(pattern)) return handler(url, init)
    throw new Error(`未预期的请求：${url}`)
  }
  return { fetchImpl, calls }
}

const plan = (over = {}) => ({
  resourceAccountId: "ra-1", name: "DeepSeek 活动套餐", status: "enable",
  totalAmount: 1000, usedAmount: 200, maxExpireTime: "2030-01-01 00:00:00",
  models: "DeepSeek-V4.1-Flash-1017-Event", ...over,
})

test("Cookie 形态检查", () => {
  assert.match(cookieError(""), /请粘贴/)
  assert.match(cookieError("Cookie: a=b"), /只填写/)
  assert.match(cookieError("a=b\nc=d"), /只填写/)
  assert.equal(cookieError("a=b; c=d"), undefined)
})

test("套餐字段：取第一个合法数值，空串与负数不算 0", () => {
  assert.equal(firstNumber({ totalAmount: "12.5" }, ["totalAmount", "All"]), 12.5)
  assert.equal(firstNumber({ totalAmount: "", All: 7 }, ["totalAmount", "All"]), 7)
  assert.equal(firstNumber({ totalAmount: -1 }, ["totalAmount"]), undefined)
  assert.equal(firstNumber({}, ["totalAmount"]), undefined)
  assert.equal(hasCredits(plan()), true)
  assert.equal(hasCredits(plan({ usedAmount: 1000 })), false)
  assert.equal(hasCredits(plan({ totalAmount: 0 })), false)
})

test("没有时区的时间按北京时间解释", () => {
  assert.equal(date("2030-01-01 08:00:00"), "2030-01-01T00:00:00.000Z")
  assert.equal(date("2030-01-01T00:00:00Z"), "2030-01-01T00:00:00.000Z")
  assert.equal(date(""), undefined)
})

test("模型列表按逗号或换行分隔，非法整体判空", () => {
  assert.equal(modelList("GLM-5.3,DeepSeek-V4.1"), "GLM-5.3,DeepSeek-V4.1")
  assert.equal(modelList("GLM-5.3\nGLM-5.3"), "GLM-5.3")
  assert.equal(modelList("含 空格"), "")
  assert.equal(modelList(undefined), "")
})

test("选套餐：先要有剩余 Credits，再比到期时间", () => {
  const now = Date.parse("2030-06-01T00:00:00Z")
  const picked = pickPlan([
    plan({ resourceAccountId: "a", usedAmount: 1000, maxExpireTime: "2031-01-01 00:00:00" }),
    plan({ resourceAccountId: "b", usedAmount: 10, maxExpireTime: "2032-01-01 00:00:00" }),
    plan({ resourceAccountId: "c", usedAmount: 10, maxExpireTime: "2030-09-01 00:00:00" }),
  ], now)
  assert.equal(picked.resourceAccountId, "c")

  assert.throws(() => pickPlan([plan({ status: "disabled" })], now), /没有可用的 Token Plan/)
  assert.throws(() => pickPlan([plan({ maxExpireTime: "2020-01-01 00:00:00" })], now), /没有可用的 Token Plan/)
  assert.throws(() => pickPlan([
    plan({ maxExpireTime: "2031-01-01 00:00:00" }),
    plan({ maxExpireTime: "2031-01-01 00:00:00", usedAmount: 1 }),
  ], now), /套餐标识重复/)
})

test("浏览器会话一次读全账号、套餐、已有 Key 与套餐模型", async () => {
  const { fetchImpl, calls } = router([
    ["/user/users/current-user-info", () => json({ code: "0", data: { id: 7, userName: "张三" } })],
    ["tokenplan/list", () => json({ code: "0", data: [plan()] })],
    ["token-plan/query", () => json({ code: "0", data: { apiKey: "sk-tp-1" } })],
  ])
  const info = await accountInfo("a=b", { fetchImpl })
  assert.equal(info.user, "张三")
  assert.equal(info.userId, "7")
  assert.equal(info.key, "sk-tp-1")
  assert.deepEqual(info.plan, { id: "ra-1", name: "DeepSeek 活动套餐", models: "DeepSeek-V4.1-Flash-1017-Event" })
  // 只读：没有创建/重置 Key 的写请求。
  assert.equal(calls.length, 3)
})

test("会话失效时报「重新登录」，而不是通用错误", async () => {
  const { fetchImpl } = router([["/user/users/current-user-info", () => json({ code: "401" })]])
  await assert.rejects(accountInfo("a=b", { fetchImpl }), (error) => {
    assert.equal(error.kind, "expired")
    assert.match(error.message, /重新登录/)
    return true
  })
})

test("已有 Key 被脱敏或缺失时不冒充可用", async () => {
  const { fetchImpl } = router([
    ["/user/users/current-user-info", () => json({ code: "0", data: { id: 7 } })],
    ["tokenplan/list", () => json({ code: "0", data: [plan()] })],
    ["token-plan/query", () => json({ code: "0", data: { apiKey: "sk-tp-****abcd" } })],
  ])
  await assert.rejects(accountInfo("a=b", { fetchImpl }), /不会创建或重置密钥/)
})

test("额度：显示剩余 Credits 与用量窗口", async () => {
  const { fetchImpl } = router([["tokenplan/list", () => json({ code: "0", data: [plan()] })]])
  const getAuth = async () => ({
    type: "api",
    metadata: { email: "超算互联网 · 张三", quota: "console", consoleCookie: "a=b", quotaPlan: "ra-1" },
  })
  const result = await usage(getAuth, { fetchImpl })
  assert.equal(result.balance, "800 Credits")
  assert.equal(result.plan, "DeepSeek 活动套餐")
  assert.equal(result.windows[0].unit, "Credits")
  assert.equal(result.windows[0].used, 20)
  assert.equal(result.signIn, "kept")
})

test("额度读失败也不标记退出登录", async () => {
  const { fetchImpl } = router([["tokenplan/list", () => json({ code: "500" })]])
  const getAuth = async () => ({
    type: "api",
    metadata: { email: "x", quota: "console", consoleCookie: "a=b", quotaPlan: "ra-1" },
  })
  const result = await usage(getAuth, { fetchImpl })
  assert.equal(result.signIn, "kept")
  assert.match(result.error, /返回异常/)
})

test("没连额度查询时给出可执行的提示", async () => {
  const result = await usage(async () => ({ type: "api", metadata: {} }))
  assert.match(result.error, /未连接账号额度/)
})

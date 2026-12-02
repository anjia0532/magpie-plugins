import test from "node:test"
import assert from "node:assert/strict"
import {
  accountFromSession, consoleModels, ensureModelKey, findKey, keyWorks, listModelIds, loginByDesktopToken,
  loginByPhoneCode, looksLikeJwt, mergeCookie, primaryClusterUser, renewCredential, sendPhoneCode,
} from "../lib/platform.mjs"

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } })

function router(routes) {
  const calls = []
  const fetchImpl = async (input, init = {}) => {
    const url = typeof input === "string" ? input : (input.url ?? String(input))
    calls.push({ url, init })
    for (const [pattern, handler] of routes) {
      if (url.includes(pattern)) return handler(url, init)
    }
    throw new Error(`未预期的请求：${url}`)
  }
  return { fetchImpl, calls }
}

test("桌面端 accessToken 换到会话：Cookie、accessToken、长效票与用户信息", async () => {
  const { fetchImpl, calls } = router([
    ["loginDesktopClientByToken.action", () => json(
      { code: "0", data: { "X-Jwt-Access-Token": "jwt-1", token: "long-1", id: 42, userName: "张三" } },
      200,
      { "set-cookie": "Token=cookie-token; Path=/; jsessionid=cookie-session; Path=/" },
    )],
  ])
  const session = await loginByDesktopToken("a.b.c", { fetchImpl })
  assert.equal(session.cookie, "jsessionid=cookie-session; Token=cookie-token")
  assert.equal(session.accessToken, "jwt-1")
  assert.equal(session.longToken, "long-1")
  assert.equal(session.userId, "42")
  assert.equal(session.userName, "张三")
  assert.match(calls[0].init.body, /desktopToken=a\.b\.c/)
  assert.equal(calls[0].init.headers.Cookie, undefined)
})

test("登录没有 accessToken 或者没有会话 Cookie 时直接失败", async () => {
  const missingJwt = router([["loginDesktopClientByToken.action", () => json({ code: "0", data: {} })]])
  await assert.rejects(loginByDesktopToken("a.b.c", { fetchImpl: missingJwt.fetchImpl }), /没有返回 accessToken/)

  const missingCookie = router([["loginDesktopClientByToken.action", () =>
    json({ code: "0", data: { "X-Jwt-Access-Token": "jwt" } })]])
  await assert.rejects(loginByDesktopToken("a.b.c", { fetchImpl: missingCookie.fetchImpl }), /缺少会话 Cookie/)
})

test("平台拒绝的响应只报 code，不回显响应体", async () => {
  const { fetchImpl } = router([["loginDesktopClientByToken.action", () =>
    json({ code: "1001", msg: "登录票已失效" })]])
  await assert.rejects(loginByDesktopToken("a.b.c", { fetchImpl }), (error) => {
    assert.match(error.message, /code=1001/)
    assert.equal(error.kind, "denied")
    return true
  })
})

test("发码返回本轮会话 Cookie，验证码登录会把它带上并合并回包", async () => {
  const { fetchImpl, calls } = router([
    ["sendDesktopClientPhoneCode.action", () => json({ code: "0" }, 200, { "set-cookie": "jsessionid=s1; Path=/" })],
    ["loginDesktopClientByPhoneCode.action", () => json(
      { code: "0", data: { "X-Jwt-Access-Token": "jwt-2" } },
      200,
      { "set-cookie": "Token=t2; Path=/" },
    )],
  ])
  const cookie = await sendPhoneCode("13800138000", { fetchImpl })
  assert.equal(cookie, "jsessionid=s1")
  const session = await loginByPhoneCode("13800138000", "123456", cookie, { fetchImpl })
  assert.equal(session.cookie, "jsessionid=s1; Token=t2")
  assert.equal(session.userName, "13800138000")
  assert.equal(calls[1].init.headers.Cookie, "jsessionid=s1")
  assert.match(calls[1].init.body, /isSevenDaysValidity=true/)
})

test("活动 Key 可用就直接用，不可用退回标准链路", async () => {
  const good = router([
    ["createActivityApiKey", () => json({ code: "0", data: { apiKey: "sk-activity" } })],
    ["/models", () => json({ data: [] })],
  ])
  assert.equal(await ensureModelKey({ cookie: "c", accessToken: "t" }, { fetchImpl: good.fetchImpl }), "sk-activity")

  const broken = router([
    ["createActivityApiKey", () => json({ code: "0", data: { apiKey: "sk-broken" } })],
    ["/models", () => json({ error: "unauthorized" }, 401)],
    ["/user/users/cluster-user-detail", () => json({
      code: "0",
      data: [{ accountId: "acct-1", groupId: "grp-1", userId: "user-1", memberType: "Leader", accountDetail: { status: "normal" } }],
    })],
    ["/llm/account/config/status", () => json({ code: "0", data: { modelServiceEnabled: "1" } })],
    ["/llm/api-key/query", () => json({ code: "0", data: { records: [], pages: 1 } })],
    ["/llm/api-key/create", () => json({ code: "0", data: { apiKey: "sk-standard" } })],
  ])
  assert.equal(
    await ensureModelKey({ cookie: "c", accessToken: "t" }, { fetchImpl: broken.fetchImpl }),
    "sk-standard",
  )
})

test("团队账号不是 Leader、或者不唯一时给出明确原因", () => {
  assert.throws(() => primaryClusterUser([]), /不是团队 Leader/)
  assert.throws(() => primaryClusterUser([
    { accountId: "a", groupId: "g", userId: "u", memberType: "Member" },
  ]), /不是团队 Leader/)
  assert.throws(() => primaryClusterUser([
    { accountId: "a", groupId: "g", userId: "u", memberType: "Leader" },
    { accountId: "b", groupId: "g", userId: "v", memberType: "Leader" },
  ]), /不唯一/)
  assert.throws(() => primaryClusterUser([
    { accountId: "a", groupId: "g", userId: "u", memberType: "Leader", accountDetail: { status: "frozen" } },
  ]), /已停用/)
})

test("会话落成账号：Key、用户与长效票都写进 secret", async () => {
  const { fetchImpl } = router([
    ["createActivityApiKey", () => json({ code: "0", data: { apiKey: "sk-activity" } })],
    ["/models", () => json({ data: [] })],
  ])
  const secret = await accountFromSession(
    { cookie: "c", accessToken: "t", longToken: "long-from-login", userId: "42", userName: "张三" },
    { fetchImpl },
  )
  assert.deepEqual(secret, { apiKey: "sk-activity", userId: "42", userName: "张三", desktopToken: "long-from-login" })
})

test("Cookie 只保留 Token 与 jsessionid，且顺序固定", () => {
  assert.equal(mergeCookie("Token=a; foo=1", "jsessionid=b"), "jsessionid=b; Token=a")
  assert.equal(mergeCookie("", ""), "")
})

test("accessToken 的形态判断", () => {
  assert.equal(looksLikeJwt("a.b.c"), true)
  assert.equal(looksLikeJwt("sk-abc"), false)
  assert.equal(looksLikeJwt("a..c"), false)
})

test("Key 取值兼容多种字段名与再套一层的 data", () => {
  assert.equal(findKey({ apiKey: "sk-a" }), "sk-a")
  assert.equal(findKey({ data: { apikey: "sk-b" } }), "sk-b")
  assert.equal(findKey("sk-c"), "sk-c")
  assert.equal(findKey({ other: 1 }), "")
})

test("探活与目录读取", async () => {
  const ok = router([["/models", () => json({ data: [{ id: "SCNet-Max" }, { id: "SCNet-Max" }, { id: "DeepSeek-V4.1-Flash-1017-Event" }] })]])
  assert.equal(await keyWorks("sk-a", { fetchImpl: ok.fetchImpl }), true)
  assert.deepEqual(await listModelIds("sk-a", { fetchImpl: ok.fetchImpl }), ["SCNet-Max", "DeepSeek-V4.1-Flash-1017-Event"])

  const denied = router([["/models", () => json({}, 403)]])
  assert.equal(await keyWorks("sk-a", { fetchImpl: denied.fetchImpl }), false)
})

test("续期：旧 Key 还活着就复用，只刷新登录票", async () => {
  const { fetchImpl } = router([
    ["loginDesktopClientByToken.action", () => json(
      { code: "0", data: { "X-Jwt-Access-Token": "jwt-3", token: "long-2", id: 42, userName: "张三" } },
      200, { "set-cookie": "Token=t3; jsessionid=j3" },
    )],
    ["/models", () => json({ data: [] })],
  ])
  const renewed = await renewCredential({ apiKey: "sk-alive", desktopToken: "long-1" }, { fetchImpl })
  assert.equal(renewed.apiKey, "sk-alive", "探活通过就不要再领一把新 Key")
  assert.equal(renewed.desktopToken, "long-2", "重登换发了新票就用新票")
  assert.equal(renewed.userId, "42")
  assert.equal(renewed.userName, "张三")
})

test("续期：Key 不可用时重新领取", async () => {
  let probe = 0
  const { fetchImpl } = router([
    ["loginDesktopClientByToken.action", () => json(
      { code: "0", data: { "X-Jwt-Access-Token": "jwt-4", token: "long-2", id: 42 } },
      200, { "set-cookie": "Token=t4" },
    )],
    ["/models", () => {
      probe += 1
      return probe === 1 ? json({}, 401) : json({ data: [] })
    }],
    ["createActivityApiKey", () => json({ code: "0", data: { apiKey: "sk-fresh" } })],
  ])
  const renewed = await renewCredential({ apiKey: "sk-dead", desktopToken: "long-1" }, { fetchImpl })
  assert.equal(renewed.apiKey, "sk-fresh")
  assert.equal(renewed.desktopToken, "long-2")
})

test("续期：没有长效票时明确要求重新登录", async () => {
  await assert.rejects(renewCredential({ apiKey: "sk-a" }), (error) => {
    assert.equal(error.kind, "expired")
    assert.match(error.message, /长效登录票/)
    return true
  })
})

test("平台模型目录：解出 data 数组", async () => {
  const { fetchImpl, calls } = router([
    ["loginDesktopClientByToken.action", () => json(
      { code: "0", data: { "X-Jwt-Access-Token": "jwt-5" } }, 200, { "set-cookie": "Token=t5" },
    )],
    ["/llm/api/console/model", () => json({ code: "0", data: [{ modelName: "GLM-5.3" }] })],
  ])
  const rows = await consoleModels("long-1", { fetchImpl })
  assert.deepEqual(rows, [{ modelName: "GLM-5.3" }])
  assert.ok(calls.some((call) => call.url.includes("/acx/llm/api/console/model")))
})

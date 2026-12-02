import test from "node:test"
import assert from "node:assert/strict"
import { SCNetAuthPlugin, modelIds } from "../index.mjs"

const entry = (id, over = {}) => ({
  id, name: id, context: 128_000, output: 8192,
  images: true, video: false, toolcall: true, reasoning: true, ...over,
})

const fakeCatalog = (entries) => ({ get: async () => entries, invalidate() {} })

test("插件导出 magpie 需要的 config / auth / provider 三段", async () => {
  const plugin = await SCNetAuthPlugin({ catalog: fakeCatalog([]) })
  const config = {}
  await plugin.config(config)

  assert.ok(config.provider.scnet, "config 里应注册 scnet 供应商")
  assert.equal(config.provider.scnet.api, "https://api.scnet.cn/api/llm/v1")
  assert.ok(config.provider.scnet.models["SCNet-Max"], "兜底清单里应有 SCNet-Max")

  assert.equal(plugin.auth.provider, "scnet")
  assert.equal(typeof plugin.auth.loader, "function")
  assert.equal(typeof plugin.auth.usage, "function")
  assert.equal(typeof plugin.auth.refresh, "function")
  // 手机验证码 / 粘贴 / 浏览器登录，三条路径都在。
  assert.deepEqual(plugin.auth.methods.map((method) => method.type), ["api", "api", "oauth"])
})

test("模型 ID 解析：null、数组、脏值都不抛错（否则插件加载失败）", () => {
  assert.deepEqual(modelIds(null), [])
  assert.deepEqual(modelIds(undefined), [])
  assert.deepEqual(modelIds(""), [])
  assert.deepEqual(modelIds({}), [])
  assert.deepEqual(modelIds(["A-1", "B-2"]), ["A-1", "B-2"])
  assert.deepEqual(modelIds("含 空格"), [])
  assert.deepEqual(modelIds("A-1,B-2\nA-1"), ["A-1", "B-2"])
})

test("provider.models 用目录里的上下文与能力位", async () => {
  const plugin = await SCNetAuthPlugin({ catalog: fakeCatalog([entry("SCNet-Max")]) })
  const models = await plugin.provider.models({ models: {} }, {
    auth: { type: "api", key: "sk-a", metadata: {} },
  })
  assert.deepEqual(Object.keys(models), ["SCNet-Max"])
  assert.deepEqual(models["SCNet-Max"].limit, { context: 128_000, output: 8192 })
  assert.equal(models["SCNet-Max"].capabilities.input.image, true)
  assert.equal(models["SCNet-Max"].capabilities.toolcall, true)
  assert.equal(models["SCNet-Max"].capabilities.reasoning, true)
  assert.equal(models["SCNet-Max"].capabilities.attachment, true)
})

test("有套餐模型时只列套餐内的，并且补上能力位", async () => {
  const plugin = await SCNetAuthPlugin({
    catalog: fakeCatalog([entry("GLM-5.3"), entry("SCNet-Max"), entry("Kimi-K3")]),
  })
  const models = await plugin.provider.models({ models: {} }, {
    auth: { type: "api", key: "sk-a", metadata: { models: "SCNet-Max,GLM-5.3" } },
  })
  assert.deepEqual(Object.keys(models), ["SCNet-Max", "GLM-5.3"])
  assert.equal(models["SCNet-Max"].capabilities.reasoning, true)
})

test("目录读不到时退回兜底表，不抛错", async () => {
  const broken = { get: async () => { throw new Error("boom") }, invalidate() {} }
  const plugin = await SCNetAuthPlugin({ catalog: broken })
  const fallback = { keep: { id: "keep", name: "keep" } }
  const models = await plugin.provider.models({ models: fallback }, {
    auth: { type: "api", key: "sk-a", metadata: {} },
  })
  assert.deepEqual(Object.keys(models), ["keep"])
})

test("未登录时直接给兜底表", async () => {
  const plugin = await SCNetAuthPlugin({ catalog: fakeCatalog([entry("X")]) })
  const fallback = { keep: { id: "keep" } }
  assert.deepEqual(await plugin.provider.models({ models: fallback }, {}), fallback)
})

test("refresh：用长效票换新 Key；没有票就不续期", async () => {
  const seen = []
  const plugin = await SCNetAuthPlugin({
    catalog: fakeCatalog([]),
    renewCredential: async (secret) => {
      seen.push(secret)
      return { apiKey: "sk-renewed", desktopToken: "long-2", userId: "42", userName: "张三" }
    },
  })
  const renewed = await plugin.auth.refresh({
    type: "api", key: "sk-old",
    metadata: { desktopToken: "long-1", email: "超算互联网 · 张三", scnetUserId: "42" },
  })
  assert.equal(renewed.key, "sk-renewed")
  assert.equal(renewed.metadata.desktopToken, "long-2")
  assert.equal(renewed.metadata.renewedAt !== undefined, true)
  assert.equal(typeof renewed.expires, "number")
  assert.deepEqual(seen.map((secret) => secret.apiKey), ["sk-old"])

  assert.equal(await plugin.auth.refresh({ type: "api", key: "sk-old", metadata: {} }), undefined)
})

test("loader 只放行 chat/completions，并换成本账号的 Bearer", async () => {
  const plugin = await SCNetAuthPlugin({ catalog: fakeCatalog([]) })
  const loader = await plugin.auth.loader(async () => ({ type: "api", key: "sk-abc" }))
  assert.equal(loader.baseURL, "https://api.scnet.cn/api/llm/v1")

  await assert.rejects(
    loader.fetch("https://api.scnet.cn/api/llm/v1/models", { method: "GET" }),
    /拒绝转发/,
  )
  await assert.rejects(
    loader.fetch("https://evil.example.com/api/llm/v1/chat/completions", { method: "POST" }),
    /拒绝转发/,
  )
})

test("loader 会丢掉客户端自带的鉴权头", async () => {
  const plugin = await SCNetAuthPlugin({ catalog: fakeCatalog([]) })
  const loader = await plugin.auth.loader(async () => ({ type: "api", key: "sk-account" }))

  const original = globalThis.fetch
  let seen
  globalThis.fetch = async (request) => {
    seen = request
    return new Response("{}", { status: 200 })
  }
  try {
    await loader.fetch("https://api.scnet.cn/api/llm/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer client-key", cookie: "a=b", "content-type": "application/json" },
      body: "{}",
    })
    assert.equal(seen.headers.get("authorization"), "Bearer sk-account")
    assert.equal(seen.headers.get("cookie"), null)
  } finally {
    globalThis.fetch = original
  }
})

test("上游 401 时带内续期一次并重放（换新 Key）", async () => {
  const plugin = await SCNetAuthPlugin({
    catalog: fakeCatalog([]),
    renewCredential: async () => ({ apiKey: "sk-new" }),
  })
  const loader = await plugin.auth.loader(async () => ({ type: "api", key: "sk-old", metadata: { desktopToken: "long" } }))

  const original = globalThis.fetch
  const seen = []
  globalThis.fetch = async (request) => {
    seen.push(request.headers.get("authorization"))
    return new Response("{}", { status: seen.length === 1 ? 401 : 200 })
  }
  try {
    const response = await loader.fetch("https://api.scnet.cn/api/llm/v1/chat/completions", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    })
    assert.equal(response.status, 200)
    assert.deepEqual(seen, ["Bearer sk-old", "Bearer sk-new"])
    // 冷却期内第二次 401 不再续期，直接把上游响应交回去。
    const again = await loader.fetch("https://api.scnet.cn/api/llm/v1/chat/completions", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    })
    assert.equal(again.status, 200)
    assert.equal(seen.length, 3)
  } finally {
    globalThis.fetch = original
  }
})

test("图标：package.json 的 magpie.icon 同时给供应商卡片与账号卡片", async () => {
  const { ICON } = await import("../index.mjs")
  assert.match(ICON, /^data:image\/png;base64,/, "应是 PNG data URI")
  const bytes = Buffer.from(ICON.split(",")[1], "base64")
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "PNG magic")
  assert.ok(bytes.length > 1000 && bytes.length < 64 * 1024, "图标大小应在 1KB~64KB")

  const plugin = await SCNetAuthPlugin({ catalog: fakeCatalog([]) })
  assert.equal(plugin.auth.icon, ICON, "账号卡片读 auth.icon")
  const config = {}
  await plugin.config(config)
  assert.equal(config.provider.scnet.icon, ICON, "供应商卡片读 config.provider[].icon")
})

test("账号管理只在 magpie 宿主里出现", async () => {
  const plain = await SCNetAuthPlugin({ catalog: fakeCatalog([]) })
  assert.equal(plain.auth.methods.length, 3)

  const magpie = await SCNetAuthPlugin({
    catalog: fakeCatalog([]),
    project: { id: "magpie" },
    directory: process.cwd(),
    client: { auth: { remove: async () => {} } },
  })
  assert.equal(magpie.auth.methods.length, 4)
  assert.match(magpie.auth.methods[3].label, /管理已保存账号/)
})

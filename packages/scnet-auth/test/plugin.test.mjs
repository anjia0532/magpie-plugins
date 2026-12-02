import test from "node:test"
import assert from "node:assert/strict"
import { SCNetAuthPlugin, modelIds } from "../index.mjs"

test("插件导出 magpie 需要的 config / auth / provider 三段", async () => {
  const plugin = await SCNetAuthPlugin({})
  const config = {}
  await plugin.config(config)

  assert.ok(config.provider.scnet, "config 里应注册 scnet 供应商")
  assert.equal(config.provider.scnet.api, "https://api.scnet.cn/api/llm/v1")
  assert.ok(config.provider.scnet.models["DeepSeek-V4.1-Flash-1017-Event"])

  assert.equal(plugin.auth.provider, "scnet")
  assert.equal(typeof plugin.auth.loader, "function")
  assert.equal(typeof plugin.auth.usage, "function")
  // 浏览器 / 手机验证码 / 粘贴，三种登录方式都在。
  assert.deepEqual(plugin.auth.methods.map((method) => method.type), ["oauth", "api", "api"])
})

test("账号管理只在 magpie 宿主里出现", async () => {
  const plain = await SCNetAuthPlugin({})
  assert.equal(plain.auth.methods.length, 3)

  const magpie = await SCNetAuthPlugin({
    project: { id: "magpie" },
    directory: process.cwd(),
    client: { auth: { remove: async () => {} } },
  })
  assert.equal(magpie.auth.methods.length, 4)
  assert.match(magpie.auth.methods[3].label, /管理已保存账号/)
})

test("loader 只放行 chat/completions，并换成本账号的 Bearer", async () => {
  const plugin = await SCNetAuthPlugin({})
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
  const plugin = await SCNetAuthPlugin({})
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

test("有套餐模型时只列套餐内的模型", async () => {
  const plugin = await SCNetAuthPlugin({})
  const models = await plugin.provider.models({ models: {} }, {
    auth: { type: "api", key: "sk-a", metadata: { models: "DeepSeek-V4.1-Flash-1017-Event,SCNet-Max" } },
  })
  assert.deepEqual(Object.keys(models), ["DeepSeek-V4.1-Flash-1017-Event", "SCNet-Max"])
  assert.equal(models["SCNet-Max"].providerID, "scnet")
})

test("模型 ID 解析：逗号 / 换行都行，非法整体报错", () => {
  assert.deepEqual(modelIds(""), [])
  assert.deepEqual(modelIds("A-1,B-2\nA-1"), ["A-1", "B-2"])
  assert.throws(() => modelIds("含 空格"), /只能用字母、数字/)
})

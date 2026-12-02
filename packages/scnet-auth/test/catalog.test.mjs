import test from "node:test"
import assert from "node:assert/strict"
import { createCatalog, mergeCatalog, parseConsoleModels, toModel } from "../lib/catalog.mjs"

const consoleRow = (over = {}) => ({
  modelType: "LLM",
  modelName: "GLM-5.3",
  displayName: "GLM-5.3 通用",
  maxToken: 1024,
  maxOutputToken: 131072,
  modalities: { input: ["TEXT", "IMAGE"] },
  tags: [{ code: "deep_reasoning" }],
  protocols: [{ code: "OPENAI_CHAT" }],
  ...over,
})

test("平台目录：maxToken 是 K token，能力位来自 modalities / tags / protocols", () => {
  const [entry] = parseConsoleModels([consoleRow()])
  assert.equal(entry.id, "GLM-5.3")
  assert.equal(entry.name, "GLM-5.3 通用")
  assert.equal(entry.context, 1024 * 1024, "1024K → 1,048,576 token")
  assert.equal(entry.output, 131072)
  assert.equal(entry.images, true)
  assert.equal(entry.video, false)
  assert.equal(entry.reasoning, true)
  assert.equal(entry.toolcall, true)
})

test("平台目录：只收 LLM、跳过 disabled、没有 id 的丢掉", () => {
  assert.equal(parseConsoleModels([consoleRow({ modelType: "EMBEDDING" })]).length, 0)
  assert.equal(parseConsoleModels([consoleRow({ disabled: true })]).length, 0)
  assert.equal(parseConsoleModels([consoleRow({ modelName: "" })]).length, 0)
  assert.equal(parseConsoleModels([null, "x", 42]).length, 0)
})

test("平台目录：没给 modalities / tags / protocols 时能力位留空（不谎报）", () => {
  const [entry] = parseConsoleModels([consoleRow({ modalities: undefined, tags: [], protocols: [] })])
  assert.equal(entry.images, undefined)
  assert.equal(entry.reasoning, undefined)
  assert.equal(entry.toolcall, undefined)
})

test("合并：平台目录优先，模型面 id 补位，静态声明只补缺", () => {
  const merged = mergeCatalog(
    [{ id: "SCNet-Max" }, { id: "GLM-5.3", context: 200_000 }],
    ["GLM-5.3", "Kimi-K3", "SCNet-Max"],
  )
  assert.deepEqual(merged.map((entry) => entry.id), ["SCNet-Max", "GLM-5.3", "Kimi-K3"])
  // 平台给过的上下文保留，静态声明只补空位。
  assert.equal(merged[0].context, 1_000_000)
  assert.equal(merged[0].output, 256_000)
  assert.equal(merged[1].context, 200_000)
  // 只有 id 的模型不知道能力位。
  assert.equal(merged[2].context, undefined)
})

test("合并：SCNet-Max 置顶（限时免费、欠费仍可用）", () => {
  const merged = mergeCatalog([{ id: "A" }, { id: "B" }], ["SCNet-Max"])
  assert.equal(merged[0].id, "SCNet-Max")
  assert.deepEqual(merged.map((entry) => entry.id), ["SCNet-Max", "A", "B"])
})

test("合并：大小写不同也能对上同一个模型", () => {
  const merged = mergeCatalog([{ id: "scnet-max", context: 512 }], ["SCNet-Max"])
  assert.equal(merged.length, 1)
  assert.equal(merged[0].context, 512)
})

test("转成 magpie 模型对象：能力位保守默认", () => {
  const model = toModel({ id: "GLM-5.3", name: "GLM-5.3", context: 1000, output: 100, images: true, video: true, reasoning: true, toolcall: false }, {
    providerID: "scnet", npm: "@ai-sdk/openai-compatible",
  })
  assert.equal(model.id, "GLM-5.3")
  assert.equal(model.providerID, "scnet")
  assert.deepEqual(model.limit, { context: 1000, output: 100 })
  assert.equal(model.capabilities.reasoning, true)
  assert.equal(model.capabilities.toolcall, false)
  assert.equal(model.capabilities.input.image, true)
  assert.equal(model.capabilities.input.video, true)
  assert.equal(model.capabilities.output.image, false)

  // 什么都不知道时：工具调用默认 true，其它能力 false。
  const unknown = toModel({ id: "X" }, { providerID: "scnet", npm: "n" })
  assert.deepEqual(unknown.limit, { context: 0, output: 0 })
  assert.equal(unknown.capabilities.toolcall, true)
  assert.equal(unknown.capabilities.reasoning, false)
  assert.equal(unknown.capabilities.input.image, false)
})

test("免费标记：SCNet-Max 带 free + 零 cost，其它模型不免费", () => {
  const [max, other] = mergeCatalog([], ["SCNet-Max", "GLM-5.3"]).map((entry) =>
    toModel(entry, { providerID: "scnet", npm: "n" }))
  assert.equal(max.id, "SCNet-Max")
  assert.equal(max.free, true, "SCNet-Max 应标为免费")
  assert.equal(max.rate, 0)
  assert.equal(max.rateWas, 0)
  assert.deepEqual(max.cost, { input: 0, output: 0, cache: { read: 0, write: 0 } })
  assert.equal(other.free, false)
})

test("免费标记：平台目录也列了 SCNet-Max 时，静态声明补上 free", () => {
  const [entry] = mergeCatalog([{ id: "SCNet-Max", context: 4096 }], [])
  assert.equal(entry.context, 4096, "平台给过的值保留")
  assert.equal(entry.free, true, "free 这类空位由静态声明补")
})

test("目录缓存：TTL 内不重复拉取，失败保留上一次成功结果", async () => {
  let idCalls = 0
  let consoleCalls = 0
  let fail = false
  let clock = 0
  const catalog = createCatalog({
    fetchIds: async () => {
      idCalls += 1
      if (fail) throw new Error("network")
      return ["GLM-5.3"]
    },
    fetchConsole: async () => {
      consoleCalls += 1
      return [consoleRow()]
    },
    ttl: 1000,
    now: () => clock,
  })

  const first = await catalog.get({ apiKey: "sk-a", longToken: "long" })
  assert.deepEqual(first.map((entry) => entry.id), ["SCNet-Max", "GLM-5.3"])
  assert.equal(first[0].context, 1_000_000)
  assert.equal(first[1].context, 1024 * 1024)

  await catalog.get({ apiKey: "sk-a", longToken: "long" })
  assert.equal(idCalls, 1, "TTL 内应该走缓存")
  assert.equal(consoleCalls, 1)

  clock = 2000
  fail = true
  const kept = await catalog.get({ apiKey: "sk-a", longToken: "long" })
  assert.deepEqual(kept.map((entry) => entry.id), ["SCNet-Max", "GLM-5.3"], "失败时保留旧目录")
  assert.equal(idCalls, 2)
})

test("目录缓存：什么都拿不到时只回静态声明", async () => {
  const catalog = createCatalog({
    fetchIds: async () => [],
    fetchConsole: async () => [],
  })
  const entries = await catalog.get({ apiKey: "", longToken: "" })
  assert.deepEqual(entries.map((entry) => entry.id), ["SCNet-Max"])
})

import test from "node:test"
import assert from "node:assert/strict"
import { extractKey, keyTail, maskPhone, normalizeKey, shapeOk, stripBearer } from "../lib/keys.mjs"

test("Bearer 前缀可以叠多层，也会被剥掉", () => {
  assert.equal(stripBearer("Bearer sk-abc"), "sk-abc")
  assert.equal(stripBearer("bearer   Bearer sk-abc  "), "sk-abc")
  assert.equal(stripBearer("  sk-abc  "), "sk-abc")
})

test("粘贴内容里的 Key 能被抽出来，尾巴上的说明被丢掉", () => {
  assert.equal(normalizeKey("Bearer sk-tp-1234567890abcdef"), "sk-tp-1234567890abcdef")
  assert.equal(normalizeKey('"sk-tp-abc123"'), "sk-tp-abc123")
  assert.equal(normalizeKey("sk-abc123  （这是我的 Key）"), "sk-abc123")
  assert.equal(normalizeKey("API Key: sk-abc123"), "sk-abc123")
  assert.equal(normalizeKey("sk-abc/def+ghi=="), "sk-abc/def+ghi==")
})

test("不是 Key 的内容不会假装成 Key", () => {
  assert.equal(extractKey("没有 Key 的一段话"), "")
  assert.equal(normalizeKey("随便一段话"), "随便一段话")
  assert.equal(shapeOk("随便一段话"), false)
  assert.equal(shapeOk("sk-"), false)
  assert.equal(shapeOk("sk-abc 123"), false)
  assert.equal(shapeOk("sk-abc123"), true)
})

test("Key 尾号只回显四位", () => {
  assert.equal(keyTail("sk-1234567890"), "…7890")
  assert.equal(keyTail("sk-1"), "")
})

test("手机号展示时中段打码", () => {
  assert.equal(maskPhone("13800138000"), "138****8000")
  assert.equal(maskPhone("123"), "123")
})

import test from "node:test"
import assert from "node:assert/strict"
import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto"
import { createBrowserSession, decodeCookie } from "../lib/browser.mjs"

/** 按 Chromium macOS 的做法造一条 v10 Cookie。 */
function encryptedCookie(host, value, key, { hostPrefix = true } = {}) {
  const head = hostPrefix ? createHash("sha256").update(host).digest() : Buffer.alloc(0)
  const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 32))
  const body = Buffer.concat([cipher.update(Buffer.concat([head, Buffer.from(value)])), cipher.final()])
  return Buffer.concat([Buffer.from("v10"), body])
}

const key = pbkdf2Sync("mock-safe-storage", "saltysalt", 1003, 16, "sha1")

test("schema 24 起要先校验 host 前缀，再解出 Cookie 值", () => {
  const row = { host_key: "www.scnet.cn", encrypted_value: encryptedCookie("www.scnet.cn", "Token=abc", key), value: "" }
  assert.equal(decodeCookie(row, 24, key), "Token=abc")
})

test("host 前缀对不上就判定解密失败（防止跨站点误读）", () => {
  const row = { host_key: "www.scnet.cn", encrypted_value: encryptedCookie(".other.cn", "Token=abc", key), value: "" }
  assert.throws(() => decodeCookie(row, 24, key), /无法解密/)
})

test("更老的 schema 没有 host 前缀", () => {
  const row = { host_key: "www.scnet.cn", encrypted_value: encryptedCookie("www.scnet.cn", "jsessionid=x", key, { hostPrefix: false }), value: "" }
  assert.equal(decodeCookie(row, 20, key), "jsessionid=x")
})

test("非 v10 的加密方式不猜，直接给出手动方式", () => {
  const row = { host_key: "www.scnet.cn", encrypted_value: Buffer.from("v20xxxx"), value: "" }
  assert.throws(() => decodeCookie(row, 24, key), /暂不支持/)
})

test("明文 Cookie 原样返回", () => {
  assert.equal(decodeCookie({ host_key: "www.scnet.cn", encrypted_value: Buffer.alloc(0), value: "a=b" }, 24, key), "a=b")
})

test("非 macOS 平台直接拒绝自动读取，并指明手动方式", async () => {
  await assert.rejects(createBrowserSession({ platform: "win32" }), /只支持 macOS/)
})

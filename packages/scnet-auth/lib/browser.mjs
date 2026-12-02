/**
 * 浏览器会话（仅 macOS）：读默认浏览器"当前资料"里 scnet.cn 的 Cookie。
 *
 * 只读，且把范围卡死：只查 scnet.cn 这几个 host、只查 `/`、`/acx`、`/acx/` 路径、
 * 只要非分区 Cookie；不复制 Cookie 数据库、不遍历其他资料、不读其他站点。
 * 解密按 Chromium 在 macOS 上的做法（v10 + AES-128-CBC + PBKDF2，schema 24 起带 host 前缀校验），
 * 钥匙串密钥只在本次登录的内存里，结束即清零。
 */

import { readFile, realpath, access } from "node:fs/promises"
import { homedir } from "node:os"
import { join, sep } from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { createDecipheriv, createHash, pbkdf2Sync, timingSafeEqual } from "node:crypto"
import { ScnetError, snippet } from "./endpoints.mjs"

const run = promisify(execFile)

/** 支持自动读取的浏览器：bundle id → 显示名、Application Support 子目录、钥匙串账户名。 */
export const BROWSERS = {
  "com.google.Chrome": ["Google Chrome", "Google/Chrome", "Chrome"],
  "com.google.Chrome.beta": ["Google Chrome Beta", "Google/Chrome Beta", "Chrome"],
  "com.google.Chrome.dev": ["Google Chrome Dev", "Google/Chrome Dev", "Chrome"],
  "com.google.Chrome.canary": ["Google Chrome Canary", "Google/Chrome Canary", "Chrome"],
  "com.microsoft.edgemac": ["Microsoft Edge", "Microsoft Edge", "Microsoft Edge"],
  "com.brave.Browser": ["Brave", "BraveSoftware/Brave-Browser", "Brave"],
}

/** 只读这几个 host，且都是 scnet.cn 的写法，防止读到别的站点。 */
export const HOSTS = ["scnet.cn", ".scnet.cn", "www.scnet.cn", ".www.scnet.cn"]

const MAX_ROWS = 64

/** 默认浏览器（nssworkspace 问系统要，不读浏览器配置）。 */
export async function defaultBrowserBundleId(signal) {
  try {
    const { stdout } = await run("/usr/bin/osascript", ["-l", "JavaScript", "-e",
      'ObjC.import("AppKit"); ObjC.unwrap($.NSBundle.bundleWithURL($.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString("https://www.scnet.cn/"))).bundleIdentifier)',
    ], { encoding: "utf8", timeout: 10_000, maxBuffer: 4096, signal })
    return stdout.trim()
  } catch {
    throw new ScnetError("无法识别默认浏览器，请确认已设置默认浏览器后重试")
  }
}

/** 打开 Cookies 数据库，只取 scnet.cn 的行。 */
export async function readSCNetRows(path) {
  let db
  try {
    if (globalThis.Bun) {
      const { Database } = await import("bun:sqlite")
      db = new Database(path, { readonly: true, safeIntegers: true })
    } else {
      const { DatabaseSync } = await import("node:sqlite")
      db = new DatabaseSync(path, { readOnly: true })
    }
    const version = Number(db.prepare("SELECT value FROM meta WHERE key = 'version'").get()?.value)
    if (!Number.isInteger(version) || version < 1) throw new Error("Unsupported schema")
    const query = db.prepare(`SELECT host_key, name, value, encrypted_value, path, expires_utc, has_expires
      FROM cookies WHERE host_key IN (?, ?, ?, ?) AND top_frame_site_key = ''
      AND (path = '/' OR path = '/acx' OR path = '/acx/') LIMIT ${MAX_ROWS + 1}`)
    query.setReadBigInts?.(true)
    const rows = query.all(...HOSTS)
    if (rows.length > MAX_ROWS) throw new Error("Too many cookies")
    return { version, rows }
  } finally {
    db?.close()
  }
}

/** Chromium macOS 的 `v10` 解密；不认的形状直接判失败，不做降级猜测。 */
export function decodeCookie(row, version, key) {
  const encrypted = Buffer.from(row.encrypted_value ?? [])
  if (encrypted.length === 0) return row.value || ""
  if (encrypted.subarray(0, 3).toString() !== "v10") {
    throw new ScnetError("浏览器会话使用暂不支持的加密方式；请改用粘贴 accessToken 或 API Key")
  }
  let plain
  try {
    const decipher = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 32))
    plain = Buffer.concat([decipher.update(encrypted.subarray(3)), decipher.final()])
    // schema 24 起，明文前 32 字节是 host_key 的 SHA-256，用来确认这条 Cookie 属于该站点。
    if (version >= 24) {
      const expected = createHash("sha256").update(row.host_key).digest()
      if (plain.length < 32 || !timingSafeEqual(plain.subarray(0, 32), expected)) throw new Error("Host mismatch")
      return new TextDecoder("utf-8", { fatal: true }).decode(plain.subarray(32))
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(plain)
  } catch {
    throw new ScnetError("无法解密此浏览器的 SCNet 会话，请检查钥匙串授权后重试")
  } finally {
    plain?.fill(0)
    encrypted.fill(0)
  }
}

/** 从钥匙串取浏览器 "Safe Storage" 口令，派生 AES 密钥。 */
export async function safeStorageKey(keyring, { execute = run, signal } = {}) {
  let password
  try {
    const { stdout } = await execute("/usr/bin/security",
      ["find-generic-password", "-w", "-a", keyring, "-s", `${keyring} Safe Storage`],
      { encoding: "buffer", timeout: 60_000, maxBuffer: 4096, signal })
    password = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout)
    let end = password.length
    while (end && (password[end - 1] === 10 || password[end - 1] === 13)) end -= 1
    if (!end) throw new Error("No key")
    return pbkdf2Sync(password.subarray(0, end), "saltysalt", 1003, 16, "sha1")
  } catch {
    throw new ScnetError("未获准读取浏览器钥匙串，已停止连接；可在 macOS 提示中允许后重试")
  } finally {
    password?.fill(0)
  }
}

/** 组装一次可反复读取的浏览器会话句柄。 */
export async function createBrowserSession({
  signal, platform = process.platform, home = homedir(), bundleId, execute = run,
} = {}) {
  if (platform !== "darwin") {
    throw new ScnetError("自动读取官网会话只支持 macOS 的 Chrome、Edge 和 Brave；请改用粘贴 accessToken 或 API Key")
  }
  const browser = BROWSERS[bundleId ?? await defaultBrowserBundleId(signal)]
  if (!browser) {
    throw new ScnetError("当前默认浏览器暂不支持自动读取会话；目前支持 macOS 的 Chrome、Edge 和 Brave")
  }
  const [name, relative, keyring] = browser
  let profile
  let base
  try {
    base = await realpath(join(home, "Library", "Application Support", relative))
    const state = JSON.parse(await readFile(join(base, "Local State"), "utf8"))
    profile = state.profile?.last_used || "Default"
    if (!/^(Default|Profile [0-9]+)$/.test(profile)) throw new Error("Unsupported profile")
    const resolved = await realpath(join(base, profile))
    if (!resolved.startsWith(base + sep)) throw new Error("Profile outside browser root")
    base = resolved
  } catch {
    throw new ScnetError("无法读取默认浏览器的当前资料，请先打开浏览器后重试")
  }

  let key
  let closed = false
  return {
    name,
    profile,
    async readCookie() {
      if (closed || signal?.aborted) throw new ScnetError("本次登录已结束，请重新登录", "expired")
      let path
      for (const candidate of ["Network/Cookies", "Cookies"]) {
        const file = join(base, candidate)
        try {
          await access(file)
        } catch {
          continue
        }
        path = await realpath(file)
        if (!path.startsWith(base + sep)) throw new ScnetError("浏览器会话文件不在当前资料内，已停止读取")
        break
      }
      if (!path) return ""

      let snapshot
      try {
        snapshot = await readSCNetRows(path)
      } catch {
        throw new ScnetError("暂时无法只读访问浏览器的 SCNet 会话，请稍后重试")
      }
      const now = Date.now()
      const rows = snapshot.rows.filter((row) => HOSTS.includes(row.host_key)
        && (!row.has_expires || Number(row.expires_utc) / 1000 - 11_644_473_600_000 > now))
      if (rows.some((row) => row.encrypted_value?.length) && !key) {
        key = await safeStorageKey(keyring, { execute, signal })
      }
      if (closed || signal?.aborted) throw new ScnetError("本次登录已结束，请重新登录", "expired")
      return rows
        .slice()
        .sort((a, b) => String(b.path).length - String(a.path).length)
        .map((row) => {
          const value = decodeCookie(row, snapshot.version, key)
          if (!/^[!#$%&'*+.^_`|~\w-]+$/.test(row.name) || /[\x00-\x20\x7f;,]/.test(value)) return ""
          return value ? `${row.name}=${value}` : ""
        })
        .filter(Boolean)
        .join("; ")
    },
    clear() {
      closed = true
      key?.fill(0)
      key = undefined
    },
  }
}

/**
 * 浏览器登录：打开官方 SSO 页，然后每 2.5 秒读一次浏览器会话，
 * 直到控制台接受它（拿到账号、套餐、Key 与模型）为止。
 */
export async function startBrowserLogin({
  timeoutMs = 300_000, pollMs = 2_500, browserSession, accountInfo, delay = (ms, signal) => new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener("abort", () => {
      clearTimeout(timer)
      reject(new ScnetError("本次登录已结束，请重新登录", "expired"))
    }, { once: true })
  }),
} = {}) {
  const abort = new AbortController()
  const browser = browserSession ?? await createBrowserSession({ signal: abort.signal })
  let ended = false
  let resolve
  const result = new Promise((done) => { resolve = done })
  const finish = (value) => {
    if (ended) return
    ended = true
    clearTimeout(timer)
    abort.abort()
    browser.clear()
    resolve(value)
  }
  const timer = setTimeout(() => finish({
    type: "failed",
    error: "登录已超时，请重新登录超算互联网",
  }), timeoutMs)

  async function watch() {
    try {
      while (!ended) {
        const cookie = await browser.readCookie()
        if (ended) return
        if (cookie) {
          try {
            const info = await accountInfo(cookie, abort.signal)
            finish({
              type: "success",
              key: info.key,
              metadata: {
                email: `超算互联网 · ${info.user} · ${info.plan.name}`,
                scnetUserId: info.userId,
                scnetUser: info.user,
                models: info.plan.models,
                quota: "console",
                consoleCookie: cookie,
                quotaPlan: info.plan.id,
              },
            })
            return
          } catch (error) {
            // 会话还没被控制台接受就继续等；其他错误（如套餐缺失）直接失败。
            if (error?.kind !== "expired") throw error
          }
        }
        await delay(pollMs, abort.signal)
      }
    } catch (error) {
      if (!ended) {
        finish({ type: "failed", error: error instanceof ScnetError ? error.message : `读取官网登录结果失败：${snippet(error?.message, 120)}` })
      }
    }
  }

  return {
    url: "https://www.scnet.cn/ac/api/auth/loginSsoRedirect.action?originalUrl="
      + encodeURIComponent("https://www.scnet.cn/ui/console/index.html#/llm/token-plan"),
    opened: false,
    method: "auto",
    instructions: `请在 ${browser.name} 的官网页面登录。插件只读获取此浏览器当前资料（${browser.profile || "当前资料"}）中 scnet.cn 的会话；macOS 如弹出钥匙串提示，请允许本次读取。登录后自动读取账号、套餐密钥与额度并完成连接，无需复制 Cookie。五分钟内有效。`,
    callback() {
      void watch()
      return result
    },
  }
}

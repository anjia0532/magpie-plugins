/**
 * 账号管理：只移除本机保存的某一条账号记录。
 *
 * 这个流程挂在 magpie 的 prompt 钩子上，不经过凭据授权，也不碰其他账号：
 * 只删 `plugin-auth.json` 里属于本插件的记录，不撤销官网 Key，也不改 SCNet 上的任何配置。
 */

import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { createHash, randomUUID } from "node:crypto"

const fingerprint = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex")

const keyTail = (key) => typeof key === "string" && key.length >= 12 ? `…${key.slice(-4)}` : ""

export function accountManagement({ directory, client, providerId }) {
  const choices = new Map()

  async function records() {
    let all
    try {
      all = JSON.parse(await readFile(join(directory, "plugin-auth.json"), "utf8"))
    } catch (error) {
      if (error?.code === "ENOENT") return {}
      throw new Error("无法读取已保存账号，未做任何修改；请关闭管理后重试")
    }
    if (!all || typeof all !== "object" || Array.isArray(all)) throw new Error("已保存账号的格式无法识别，未做任何修改")
    return Object.fromEntries(Object.entries(all).filter(([key]) => key === providerId || key.startsWith(`${providerId}#`)))
  }

  const done = (label) => ({
    type: "select",
    key: "done",
    message: `已移除「${label}」。其他账号与官网 Key 不变。点「取消 / Cancel」关闭管理，重新打开供应商查看。`,
    options: [],
  })

  return {
    type: "api",
    keyless: true,
    label: "管理已保存账号（移除旧的 Key）",
    async ask(inputs = {}) {
      for (const [token, choice] of choices) if (choice.until < Date.now()) choices.delete(token)

      if (!inputs.account) {
        const stored = await records()
        const options = Object.entries(stored)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, auth], index) => {
            const label = String(auth?.metadata?.email || auth?.metadata?.scnetUser || auth?.accountId || `旧 API Key${keyTail(auth?.key)}`).slice(0, 160)
            const token = randomUUID()
            choices.set(token, { key, label, fingerprint: fingerprint(auth), until: Date.now() + 300_000 })
            return { label: `${label} · 记录 ${index + 1}`, value: token, hint: "只移除这条本机记录，不撤销官网 Key" }
          })
        return {
          type: "select",
          key: "account",
          message: options.length ? "选择要移除的超算互联网账号 / 旧 Key" : "没有已保存的超算互联网账号，点「取消 / Cancel」关闭管理",
          options,
        }
      }

      const selected = choices.get(inputs.account)
      if (!selected) throw new Error("账号列表已过期，请重新打开账号管理")
      if (!inputs.confirm) {
        selected.confirm ??= randomUUID()
        return {
          type: "select",
          key: "confirm",
          message: `移除「${selected.label}」？只清除本机保存的 Key 与 Cookie，不撤销官网 Key。`,
          options: [{ label: "确认移除这个账号", value: selected.confirm }],
        }
      }
      if (!selected.confirm || inputs.confirm !== selected.confirm) throw new Error("请先选择账号并确认移除")

      selected.result ??= (async () => {
        const current = await records()
        if (!Object.hasOwn(current, selected.key) || fingerprint(current[selected.key]) !== selected.fingerprint) {
          throw new Error("账号已变化，请重新打开管理并确认，未移除任何账号")
        }
        try {
          await client.auth.remove({ path: { id: selected.key } })
        } catch {
          throw new Error("移除未完成，请关闭管理后重新读取账号")
        }
        if (Object.hasOwn(await records(), selected.key)) throw new Error("账号仍在保存列表中，请关闭管理后重试")
        return done(selected.label)
      })()
      return selected.result
    },
    async authorize() {
      return { type: "failed", error: "账号管理不用于登录，请选择账号并确认移除" }
    },
  }
}

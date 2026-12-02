#!/usr/bin/env node
/**
 * magpie-plugins 自检：清单字段、插件包结构、入口文件是否真实存在。
 *
 * 用法：pnpm check   或   node scripts/check.mjs
 * 零第三方依赖，Node.js >= 20。
 */
import { readFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** registry.json 里允许出现的 kind 取值 */
const KINDS = ['middleware', 'hooks', 'gateway', 'tools', 'page', 'agent', 'search']

/** 必须修的问题 */
const problems = []
/** 建议修的问题 */
const warnings = []

const fail = (where, message) => problems.push(`${where}：${message}`)
const warn = (where, message) => warnings.push(`${where}：${message}`)

/** 非空字符串 */
const isText = (value) => typeof value === 'string' && value.trim().length > 0

// ---------------------------------------------------------------------------
// 1. 插件市场清单
// ---------------------------------------------------------------------------

async function checkRegistry() {
  const file = path.join(ROOT, 'registry.json')
  if (!existsSync(file)) {
    fail('registry.json', '文件不存在')
    return 0
  }

  let data
  try {
    data = JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    fail('registry.json', `JSON 解析失败：${error.message}`)
    return 0
  }

  if (data.version !== 1) {
    fail('registry.json', `version 应为 1，实际是 ${JSON.stringify(data.version)}`)
  }
  if (!Array.isArray(data.plugins)) {
    fail('registry.json', 'plugins 应为数组')
    return 0
  }

  const seen = new Map()
  data.plugins.forEach((entry, index) => {
    const where = `registry.json[${index}]`

    if (!isText(entry?.package)) {
      fail(where, '缺少 package')
      return
    }
    if (!isText(entry.name)) fail(where, '缺少 name')

    // 中文是主文案，英文是清单结构要求，两者都要有
    if (!isText(entry.summary?.en)) fail(where, '缺少 summary.en')
    if (!isText(entry.summary?.zh)) fail(where, '缺少 summary.zh')

    const hasProviders = Array.isArray(entry.providers) && entry.providers.length > 0
    if (entry.kind === undefined) {
      // 不接入任何供应商的包必须声明 kind，否则 magpie 无法归类
      if (!hasProviders) fail(where, '既没有 providers 也没有 kind，magpie 无法归类')
    } else if (!KINDS.includes(entry.kind)) {
      fail(where, `kind 取值非法：${JSON.stringify(entry.kind)}，允许 ${KINDS.join(' / ')}`)
    }

    if (seen.has(entry.package)) {
      fail(where, `package 与第 ${seen.get(entry.package)} 条重复：${entry.package}`)
    } else {
      seen.set(entry.package, index)
    }
  })

  return data.plugins.length
}

// ---------------------------------------------------------------------------
// 2. 插件包
// ---------------------------------------------------------------------------

/** 这些类型的入口写在 magpie 字段里，且包不应有 main */
const MAGPIE_ENTRY_FIELDS = ['middleware', 'hooks', 'gateway', 'agent']

async function checkPackages() {
  const dir = path.join(ROOT, 'packages')
  if (!existsSync(dir)) {
    fail('packages/', '目录不存在')
    return 0
  }

  const names = (await readdir(dir, { withFileTypes: true }))
    .filter((item) => item.isDirectory() && !item.name.startsWith('.'))
    .map((item) => item.name)
    .sort()

  for (const name of names) await checkPackage(name)
  return names.length
}

async function checkPackage(name) {
  const dir = path.join(ROOT, 'packages', name)
  const where = `packages/${name}`
  const manifestPath = path.join(dir, 'package.json')

  if (!existsSync(manifestPath)) {
    fail(where, '缺少 package.json')
    return
  }

  let manifest
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch (error) {
    fail(`${where}/package.json`, `JSON 解析失败：${error.message}`)
    return
  }

  if (!isText(manifest.name)) fail(`${where}/package.json`, '缺少 name')
  if (!isText(manifest.version)) fail(`${where}/package.json`, '缺少 version')
  if (!isText(manifest.license)) warn(`${where}/package.json`, '缺少 license')

  const magpie = manifest.magpie
  if (magpie !== undefined && (magpie === null || typeof magpie !== 'object' || Array.isArray(magpie))) {
    fail(`${where}/package.json`, 'magpie 应为对象')
    return
  }

  const declared = []
  for (const field of MAGPIE_ENTRY_FIELDS) {
    const entry = magpie?.[field]
    if (entry === undefined) continue
    if (isText(entry)) declared.push({ label: `magpie.${field}`, file: entry })
    else if (field === 'page' || entry?.file) declared.push({ label: `magpie.${field}.file`, file: entry?.file })
    else fail(`${where}/package.json`, `magpie.${field} 应为入口路径字符串`)
  }

  // 页面入口形如 { title, file, icon }，单独判断一次
  if (magpie?.page !== undefined) {
    const page = magpie.page
    const file = isText(page) ? page : page?.file
    if (!isText(file)) fail(`${where}/package.json`, 'magpie.page 缺少 file')
    else declared.push({ label: 'magpie.page.file', file })
  }

  // 工具包走 main，且必须是 ESM
  if (isText(manifest.main)) {
    declared.push({ label: 'main', file: manifest.main })
    if (manifest.type !== 'module') {
      warn(`${where}/package.json`, '有 main 但没有 "type": "module"，magpie 按 ESM 加载会失败')
    }
    if (MAGPIE_ENTRY_FIELDS.some((field) => magpie?.[field] !== undefined)) {
      warn(`${where}/package.json`, '同时声明了 main 与 magpie 入口；只有需要 Bun 运行时的 Agent 包才该这样')
    }
  }

  if (declared.length === 0) {
    fail(`${where}/package.json`, '没有声明任何入口（magpie.middleware / hooks / gateway / page / agent，或 main）')
    return
  }

  const seen = new Set()
  for (const { label, file } of declared) {
    if (seen.has(label)) continue
    seen.add(label)
    const target = path.resolve(dir, file)
    if (!target.startsWith(dir + path.sep)) {
      fail(`${where}/package.json`, `${label} 指向包外：${file}`)
    } else if (!existsSync(target)) {
      fail(`${where}/package.json`, `${label} 指向的文件不存在：${file}`)
    }
  }
}

// ---------------------------------------------------------------------------
// 3. 技能
// ---------------------------------------------------------------------------

async function checkSkills() {
  const dir = path.join(ROOT, 'skills')
  if (!existsSync(dir)) {
    fail('skills/', '目录不存在')
    return 0
  }

  const names = (await readdir(dir, { withFileTypes: true }))
    .filter((item) => item.isDirectory() && !item.name.startsWith('.'))
    .map((item) => item.name)
    .sort()

  for (const name of names) {
    if (!existsSync(path.join(dir, name, 'SKILL.md'))) {
      fail(`skills/${name}`, '缺少 SKILL.md')
    }
  }
  return names.length
}

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

function report(counts) {
  console.log('magpie-plugins 自检')
  console.log(`  registry.json：${counts.registry} 条记录`)
  console.log(`  packages/：${counts.packages} 个插件包`)
  console.log(`  skills/：${counts.skills} 个技能`)

  if (warnings.length > 0) {
    console.log(`\n提示（${warnings.length}）：`)
    for (const item of warnings) console.log(`  - ${item}`)
  }

  if (problems.length > 0) {
    console.log(`\n错误（${problems.length}）：`)
    for (const item of problems) console.log(`  - ${item}`)
    process.exitCode = 1
    return
  }

  console.log('\n通过。')
}

const counts = {
  registry: await checkRegistry(),
  packages: await checkPackages(),
  skills: await checkSkills(),
}
report(counts)

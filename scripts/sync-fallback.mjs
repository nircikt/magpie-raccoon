#!/usr/bin/env node
// scripts/sync-fallback.mjs —— F17：静态兜底模型表对照 / 同步活体目录。
//
//   node scripts/sync-fallback.mjs --check   # 对照活体 /api/web/llm/v2/model_catalog，漂移则 exit 1
//   node scripts/sync-fallback.mjs --write   # 用活体目录重写 src/fallback-models.mjs
//   node scripts/sync-fallback.mjs           # 只打印差异摘要
//
// 令牌：RC_ACCESS_TOKEN 环境变量，或 magpie plugin-auth.json 的 raccoon 槽（只读）。
// 只打 GET /model_catalog，不改账号状态、不消耗积分。

import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { _internal } from "../index.mjs"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const TARGET = join(ROOT, "src", "fallback-models.mjs")
const ORIGIN = String(process.env.RACCOON_MAIN_SITE_URL || "https://xiaohuanxiong.com").replace(/\/+$/, "")

function tokenOf() {
  const env = String(process.env.RC_ACCESS_TOKEN || "").trim().replace(/^Bearer\s+/i, "")
  if (env) return env
  const home = process.env.USERPROFILE || process.env.HOME || ""
  const file = join(process.env.MAGPIE_CONFIG_DIR || join(home, ".config", "magpie"), "plugin-auth.json")
  try {
    const all = JSON.parse(readFileSync(file, "utf8"))
    for (const [k, v] of Object.entries(all ?? {})) {
      if (k !== "raccoon" && !k.startsWith("raccoon#")) continue
      for (const rec of Array.isArray(v) ? v : [v]) {
        if (rec && typeof rec === "object" && typeof rec.access === "string" && rec.access.trim()) return rec.access.trim()
      }
    }
  } catch {}
  throw new Error("找不到 raccoon 令牌：请设置 RC_ACCESS_TOKEN，或确认 magpie plugin-auth.json 有 raccoon 登录")
}

async function liveModels() {
  const res = await fetch(`${ORIGIN}/api/web/llm/v2/model_catalog`, {
    headers: { Accept: "application/json", Authorization: "Bearer " + tokenOf() },
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) throw new Error(`model_catalog HTTP ${res.status}`)
  const payload = await res.json()
  return _internal.parseCatalog(payload)
}

const fallbackShape = (m) => ({
  id: m.id,
  name: String(m.name).replace(/（限免）$/u, ""),
  ...(m.context !== undefined ? { context: m.context } : {}),
  ...(m.output !== undefined ? { output: m.output } : {}),
  images: !!m.images,
  reasoning: !!m.reasoning,
  ...(m.rate !== undefined ? { rate: m.rate } : {}),
  ...(m.rateWas !== undefined ? { rateWas: m.rateWas } : {}),
  free: !!m.free,
  ...(m.thinking ? { thinking: m.thinking } : {}),
})

function diff(live, fallback) {
  const out = []
  const L = new Map(live.map((m) => [m.id, fallbackShape(m)]))
  const F = new Map(fallback.map((m) => [m.id, m]))
  for (const id of L.keys()) if (!F.has(id)) out.push(`活体新增模型（兜底缺）: ${id}`)
  for (const id of F.keys()) if (!L.has(id)) out.push(`兜底模型已下线: ${id}`)
  for (const [id, a] of L) {
    const b = F.get(id)
    if (!b) continue
    for (const k of ["context", "output", "rate", "rateWas", "free", "images", "reasoning"]) {
      if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) out.push(`${id}.${k}: 兜底=${JSON.stringify(b[k])} 活体=${JSON.stringify(a[k])}`)
    }
    const la = (a.thinking?.levels ?? []).map((l) => l.value).join("/")
    const lb = (b.thinking?.levels ?? []).map((l) => l.value).join("/")
    if (la !== lb) out.push(`${id}.thinking: 兜底=[${lb}] 活体=[${la}]`)
    if (a.name !== b.name) out.push(`${id}.name: 兜底=${JSON.stringify(b.name)} 活体=${JSON.stringify(a.name)}`)
  }
  return out
}

const args = new Set(process.argv.slice(2))
let live
try {
  live = await liveModels()
} catch (e) {
  console.error(`[sync-fallback] 取活体目录失败：${e?.message ?? e}`)
  process.exit(2)
}
const liveFallback = live.map(fallbackShape)
const current = _internal.FALLBACK_MODELS
const d = diff(live, current)
console.log(`[sync-fallback] 活体 ${live.length} 个模型；兜底 ${current.length} 个；差异 ${d.length} 项`)
for (const line of d) console.log("  - " + line)

if (args.has("--write")) {
  const day = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
  const body = [
    "// src/fallback-models.mjs —— 目录接口失败时的离线兜底模型表（F17）。",
    "//",
    `// 由 scripts/sync-fallback.mjs --write 从活体 GET /api/web/llm/v2/model_catalog 生成（${day}）。`,
    "// 上游目录会变：`node scripts/sync-fallback.mjs --check` 对照活体目录，漂移时 --write 重新生成。",
    "",
    `export const FALLBACK_SNAPSHOT_AT = ${JSON.stringify(day)}`,
    "",
    `export const FALLBACK_MODELS = ${JSON.stringify(liveFallback, null, 2)}`,
    "",
  ].join("\n")
  writeFileSync(TARGET, body)
  console.log(`[sync-fallback] 已写入 ${TARGET}`)
  process.exit(0)
}
if (args.has("--check")) process.exit(d.length === 0 ? 0 : 1)

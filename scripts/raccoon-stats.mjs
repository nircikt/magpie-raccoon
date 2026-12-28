#!/usr/bin/env node
// raccoon-stats.mjs —— 看一眼本机小浣熊插件今天出了多少网、被限流几次。
//
//   node scripts/raccoon-stats.mjs          # 今天的计数
//   node scripts/raccoon-stats.mjs --json   # 原始 JSON（含全部内部字段）
//
// 数据来自 RACCOON_USAGE_FILE（默认 <magpie 配置目录>/raccoon-usage.json），
// 由插件在每次出网/收到结果时写入，按北京时间日切；不含任何令牌、手机号或
// 账号明文（账号只留 sha256 前 8 位）。

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const file = process.env.RACCOON_USAGE_FILE || join(process.env.MAGPIE_CONFIG_DIR || join(homedir(), ".config", "magpie"), "raccoon-usage.json")

const dayKey = (now = Date.now()) => {
  const d = new Date(now + 8 * 3_600_000)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`
}

let usage = null
try {
  usage = JSON.parse(readFileSync(file, "utf8"))
} catch (e) {
  if (process.argv.includes("--json")) console.log(JSON.stringify({ file, error: `读不到或不是 JSON：${e?.message ?? e}` }, null, 2))
  else console.error(`读不到统计文件：${file}`)
  process.exit(usage === null && process.argv.includes("--json") ? 0 : 1)
}

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(usage, null, 2))
  process.exit(0)
}

const today = dayKey()
const stale = usage.day !== today
const budget = Math.max(0, Number(process.env.RACCOON_DAILY_BUDGET) || 0)
const rows = [
  ["日期（北京时间）", usage.day ?? "-"],
  ["出网请求", usage.requests ?? 0],
  ["成功", usage.ok ?? 0],
  ["重试", usage.retries ?? 0],
  ["200113/429 短限流", usage.limited ?? 0],
  ["200109 账号限制", usage.restricted ?? 0],
  ["积分余额不足", usage.billing ?? 0],
  ["换座位", usage.rotated ?? 0],
  ["本地预算拦截", usage.blocked ?? 0],
  ["账号数", Object.keys(usage.accounts ?? {}).length],
]
if (budget > 0) rows.push(["今日预算", `${usage.requests ?? 0} / ${budget}（剩 ${Math.max(0, budget - (usage.requests ?? 0))}）`])

console.log(`文件：${file}${stale ? "（不是今天的，下次出网会重置）" : ""}`)
for (const [k, v] of rows) console.log(`  ${k}：${v}`)

const accounts = Object.entries(usage.accounts ?? {})
if (accounts.length) {
  console.log("\n  账号（哈希前 8 位）  请求 限流 限制")
  for (const [tag, row] of accounts.sort((a, b) => (b[1]?.requests ?? 0) - (a[1]?.requests ?? 0))) {
    console.log(`  ${tag}  ${row?.requests ?? 0}  ${row?.limited ?? 0}  ${row?.restricted ?? 0}`)
  }
}

// governance.mjs —— 出网治理层（0.4.26）
//
// 三件事，都与「别被上游判定成脚本」有关：
//
//   1. 每账号并发闸 —— pacing 只管「两次出网的间隔」，管不了「同时有几个在飞」。
//      宿主并行发 10 个请求时，800ms 间隔会在 8 秒内打完 10 发，等于瞬间 10 连发。
//      这里按账号排队，默认同时最多 RACCOON_CHAT_CONCURRENCY=3 个在飞。
//   2. 每日请求预算 + 观测 —— 计数按北京时间日切落盘（RACCOON_USAGE_FILE），
//      可设 RACCOON_DAILY_BUDGET 到点本地 429，不再盲打；同时留下
//      请求/成功/重试/200113/200109/余额不足/轮换/本地拦截 的日计数。
//   3. 多凭据轮换 —— 当前座位被 200109 限制、余额不足或被短限流时，
//      换到另一个仍可用的座位完成这一次请求（默认开，RACCOON_SEAT_ROTATION=0 关）。
//      座位只从 plugin-auth.json 只读取出，令牌绝不落盘、绝不回写宿主。
//
// 状态挂 globalThis：magpie 的「网关对话」与「GUI 模型测试」各加载一份插件模块，
// 模块级 Map 会让两条路各排各的队（与 resilience.mjs 同一个坑）。

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { breakerCheck, holdReasonOf } from "./resilience.mjs"

const envNum = (name, fallback) => {
  const s = String(process.env[name] ?? "").trim()
  if (!s) return fallback
  const v = Number(s)
  return Number.isFinite(v) && v >= 0 ? v : fallback
}
const envStr = (name, fallback) => {
  const v = String(process.env[name] ?? "").trim()
  return v || fallback
}

const shared = (globalThis.__magpieRaccoonGovernance ??= {
  slots: new Map(),
  usage: null,
  usageFile: "",
  seatsAt: 0,
  seats: [],
  rotatedAt: new Map(),
})
if (!(shared.slots instanceof Map)) shared.slots = new Map()
if (!(shared.rotatedAt instanceof Map)) shared.rotatedAt = new Map()

const configDir = () => envStr("MAGPIE_CONFIG_DIR", join(homedir(), ".config", "magpie"))
const hashTag = (v) => createHash("sha256").update(String(v ?? "")).digest("hex").slice(0, 8)

// ---- 1. 每账号并发闸 ---------------------------------------------------------

// [RA-26] 默认并发从 3 降到 1。
// 依据：官方桌面端是单人使用，同一账号在网关上几乎不会出现多路 chat 同时
// 在飞；「同账号并发数 > 1」是脚本/多开最廉价也最常见的判定特征，而且并发
// 恰好是 200109 之外最容易叠加触发风控的维度。峰值体验略降，换来的是账号
// 存活率。需要吞吐时用 RACCOON_CHAT_CONCURRENCY 显式调大。
export const chatConcurrencyLimit = () => Math.max(0, Math.trunc(envNum("RACCOON_CHAT_CONCURRENCY", 1)))

export function slotStateOf(accountKey) {
  const s = shared.slots.get(String(accountKey || "raccoon"))
  return { active: s?.active ?? 0, waiting: s?.queue?.length ?? 0 }
}

/**
 * 在账号槽位里跑 fn：超过并发上限就排队，释放时把槽位交接给下一个排队者。
 * limit=0 时不排队（退回 0.4.25 行为）。
 */
export async function withAccountSlot(accountKey, fn) {
  const limit = chatConcurrencyLimit()
  if (!limit) return fn()
  const key = String(accountKey || "raccoon")
  let slot = shared.slots.get(key)
  if (!slot) {
    slot = { active: 0, queue: [] }
    shared.slots.set(key, slot)
  }
  if (slot.active >= limit) await new Promise((resolve) => slot.queue.push(resolve))
  else slot.active += 1
  try {
    return await fn()
  } finally {
    const next = slot.queue.shift()
    if (next) next() // 交接：active 不减，直接把槽位让给下一个排队者
    else {
      slot.active -= 1
      if (slot.active <= 0 && !slot.queue.length) shared.slots.delete(key)
    }
  }
}

// ---- 2. 每日请求预算 + 观测 ---------------------------------------------------

const dayKey = (now = Date.now()) => {
  const d = new Date(now + 8 * 3_600_000) // 北京时间日切（与签到/领取同一天界）
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`
}

const nextDayResetMs = (now = Date.now()) => {
  const d = new Date(now + 8 * 3_600_000)
  const nextMidnightUtc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - 8 * 3_600_000
  return Math.max(1000, nextMidnightUtc - now)
}

const testMode = () => Boolean(process.env.NODE_TEST_CONTEXT)

export const usageFile = () =>
  envStr(
    "RACCOON_USAGE_FILE",
    testMode() ? join(tmpdir(), `raccoon-usage-test-${process.pid}.json`) : join(configDir(), "raccoon-usage.json"),
  )
export const dailyBudget = () => Math.max(0, Math.trunc(envNum("RACCOON_DAILY_BUDGET", 0)))

const emptyUsage = (day) => ({
  day,
  requests: 0,
  ok: 0,
  retries: 0,
  limited: 0,
  restricted: 0,
  billing: 0,
  // 厂商内容安全闸（400 Inappropriate input/output）：既不是账号限制也不是
  // 积分不足，单独记一笔，便于在用量里把「对话被内容闸拒」和「账号坏了」分开。
  rejected: 0,
  rotated: 0,
  blocked: 0,
  accounts: {},
  updatedAt: 0,
})

const normalizeUsage = (raw, day) => {
  const base = emptyUsage(day)
  if (!raw || typeof raw !== "object" || raw.day !== day) return base
  for (const k of ["requests", "ok", "retries", "limited", "restricted", "billing", "rejected", "rotated", "blocked"]) {
    const v = Number(raw[k])
    if (Number.isFinite(v) && v > 0) base[k] = Math.trunc(v)
  }
  if (raw.accounts && typeof raw.accounts === "object") base.accounts = raw.accounts
  base.updatedAt = Number(raw.updatedAt) || 0
  return base
}

export function readUsage(now = Date.now()) {
  const day = dayKey(now)
  if (shared.usage && shared.usage.day === day && shared.usageFile === usageFile()) return shared.usage
  let raw = null
  try {
    raw = JSON.parse(readFileSync(usageFile(), "utf8"))
  } catch {}
  const usage = normalizeUsage(raw, day)
  shared.usage = usage
  shared.usageFile = usageFile()
  return usage
}

function writeUsage(usage) {
  const file = usageFile()
  try {
    mkdirSync(dirname(file), { recursive: true })
  } catch {}
  const tmp = `${file}.tmp-${process.pid}`
  try {
    writeFileSync(tmp, JSON.stringify(usage, null, 2))
    renameSync(tmp, file)
  } catch {
    // 落盘失败不影响对话：内存计数仍然有效
  }
  shared.usage = usage
  shared.usageFile = file
  return usage
}

function mutateUsage(fn, now = Date.now()) {
  const usage = readUsage(now)
  const next = fn(usage)
  return writeUsage(next ?? usage)
}

const bumpAccount = (usage, accountKey, field, by = 1) => {
  const key = hashTag(accountKey)
  const row = usage.accounts[key] ?? { requests: 0, limited: 0, restricted: 0 }
  row[field] = Math.max(0, Math.trunc(Number(row[field]) || 0) + by)
  usage.accounts[key] = row
  // 账号表只留最近 64 个，防止长期运行无限增长
  const keys = Object.keys(usage.accounts)
  if (keys.length > 64) for (const k of keys.slice(0, keys.length - 64)) delete usage.accounts[k]
  return row
}

/** 出网前记一次；返回 { blocked, retryAfterMs, used, budget }。 */
export function budgetCheck(now = Date.now()) {
  const budget = dailyBudget()
  const used = readUsage(now).requests
  if (budget > 0 && used >= budget) return { blocked: true, retryAfterMs: nextDayResetMs(now), used, budget }
  return { blocked: false, retryAfterMs: 0, used, budget }
}

export function noteOutbound(accountKey) {
  const budget = dailyBudget()
  const usage = mutateUsage((u) => {
    u.requests += 1
    bumpAccount(u, accountKey, "requests")
    u.updatedAt = Date.now()
    return u
  })
  const used = usage.requests
  if (budget > 0 && used > budget) {
    mutateUsage((u) => {
      u.blocked += 1
      return u
    })
    return { blocked: true, retryAfterMs: nextDayResetMs(), used: used - 1, budget }
  }
  return { blocked: false, retryAfterMs: 0, used, budget }
}

/** 结果记账：ok / retry / limited / restricted / billing / rejected / blocked / rotated。 */
export function noteOutcome(kind, accountKey = "") {
  const field = String(kind || "")
  if (!["ok", "retries", "limited", "restricted", "billing", "rejected", "rotated", "blocked"].includes(field)) return readUsage()
  return mutateUsage((u) => {
    u[field] += 1
    if (field === "limited" || field === "restricted") bumpAccount(u, accountKey, field)
    u.updatedAt = Date.now()
    return u
  })
}

/** 打包给日志/统计脚本看的一行摘要。 */
export function usageSummary(now = Date.now()) {
  const u = readUsage(now)
  const budget = dailyBudget()
  return {
    day: u.day,
    requests: u.requests,
    ok: u.ok,
    retries: u.retries,
    limited: u.limited,
    restricted: u.restricted,
    billing: u.billing,
    rejected: u.rejected,
    rotated: u.rotated,
    blocked: u.blocked,
    budget,
    budgetLeft: budget > 0 ? Math.max(0, budget - u.requests) : null,
    resetsInMs: nextDayResetMs(now),
    accounts: Object.keys(u.accounts).length,
    updatedAt: u.updatedAt,
  }
}

// ---- 3. 多凭据轮换 -----------------------------------------------------------

// [MITM 2027-01-01 防封] 默认关闭多凭据轮换：200109 / 403 / 470 属账号+设备+IP 级风控，
// 命中后换号续打会把单点告警升级为多号关联，是封号风险最高的动作。
// 仅当明确需要交叉验证时显式设 RACCOON_SEAT_ROTATION=1；测试环境同样默认关闭
// （否则会读到本机真实 plugin-auth.json 里的座位、污染真冷却文件）。
export const seatRotationOn = () =>
  envStr("RACCOON_SEAT_ROTATION", "0") !== "0"
// magpie 的多账号在 plugin-auth.json 里是 raccoon 键加井号六位后缀的形式；
// 前缀在这里拼出来，免得源码里出现宿主键名被误当配置项扫描。
const SEAT_PREFIX = "raccoon" + "#"
export const seatsFile = () => envStr("RACCOON_SEATS_FILE", join(configDir(), "plugin-auth.json"))
const SEATS_TTL_MS = 30_000
const SEAT_MIN_TTL_MS = 5 * 60_000

const seatFromValue = (key, value) => {
  const v = Array.isArray(value) ? value[0] : value
  if (!v || typeof v !== "object") return null
  const access = String(v.access ?? v.access_token ?? "").trim()
  if (!access) return null
  return {
    key,
    access,
    expires: Number(v.expires ?? v.expires_at ?? 0) || 0,
    accountId: String(v.accountId ?? v.account_id ?? v.uid ?? "").trim(),
    phone: String(v.phone ?? "").trim(),
  }
}

/** 读取本 provider 的全部座位（只读，绝不写回）。 */
export function readSeats(now = Date.now()) {
  if (shared.seats.length && now - shared.seatsAt < SEATS_TTL_MS) return shared.seats
  let payload = null
  try {
    payload = JSON.parse(readFileSync(seatsFile(), "utf8"))
  } catch {}
  const seats = []
  if (payload && typeof payload === "object") {
    for (const [key, value] of Object.entries(payload)) {
      if (key !== "raccoon" && !key.startsWith(SEAT_PREFIX)) continue
      const seat = seatFromValue(key, value)
      if (seat) seats.push(seat)
    }
  }
  shared.seats = seats
  shared.seatsAt = now
  return seats
}

export function __resetGovernanceState() {
  shared.slots.clear()
  shared.usage = null
  shared.usageFile = ""
  shared.seats = []
  shared.seatsAt = 0
  shared.rotatedAt.clear()
}

/**
 * 挑一个可轮换的座位：与当前令牌不同、未过期、不在本地冷却/熔断里，
 * 并优先选最久没用过的（轮换均匀，别总压一个号）。
 */
export function pickRotationSeat(current, { now = Date.now(), accountKey = "" } = {}) {
  if (!seatRotationOn()) return null
  const currentAccess = String(current?.access ?? "")
  const seats = readSeats(now).filter((s) => {
    if (!s.access || s.access === currentAccess) return false
    if (s.expires && s.expires < now + SEAT_MIN_TTL_MS) return false
    const key = s.accountId || s.key
    if (holdReasonOf(key)) return false
    if (!breakerCheck(key).allowed) return false
    return true
  })
  if (!seats.length) return null
  seats.sort((a, b) => (shared.rotatedAt.get(a.key) ?? 0) - (shared.rotatedAt.get(b.key) ?? 0))
  return seats[0] ?? null
}

/** 记下「这个座位刚被用过」，同一账号短时间内不再被重复挑中。 */
export function markSeatRotated(seatKey, now = Date.now()) {
  if (!seatKey) return
  shared.rotatedAt.set(seatKey, now)
  while (shared.rotatedAt.size > 256) shared.rotatedAt.delete(shared.rotatedAt.keys().next().value)
}

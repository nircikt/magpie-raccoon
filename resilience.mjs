// Resilience layer for the raccoon provider（解限流层）。
//
// 参考 cat-clash/1111（magpie-marvis 0.9.0）实测有效的解限流设计：
//   1. pacing —— 按账号时间轴的最小出网间隔 + 随机抖动，把请求摊开，不撞每分钟窗口；
//   2. breaker —— 连续失败达到阈值本地熔断，指数退避，半开探测一次失败立即重开；
//   3. retry  —— 429 / 5xx（busy）瞬态错误带退避重试，不再把 502 裸透传给宿主；
//                 524（CDN 源站超时）不重试，防止上游已在生成、重发双倍计费；
//   4. 429 归一 —— 上游 429 不带 Retry-After 时补一个，magpie 拿它当账号休息窗口；
//   5. hold —— 账号级暂停（积分余额不足 / 厂商临时限制），按账号哈希落盘，重启后仍生效。
//
// 全部参数走环境变量、调用时读取（改了立刻对下一个请求生效，不用重启宿主）。

import { createHash } from "node:crypto"
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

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

const isGlobalScope = (name) => envStr(name, "account").trim().toLowerCase() === "global"

const hashKey = (accountKey) => createHash("sha256").update(String(accountKey ?? "")).digest("hex").slice(0, 16)

// ---- 跨进程文件锁（F11/F25 共用） -------------------------------------------
// O_EXCL 锁文件 + 短暂同步自旋；超时放弃本次写（内存副本仍在），绝不无锁硬写。
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms))
  } catch {}
}
export function withFileLock(file, fn, timeoutMs = Number(envStr("RACCOON_LOCK_TIMEOUT_MS", "1500")) || 1500) {
  const lock = `${file}.lock`
  const start = Date.now()
  let fd = null
  try {
    mkdirSync(dirname(file), { recursive: true })
  } catch {}
  while (fd === null) {
    try {
      fd = openSync(lock, "wx")
    } catch (e) {
      if (e?.code !== "EEXIST") return { ok: false, ran: false }
      try {
        if (Date.now() - statSync(lock).mtimeMs > 10_000) unlinkSync(lock)
      } catch {}
      if (Date.now() - start > timeoutMs) return { ok: false, ran: false }
      sleepSync(12)
    }
  }
  try {
    return { ok: true, ran: true, value: fn() }
  } finally {
    try {
      closeSync(fd)
    } catch {}
    try {
      unlinkSync(lock)
    } catch {}
  }
}

// ---- pacing：按账号分时间轴的最小出网间隔 -----------------------------------
//
// 状态挂 globalThis（陷阱 #90）：magpie 的「网关对话」与「GUI 模型测试」
// 各加载一份插件模块，模块级 Map 会让两条路各排各的队、彼此并发。
const shared = (globalThis.__magpieRaccoonResilience ??= {
  paceTails: new Map(),
  paceLastOut: new Map(),
  paceBase: new Map(),
  paceOk: new Map(),
  riskBuckets: new Map(),
  holds: new Map(),
  holdTombs: new Map(),
  bucketTombs: new Map(),
  loadedFile: "",
  loadedMtime: 0,
})
const paceTails = shared.paceTails
const paceLastOut = shared.paceLastOut
if (!(shared.paceBase instanceof Map)) shared.paceBase = new Map()
if (!(shared.paceOk instanceof Map)) shared.paceOk = new Map()
const paceBase = shared.paceBase
const paceOk = shared.paceOk
if (!(shared.holds instanceof Map)) shared.holds = new Map()
if (!(shared.riskBuckets instanceof Map)) shared.riskBuckets = new Map()
if (!(shared.holdTombs instanceof Map)) shared.holdTombs = shared.tombstones instanceof Map ? shared.tombstones : new Map()
if (!(shared.bucketTombs instanceof Map)) shared.bucketTombs = new Map()

const capMap = (map, cap) => {
  while (map.size > cap) map.delete(map.keys().next().value)
}

// ---- 自适应 pacing：把 200113/429 当成「我太快了」的反馈 ----------------------
//
// 固定 800ms 只是乐观起点：真撞到分钟窗口时旧实现只退 60s 又把节奏调回 800ms，
// 于是「撞窗口 → 退避 → 再撞」循环。这里把每个账号的基线间隔做成自适应值：
// 被限流一次基线翻倍（封顶 RACCOON_PACE_ADAPT_MAX_MS），连续 RACCOON_PACE_OK_STREAK
// 次成功后按 0.8 衰减，直到回落到 RACCOON_MIN_REQUEST_INTERVAL_MS 以下就干脆忘掉。
// RACCOON_PACE_ADAPT=0 回到旧的固定间隔行为。
const paceAdaptOn = () => String(process.env.RACCOON_PACE_ADAPT ?? "1").trim() !== "0"
const paceScope = (accountKey) => (isGlobalScope("RACCOON_PACING_SCOPE") ? "*" : String(accountKey || "*"))
const paceAdaptMaxMs = () => Math.max(100, envNum("RACCOON_PACE_ADAPT_MAX_MS", 8_000))
const paceAdaptStartMs = () => Math.max(50, envNum("RACCOON_PACE_ADAPT_START_MS", 1_000))
const paceFloorMs = () => Math.max(0, envNum("RACCOON_MIN_REQUEST_INTERVAL_MS", 800))
const paceOkStreak = () => Math.max(1, Math.trunc(envNum("RACCOON_PACE_OK_STREAK", 5)))

/** 该账号当前的额外间隔（0 = 没有自适应抬升）。 */
export function paceBaseOf(accountKey) {
  return paceBase.get(paceScope(accountKey)) ?? 0
}

/**
 * 把一次出网结果喂回 pacing。"limited" = 上游说太快（200113/429），
 * "ok" = 正常返回。返回调整后的基线，便于调用方记日志。
 */
export function paceFeedback(accountKey, kind) {
  if (!paceAdaptOn()) return 0
  const key = paceScope(accountKey)
  if (kind === "limited") {
    const cur = paceBase.get(key) ?? Math.max(paceFloorMs(), paceAdaptStartMs())
    const next = Math.min(Math.round(cur * 2), paceAdaptMaxMs())
    paceBase.set(key, next)
    paceOk.set(key, 0)
    capMap(paceBase, 4096)
    return next
  }
  if (kind !== "ok") return paceBase.get(key) ?? 0
  const streak = (paceOk.get(key) ?? 0) + 1
  if (streak < paceOkStreak()) {
    paceOk.set(key, streak)
    return paceBase.get(key) ?? 0
  }
  paceOk.set(key, 0)
  const cur = paceBase.get(key) ?? 0
  if (!cur) return 0
  const next = Math.round(cur * 0.8)
  // 落到 50ms 以下就没意义了（比固定间隔还小），直接忘掉这次抬升。
  if (next <= Math.max(paceFloorMs(), 50)) paceBase.delete(key)
  else paceBase.set(key, next)
  capMap(paceBase, 4096)
  return paceBase.get(key) ?? 0
}

export async function pacingGate(accountKey) {
  const minMs = Math.max(0, envNum("RACCOON_MIN_REQUEST_INTERVAL_MS", 800))
  const jitterMs = Math.max(0, envNum("RACCOON_REQUEST_JITTER_MS", 400))
  const scope = paceScope(accountKey)
  // 自适应基线优先：它代表「这个账号上次被限流时学到的安全间隔」。
  const effectiveMin = Math.max(minMs, paceBase.get(scope) ?? 0)
  if (!effectiveMin && !jitterMs) return
  const jitter = jitterMs ? Math.floor(Math.random() * jitterMs) : 0
  const gap = effectiveMin + jitter
  const tail = paceTails.get(scope) ?? Promise.resolve()
  const run = tail.then(async () => {
    const wait = Math.max(0, (paceLastOut.get(scope) ?? 0) + effectiveMin - Date.now())
    if (wait > 0) await sleep(wait)
    paceLastOut.set(scope, Date.now())
  })
  paceTails.set(
    scope,
    run.then(() => sleep(gap)).catch(() => {}),
  )
  capMap(paceTails, 4096)
  capMap(paceLastOut, 4096)
  return run
}

// ---- 账号级冷却落盘（F25） ---------------------------------------------------
// 键用账号哈希；写前在跨进程锁内重读合并。状态/墓碑按 at 代际比较：
// 新写入 at 必须大于旧墓碑；旧墓碑不得删除新状态；旧快照不得复活。
// breakerCheck 每次读盘（不依赖 mtime 粒度），跨进程/同毫秒可见。

const isTestRuntime = () =>
  !!process.env.NODE_TEST_CONTEXT || process.execArgv.some((a) => a === "--test" || a.startsWith("--test-"))

const cooldownFile = () =>
  envStr("RACCOON_COOLDOWN_FILE", "") ||
  join(process.env.MAGPIE_CONFIG_DIR || join(homedir(), ".config", "magpie"), "raccoon-cooldowns.json")

function persistEnabled() {
  const explicit = String(process.env.RACCOON_COOLDOWN_FILE ?? "").trim()
  if (explicit === "off" || explicit === "0") return false
  if (explicit) return true
  return !isTestRuntime()
}

function readDisk(file) {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"))
    return raw && typeof raw === "object" ? raw : {}
  } catch {
    return {}
  }
}

const TOMB_TTL_MS = 24 * 3600_000
const numAt = (v) => Number(v) || 0
// 同毫秒也保证代际严格递增：新写入必须晚于已知状态/墓碑。
const stampAfter = (...ats) => Math.max(Date.now(), ...ats.map((a) => numAt(a) + 1))

const holdAlive = (v, now) => numAt(v.until) > now
const bucketAlive = (v, now) => numAt(v.fails) > 0 || numAt(v.openUntil) > now
const normalizeHold = (v) => ({ until: numAt(v.until), reason: String(v.reason || "billing"), at: numAt(v.at) })
const normalizeBucket = (v) => ({ fails: numAt(v.fails), opens: numAt(v.opens), openUntil: numAt(v.openUntil), at: numAt(v.at) })

// 按 at 代际合并一类状态（hold 或 bucket）。墓碑只压制 at<=墓碑 的旧状态；
// at>墓碑 的新状态反过来作废墓碑。tie 时盘上已提交者胜，避免旧内存快照复活。
function mergeCategory(diskStates, diskTombs, localStates, localTombs, now, alive, normalize) {
  const states = {}
  const tombs = {}
  const keys = new Set([
    ...Object.keys(diskStates ?? {}),
    ...Object.keys(diskTombs ?? {}),
    ...localStates.keys(),
    ...localTombs.keys(),
  ])
  for (const k of keys) {
    const ds = diskStates?.[k]
    const ls = localStates.get(k)
    let tomb = Math.max(numAt(diskTombs?.[k]), numAt(localTombs.get(k)))
    if (tomb && tomb <= now - TOMB_TTL_MS) tomb = 0
    let state = null
    if (ds && ls) {
      state = numAt(ls.at) > numAt(ds.at) ? ls : ds
    } else {
      state = ls ?? ds ?? null
    }
    if (state) {
      state = normalize(state)
      if (!alive(state, now)) state = null
    }
    if (tomb && state && numAt(state.at) > tomb) tomb = 0
    if (tomb && (!state || numAt(state.at) <= tomb)) {
      localStates.delete(k)
      localTombs.set(k, tomb)
      tombs[k] = tomb
    } else if (state) {
      localStates.set(k, state)
      localTombs.delete(k)
      states[k] = state
    } else {
      localStates.delete(k)
      localTombs.delete(k)
    }
  }
  return { states, tombs }
}

function loadCooldowns() {
  if (!persistEnabled()) return
  const file = cooldownFile()
  shared.loadedFile = file
  // 每次先看盘（文件很小）：不依赖 mtime 粒度，同毫秒写入/删除/换机都可见
  const raw = readDisk(file)
  const now = Date.now()
  mergeCategory(raw?.holds ?? {}, raw?.tombstones ?? {}, shared.holds, shared.holdTombs, now, holdAlive, normalizeHold)
  mergeCategory(raw?.buckets ?? {}, raw?.bucketTombs ?? {}, shared.riskBuckets, shared.bucketTombs, now, bucketAlive, normalizeBucket)
  capMap(shared.riskBuckets, 4096)
  capMap(shared.holds, 4096)
}

const SKIP_WRITE = Symbol("raccoon-skip-cooldown-write")

// 把「读盘合并 → 修改状态 → 写盘」整个放进同一把跨进程锁里（F25 复核）。
// 旧实现的 at 在拿锁前生成、修改也在锁外：两个进程同时记录时，后拿锁者可能
// 因 at 不更大而被 mergeCategory 当成旧快照丢掉。现在修改闭包在锁内、基于刚
// 合并过的状态执行，at 一定晚于盘上已有代际；锁超时/写盘失败则只保留内存态，
// 绝不把正常请求变成异常（盘只读、目录被占、磁盘满都不能让 200 变 fetch throw）。
function mutateCooldowns(fn) {
  const run = (now) => {
    const out = fn(now)
    return out === SKIP_WRITE ? undefined : out
  }
  if (!persistEnabled()) return run(Date.now())
  const file = cooldownFile()
  let applied = false
  let result
  try {
    const r = withFileLock(file, () => {
      const now = Date.now()
      const disk = readDisk(file)
      mergeCategory(disk.holds ?? {}, disk.tombstones ?? {}, shared.holds, shared.holdTombs, now, holdAlive, normalizeHold)
      mergeCategory(disk.buckets ?? {}, disk.bucketTombs ?? {}, shared.riskBuckets, shared.bucketTombs, now, bucketAlive, normalizeBucket)
      const out = fn(now)
      applied = true
      if (out === SKIP_WRITE) {
        result = undefined
        return
      }
      result = out
      writeCooldownSnapshot(file, now)
    })
    if (r?.ok) return result
  } catch {}
  // 没拿到锁或锁内读取阶段失败：闭包还没执行，退化为只改内存（下次可读时再合并）。
  if (!applied) return run(Date.now())
  return result
}

function writeCooldownSnapshot(file, now) {
  capMap(shared.riskBuckets, 4096)
  capMap(shared.holds, 4096)
  const holdsOut = {}
  for (const [k, v] of shared.holds) {
    const s = normalizeHold(v)
    if (holdAlive(s, now)) holdsOut[k] = s
  }
  const bucketsOut = {}
  for (const [k, v] of shared.riskBuckets) {
    const s = normalizeBucket(v)
    if (bucketAlive(s, now)) bucketsOut[k] = s
  }
  const tombs = {}
  for (const [k, t] of shared.holdTombs) {
    const n = numAt(t)
    if (n && n > now - TOMB_TTL_MS) tombs[k] = n
  }
  const bucketTombs = {}
  for (const [k, t] of shared.bucketTombs) {
    const n = numAt(t)
    if (n && n > now - TOMB_TTL_MS) bucketTombs[k] = n
  }
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify({ v: 1, buckets: bucketsOut, holds: holdsOut, tombstones: tombs, bucketTombs }))
    renameSync(tmp, file)
    try {
      shared.loadedMtime = statSync(file).mtimeMs
    } catch {}
  } catch (e) {
    try {
      unlinkSync(tmp)
    } catch {}
    throw e
  }
}

/** 测试用：清空进程内冷却/熔断/节流状态并允许重新从磁盘载入。 */
export function __resetResilienceState() {
  shared.riskBuckets.clear()
  shared.holds.clear()
  shared.holdTombs.clear()
  shared.bucketTombs.clear()
  shared.paceTails.clear()
  shared.paceLastOut.clear()
  shared.paceBase.clear()
  shared.paceOk.clear()
  shared.loadedFile = ""
  shared.loadedMtime = 0
}

// ---- breaker：按账号分桶的连续失败熔断器 ------------------------------------

const riskBuckets = shared.riskBuckets
const holds = shared.holds

const riskKey = (accountKey) => (isGlobalScope("RACCOON_RISK_SCOPE") ? "*" : `acct:${hashKey(accountKey)}`)

export function breakerCheck(accountKey) {
  loadCooldowns()
  const threshold = Math.max(0, Math.trunc(envNum("RACCOON_RISK_THRESHOLD", 5)))
  const key = riskKey(accountKey)
  const b = riskBuckets.get(key)
  const snapshot = { fails: b?.fails ?? 0, opens: b?.opens ?? 0, retryAfterMs: 0, allowed: true, reason: "" }
  const now = Date.now()
  const hold = holds.get(key)
  if (hold && hold.until > now) {
    snapshot.allowed = false
    snapshot.retryAfterMs = hold.until - now
    snapshot.reason = hold.reason || "billing"
    return snapshot
  }
  if (!threshold || !b) return snapshot
  if (b.openUntil > Date.now()) {
    snapshot.allowed = false
    snapshot.retryAfterMs = b.openUntil - Date.now()
    snapshot.reason = "breaker"
  }
  return snapshot
}

export function breakerRecord(accountKey) {
  const threshold = Math.max(0, Math.trunc(envNum("RACCOON_RISK_THRESHOLD", 5)))
  if (!threshold) return breakerCheck(accountKey)
  const base = Math.max(0, envNum("RACCOON_RISK_COOLDOWN_MS", 30_000))
  const maxMs = Math.max(base, envNum("RACCOON_RISK_COOLDOWN_MAX_MS", 8 * 3_600_000))
  const key = riskKey(accountKey)
  return mutateCooldowns((now) => {
    const b = riskBuckets.get(key) ?? { fails: 0, openUntil: 0, opens: 0, at: 0 }
    b.at = stampAfter(b.at, shared.bucketTombs.get(key))
    b.fails += 1
    if (b.fails >= threshold && base > 0) {
      const backoff = Math.min(base * 2 ** Math.min(b.opens, 16), maxMs)
      b.openUntil = now + Math.max(1, Math.floor(backoff * (0.9 + Math.random() * 0.2)))
      b.opens += 1
    }
    shared.bucketTombs.delete(key)
    riskBuckets.set(key, b)
    return { ...b }
  })
}

export function breakerReset(accountKey) {
  const key = riskKey(accountKey)
  mutateCooldowns(() => {
    const b = riskBuckets.get(key)
    if (!b) return SKIP_WRITE
    const t = stampAfter(b.at, shared.bucketTombs.get(key))
    riskBuckets.delete(key)
    shared.bucketTombs.set(key, t)
  })
}

// ---- 账号级 hold：积分余额不足 / 厂商临时限制 --------------------------------

export function holdAccount(accountKey, ms, reason = "billing") {
  const dur = Math.max(0, Math.trunc(Number(ms) || 0))
  if (!dur) return
  const key = riskKey(accountKey)
  mutateCooldowns((now) => {
    const prev = holds.get(key)
    const newUntil = now + dur
    const until = Math.max(prev?.until ?? 0, newUntil)
    let why = String(reason || "billing")
    // 短 billing hold 不能把仍有效的长 restricted hold 降级/改写原因：
    // 保留较长那次的 reason（同到期时间时 restricted 优先），否则 usage 看到
    // reason==="billing" 会按余额恢复提前清掉尚未解除的 3h 账号限制。
    if (prev && prev.until > now) {
      const prevReason = String(prev.reason || "billing")
      if (newUntil < prev.until) why = prevReason
      else if (newUntil === prev.until && (prevReason === "restricted" || why === "restricted")) why = "restricted"
    }
    const at = stampAfter(prev?.at, shared.holdTombs.get(key))
    shared.holdTombs.delete(key)
    holds.set(key, { until, reason: why, at })
  })
}

export function holdClear(accountKey) {
  const key = riskKey(accountKey)
  mutateCooldowns(() => {
    const h = holds.get(key)
    if (!h) return SKIP_WRITE
    const t = stampAfter(h.at, shared.holdTombs.get(key))
    holds.delete(key)
    shared.holdTombs.set(key, t)
  })
}

export function holdReasonOf(accountKey) {
  loadCooldowns()
  const h = holds.get(riskKey(accountKey))
  return h && h.until > Date.now() ? String(h.reason || "billing") : ""
}

// ---- 积分余额不足（F1） -------------------------------------------------------

const BILLING_RE = /积分余额不足|积分不足|余额不足|insufficient[\s_-]*(?:credits?|balance|quota|points)|credits? (?:exhausted|depleted)|out of credits/i

export function billingExhaustedSaid(payload, text) {
  const parts = [text, payload?.message, payload?.msg, payload?.details, payload?.error?.message]
  for (const p of parts) {
    if (typeof p === "string" && BILLING_RE.test(p)) return true
  }
  return false
}

export const billingCooldownMs = () => Math.max(1000, envNum("RACCOON_BILLING_COOLDOWN_MS", 300_000))

// ---- retry：瞬态错误分类与退避 ----------------------------------------------

export function classifyTransient(status) {
  const s = Number(status)
  if (s === 429) return { transient: true, reason: "rate_limited" }
  if (s === 500 || s === 502 || s === 503 || s === 504 || s === 529) return { transient: true, reason: "upstream_busy" }
  return { transient: false, reason: "" }
}

export function retryAfterMsOf(res) {
  const raw = String(res?.headers?.get?.("retry-after") ?? "").trim()
  if (!raw) return 0
  let secs = -1
  if (/^\d+$/.test(raw)) secs = Number(raw)
  else {
    const at = Date.parse(raw)
    if (Number.isFinite(at)) secs = Math.ceil((at - Date.now()) / 1000)
  }
  if (!Number.isFinite(secs) || secs <= 0) return 0
  const cap = Math.max(1000, envNum("RACCOON_RETRY_AFTER_CAP_MS", 60_000))
  return Math.min(Math.max(secs * 1000, 1000), cap)
}

export function backoffMs(attempt) {
  const n = Math.max(1, Math.trunc(attempt))
  const base = Math.max(100, envNum("RACCOON_RETRY_BASE_MS", 2_000))
  const cap = Math.max(base, envNum("RACCOON_RETRY_CAP_MS", 15_000))
  const raw = base * 2 ** Math.min(n - 1, 10)
  const jittered = Math.floor(raw * (0.9 + Math.random() * 0.2))
  return Math.max(1, Math.min(jittered, cap))
}

export const retryMax = () => Math.max(0, Math.trunc(envNum("RACCOON_RETRY_MAX", 3)))
export const netRetryMax = () => Math.max(0, Math.trunc(envNum("RACCOON_NET_RETRY_MAX", 1)))
// [RA-26/D1] 计费生成 POST 的重发上限。默认 0：chat 请求一经发出就可能已计费，
// 重发既双倍扣费又构成「同一请求体连发」的异常调用特征（200109 的判定面之一）。
// 与 RACCOON_RETRY_MAX 分开，是因为后者仍可服务于未来的只读 GET 重试。
export const postRetryMax = () => Math.max(0, Math.trunc(envNum("RACCOON_POST_RETRY_MAX", 0)))
export const chatTimeoutMs = () => Math.max(0, envNum("RACCOON_CHAT_TIMEOUT_MS", 0))
export const nonStreamTimeoutMs = () => Math.max(0, envNum("RACCOON_NONSTREAM_TIMEOUT_MS", 600_000))

// ---- 响应工具 ---------------------------------------------------------------

export const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Math.trunc(ms))))

export function isAbortError(e) {
  return e?.name === "TimeoutError" || e?.name === "AbortError"
}

export function busyResponse(status, message, extraHeaders = {}) {
  return new Response(JSON.stringify({ error: { message, type: status === 429 ? "rate_limit_error" : "api_error" } }), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  })
}

function responseWith(res, { body, headers }) {
  return new Response(body ?? res.body, { status: res.status, statusText: res.statusText, headers })
}

export function withHeader(res, name, value) {
  const headers = new Headers(res.headers)
  headers.set(name, value)
  return responseWith(res, { headers })
}

// 有界读取响应体（F12）：限量 maxBytes + 限时 idleMs/totalMs（skill X1）。
// 超限 cancel reader 返回已读部分（truncated=true）；超时 cancel 并抛 TimeoutError。
// 调用方拿 clone 时原响应不受影响。
export async function readTextLimited(res, maxBytes = 64 * 1024, opts = {}) {
  const cap = Math.max(1, Math.trunc(Number(maxBytes) || 64 * 1024))
  const idleMs = Math.max(0, Math.trunc(Number(opts.idleMs ?? 15_000)))
  const totalMs = Math.max(0, Math.trunc(Number(opts.totalMs ?? 60_000)))
  if (!res?.body) return { text: "", truncated: false, bytes: 0 }
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let bytes = 0
  let text = ""
  let truncated = false
  let timedOut = null
  let idleTimer = null
  let totalTimer = null
  let rejectTimeout = null
  const timeoutPromise = new Promise((_, rej) => { rejectTimeout = rej })
  timeoutPromise.catch(() => {}) // 防未处理拒绝（race 输掉时）
  const cancelQuiet = () => { try { reader.cancel().catch(() => {}) } catch {} }
  const fireTimeout = (msg) => {
    if (timedOut) return
    timedOut = new Error(msg)
    timedOut.name = "TimeoutError"
    cancelQuiet()
    rejectTimeout(timedOut)
  }
  const armIdle = () => {
    if (!idleMs) return
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => fireTimeout(`商汤小浣熊响应体 ${Math.round(idleMs / 1000)}s 无数据，读取中断`), idleMs)
    idleTimer.unref?.()
  }
  if (totalMs) {
    totalTimer = setTimeout(() => fireTimeout(`商汤小浣熊响应体读取超过 ${Math.round(totalMs / 1000)}s 总时长，中断`), totalMs)
    totalTimer.unref?.()
  }
  armIdle()
  try {
    while (true) {
      // 与超时 promise 赛跑：即使上游 cancel() 挂起，read() 不 settle，也能按时抛错
      const { done, value } = await Promise.race([reader.read(), timeoutPromise])
      if (timedOut) throw timedOut
      if (done) break
      if (!value) continue
      armIdle()
      bytes += value.byteLength
      if (bytes > cap) {
        truncated = true
        const over = bytes - cap
        const keep = value.byteLength - over
        if (keep > 0) text += dec.decode(value.subarray(0, keep), { stream: true })
        cancelQuiet()
        break
      }
      text += dec.decode(value, { stream: true })
    }
  } catch (e) {
    cancelQuiet()
    throw e
  } finally {
    if (idleTimer) clearTimeout(idleTimer)
    if (totalTimer) clearTimeout(totalTimer)
  }
  if (timedOut) throw timedOut
  if (!truncated) text += dec.decode()
  return { text, truncated, bytes }
}

export async function clarifyError(res, retried) {
  if (!res || res.status < 400) return res
  const ct = (res.headers.get("content-type") || "").toLowerCase()
  if (ct.includes("text/event-stream")) return res
  let text = ""
  try {
    text = (await readTextLimited(res, 64 * 1024)).text
  } catch {
    const note = retried > 0 ? `（已重试 ${retried} 次）` : ""
    const body = JSON.stringify({
      error: { message: `商汤小浣熊上游错误 HTTP ${res.status}${note}`, type: "api_error" },
    })
    return responseWith(res, { body, headers: withoutBodyHeaders(res) })
  }
  const meaning = text.trim()
  let empty = !meaning || meaning === "{}" || meaning === "null"
  if (!empty) {
    try {
      const obj = JSON.parse(meaning)
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const msg = obj?.error?.message ?? obj?.message ?? obj?.msg ?? obj?.details
        empty = !String(msg ?? "").trim()
      }
    } catch {}
  }
  if (!empty) return responseWith(res, { body: text, headers: withoutBodyHeaders(res) })
  const note = retried > 0 ? `（已重试 ${retried} 次）` : ""
  const body = JSON.stringify({
    error: { message: `商汤小浣熊上游错误 HTTP ${res.status}${note}`, type: "api_error" },
  })
  return responseWith(res, { body, headers: withoutBodyHeaders(res) })
}

function withoutBodyHeaders(res) {
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  return headers
}

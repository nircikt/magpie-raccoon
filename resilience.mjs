// Resilience layer for the raccoon provider（解限流层）。
//
// 参考 cat-clash/1111（magpie-marvis 0.9.0）实测有效的解限流设计：
//   1. pacing —— 按账号时间轴的最小出网间隔 + 随机抖动，把请求摊开，不撞每分钟窗口；
//   2. breaker —— 连续失败达到阈值本地熔断，指数退避，半开探测一次失败立即重开；
//   3. retry  —— 429 / 5xx（busy）瞬态错误带退避重试，不再把 502 裸透传给宿主；
//                 524（CDN 源站超时）不重试，防止上游已在生成、重发双倍计费；
//   4. 429 归一 —— 上游 429 不带 Retry-After 时补一个，magpie 拿它当账号休息窗口。
//
// 全部参数走环境变量、调用时读取（改了立刻对下一个请求生效，不用重启宿主）。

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

// ---- pacing：按账号分时间轴的最小出网间隔 -----------------------------------
//
// 并发的 pacingGate 通过每 scope 一条 promise 尾巴串行化：
// 下一个请求在上一个放行后至少再等 MIN(+抖动) 才出网。
//
// 状态挂 globalThis（陷阱 #90）：magpie 的「网关对话」与「GUI 模型测试」
// 各加载一份插件模块，模块级 Map 会让两条路各排各的队、彼此并发——
// 节流层形同虚设，burst 直撞上游（200109 的触发条件）。
const shared = (globalThis.__magpieRaccoonResilience ??= {
  paceTails: new Map(),
  paceLastOut: new Map(),
  riskBuckets: new Map(),
})
const paceTails = shared.paceTails
const paceLastOut = shared.paceLastOut

export async function pacingGate(accountKey) {
  const minMs = Math.max(0, envNum("RACCOON_MIN_REQUEST_INTERVAL_MS", 800))
  const jitterMs = Math.max(0, envNum("RACCOON_REQUEST_JITTER_MS", 400))
  if (!minMs && !jitterMs) return
  const scope = isGlobalScope("RACCOON_PACING_SCOPE") ? "*" : String(accountKey || "*")
  const jitter = jitterMs ? Math.floor(Math.random() * jitterMs) : 0
  const gap = minMs + jitter
  const tail = paceTails.get(scope) ?? Promise.resolve()
  const run = tail.then(async () => {
    const wait = Math.max(0, (paceLastOut.get(scope) ?? 0) + minMs - Date.now())
    if (wait > 0) await sleep(wait)
    paceLastOut.set(scope, Date.now())
  })
  paceTails.set(
    scope,
    run.then(() => sleep(gap)).catch(() => {}),
  )
  return run
}

// ---- breaker：按账号分桶的连续失败熔断器 ------------------------------------
//
// 计数不清零的语义（对齐 marvis）：
//   - 达到阈值开闸，退避基数 × 2^opens，封顶 8 小时，±10% 抖动；
//   - 冷却结束后的探测（半开）失败一次立即重开（fails 不清零，仍 ≥ 阈值）；
//   - 只有探测成功才整体清零。

const riskBuckets = shared.riskBuckets

const riskKey = (accountKey) => (isGlobalScope("RACCOON_RISK_SCOPE") ? "*" : String(accountKey || "*"))

export function breakerCheck(accountKey) {
  const threshold = Math.max(0, Math.trunc(envNum("RACCOON_RISK_THRESHOLD", 5)))
  const b = riskBuckets.get(riskKey(accountKey))
  const snapshot = { fails: b?.fails ?? 0, opens: b?.opens ?? 0, retryAfterMs: 0, allowed: true }
  if (!threshold || !b) return snapshot
  if (b.openUntil > Date.now()) {
    snapshot.allowed = false
    snapshot.retryAfterMs = b.openUntil - Date.now()
  }
  return snapshot
}

export function breakerRecord(accountKey) {
  const threshold = Math.max(0, Math.trunc(envNum("RACCOON_RISK_THRESHOLD", 5)))
  if (!threshold) return breakerCheck(accountKey)
  const base = Math.max(0, envNum("RACCOON_RISK_COOLDOWN_MS", 30_000))
  const maxMs = Math.max(base, envNum("RACCOON_RISK_COOLDOWN_MAX_MS", 8 * 3_600_000))
  const key = riskKey(accountKey)
  const b = riskBuckets.get(key) ?? { fails: 0, openUntil: 0, opens: 0 }
  b.fails += 1
  if (b.fails >= threshold && base > 0) {
    const backoff = Math.min(base * 2 ** Math.min(b.opens, 16), maxMs)
    b.openUntil = Date.now() + Math.max(1, Math.floor(backoff * (0.9 + Math.random() * 0.2)))
    b.opens += 1
  }
  riskBuckets.set(key, b)
  return { ...b }
}

export function breakerReset(accountKey) {
  const b = riskBuckets.get(riskKey(accountKey))
  if (b) {
    b.fails = 0
    b.opens = 0
    b.openUntil = 0
  }
}

// ---- retry：瞬态错误分类与退避 ----------------------------------------------

// 429 与上游 busy（500/502/503/504）可重试。
// 524 是 CDN「源站超时」：上游可能已经开始生成并计费，重发=双倍计费，永不重试
// （兄弟厂商 100milionseek 实测结论）。
export function classifyTransient(status) {
  const s = Number(status)
  if (s === 429) return { transient: true, reason: "rate_limited" }
  // 529 是 Cloudflare「origin overloaded」：和 503 同类，等一会儿就好（第十五轮补）
  if (s === 500 || s === 502 || s === 503 || s === 504 || s === 529) return { transient: true, reason: "upstream_busy" }
  return { transient: false, reason: "" }
}

// 服务端给的 Retry-After：秒数或 HTTP-date。缺省/非法回 0；
// 上限 60s（RACCOON_RETRY_AFTER_CAP_MS），防止一个离谱值把请求挂死几分钟。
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

// 指数退避：第 1 次重试等 base，之后 ×2（base × 2^(n-1)），±10% 抖动后封顶 cap。
export function backoffMs(attempt) {
  const n = Math.max(1, Math.trunc(attempt))
  const base = Math.max(100, envNum("RACCOON_RETRY_BASE_MS", 2_000))
  const cap = Math.max(base, envNum("RACCOON_RETRY_CAP_MS", 15_000))
  const raw = base * 2 ** Math.min(n - 1, 10)
  const jittered = Math.floor(raw * (0.9 + Math.random() * 0.2))
  return Math.max(1, Math.min(jittered, cap))
}

export const retryMax = () => Math.max(0, Math.trunc(envNum("RACCOON_RETRY_MAX", 3)))
// 第二十九轮：网层错误（连接重置/DNS，响应头都没拿到）的重试上限独立于 HTTP
// 瞬态重试。skill §4 保守红线是「POST 绝不重试＝双倍计费」；fork 区分「发送前
// 连接失败」（上游大概率没收到，重发安全）与响应层错误（流式/超时/524 不重试）。
// 但「上游已收到请求、响应前连接重置」无法区分，多重试一次就多一个双计费窗口。
// 默认只重试 1 次（旧代码跟着 retryMax=3 重试 3 次），把窗口压到最小又保留连接
// 抖动韧性。RACCOON_NET_RETRY_MAX=0 完全关掉（最保守），调大自担双计费风险。
export const netRetryMax = () => Math.max(0, Math.trunc(envNum("RACCOON_NET_RETRY_MAX", 1)))
// 默认 0 = 不给 chat 请求加超时（流式长回答不能被计时器掐断）；需要时用环境变量开。
export const chatTimeoutMs = () => Math.max(0, envNum("RACCOON_CHAT_TIMEOUT_MS", 0))
// 非流式兜底（第六轮自检）：流式有 idle+total 双看门狗，非流式原来默认
// 无任何插件侧超时——上游挂死时一个请求就把 maxConcurrency=1 的 slot 占住，
// 宿主若吞掉 AbortSignal（skill C3/C5）则永远不释放。默认 600s 与流式总
// 上限对齐，0 关掉；显式 RACCOON_CHAT_TIMEOUT_MS 优先。
export const nonStreamTimeoutMs = () => Math.max(0, envNum("RACCOON_NONSTREAM_TIMEOUT_MS", 600_000))

// ---- 响应工具 ---------------------------------------------------------------

export const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Math.trunc(ms))))

export function isAbortError(e) {
  return e?.name === "TimeoutError" || e?.name === "AbortError"
}

// 上游失败但没来得及给 body（或网络层直接抛错）时，本地合成一个带说明的响应，
// 让它进同一条重试链、最终也能给宿主一句能看的话。
export function busyResponse(status, message, extraHeaders = {}) {
  return new Response(JSON.stringify({ error: { message, type: status === 429 ? "rate_limit_error" : "api_error" } }), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  })
}

function responseWith(res, { body, headers }) {
  return new Response(body ?? res.body, { status: res.status, statusText: res.statusText, headers })
}

// 往响应上加一个响应头（不动 body、不动其他头）。
export function withHeader(res, name, value) {
  const headers = new Headers(res.headers)
  headers.set(name, value)
  return responseWith(res, { headers })
}

// clarifyError 给空 body 的上游失败补一句能看的话：实测 raccoon 的 502 全部
// 空 body 透传，GUI 只见 502 两个字。真有错误文案的、非 JSON 的、SSE 的一律不动。
export async function clarifyError(res, retried) {
  if (!res || res.status < 400) return res
  const ct = (res.headers.get("content-type") || "").toLowerCase()
  if (ct.includes("text/event-stream")) return res
  let text = ""
  try {
    text = await res.text()
  } catch {
    // 第二十三轮：res.text() 抛错时 body 已 disturbed/锁死，原样返回 res
    // 会让下游（rewriteSseModel → new Response(res.body)）拿到空/不可读的
    // body，错误响应彻底失声。合成一句能看的话，与空 body 路径同文案。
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
      // 第二十三轮：只有「对象且无错误文案」才算空。数组/原始值（如 `5`、
      // `"raw"`、`[1,2]`）是厂商真实错误体，旧代码 msg=undefined 一律判空、
      // 替换成通用文案，把原文丢了（违背「真有错误文案的一律不动」）。
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const msg = obj?.error?.message ?? obj?.message ?? obj?.msg ?? obj?.details
        empty = !String(msg ?? "").trim()
      }
    } catch {
      // 非 JSON 错误文本：原文保留
    }
  }
  if (!empty) return responseWith(res, { body: text, headers: withoutBodyHeaders(res) })
  const note = retried > 0 ? `（已重试 ${retried} 次）` : ""
  const body = JSON.stringify({
    error: { message: `商汤小浣熊上游错误 HTTP ${res.status}${note}`, type: "api_error" },
  })
  return responseWith(res, { body, headers: withoutBodyHeaders(res) })
}

// 重建 body 时必须把这两个头一起删掉：res.text() 已经解压过，再发出去的
// 是明文；留着 content-encoding: gzip 会让下游拿 gzip 去解明文（审计 BUG-B）。
function withoutBodyHeaders(res) {
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  return headers
}

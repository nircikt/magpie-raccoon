// OpenCode & Magpie provider plugin for SenseTime Raccoon (商汤小浣熊, xiaohuanxiong.com).
//
// Raccoon signs in through xiaohuanxiong.com's desktop authorization page
// (/code/authorize -> office-raccoon://auth/callback?code=...&state=...), or
// reads the live session Raccoon's desktop app keeps in its auth.json
// (read-only; desktopAuthCandidates lists where). Chats are OpenAI-compatible
// chat completions at /api/web/llm/v2/chat/completions.
//
// fork: cat-clash/magpie-raccoon — 增加解限流层（resilience.mjs）：
// pacing 节流闸 + 按账号熔断器 + 429/5xx 瞬态退避重试 + Retry-After 归一。
// 设计参考 cat-clash/1111（magpie-marvis 0.9.0）的实测方案。

import { createHash, randomUUID, randomBytes } from "node:crypto"
import { createServer } from "node:http"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { homedir, release } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  pacingGate,
  breakerCheck,
  breakerRecord,
  breakerReset,
  classifyTransient,
  retryAfterMsOf,
  backoffMs,
  retryMax,
  netRetryMax,
  chatTimeoutMs,
  nonStreamTimeoutMs,
  sleep,
  isAbortError,
  busyResponse,
  withHeader,
  clarifyError,
} from "./resilience.mjs"
import { slimChatBody } from "./src/body-slim.mjs"

const PROVIDER_ID = "raccoon"
const PROVIDER_NAME = "商汤小浣熊"
const NPM = "@ai-sdk/openai-compatible"

const mainOrigin = () => (process.env.RACCOON_MAIN_SITE_URL || "https://xiaohuanxiong.com").replace(/\/+$/, "")
const authBase = () => (process.env.RACCOON_AUTH_API_BASE || `${mainOrigin()}/api/web/auth/v1`).replace(/\/+$/, "")
const llmBase = () => (process.env.RACCOON_LLM_BASE_URL || `${mainOrigin()}/api/web/llm/v2`).replace(/\/+$/, "")

const EARLY_MS = 60 * 1000
const LEAD_MS = 5 * 60 * 1000
const KEEP_RENEWED_MS = 60 * 1000
const CATALOG_TTL_MS = 10 * 60 * 1000

// 小浣熊的账号临时限制码（HTTP 429）：「检测到异常调用或非官方客户端访问，
// 账号已临时限制使用，限制将在几小时后自动解除」。上游 0.1.27 的做法是原样
// 保留厂商文案，带 resets_at + Retry-After 10800，让宿主休息 3 小时。
// fork 原先当成普通 429：本地退避重试 3 次（白等 ~15s），再补一个 15s 的
// Retry-After → magpie 15s 后再撞 → 限制继续（审计 BUG-E）。
const RESTRICTED_CODE = 200109
const RESTRICTED_REST_S = 3 * 3600

function restrictedSaid(payload, text) {
  if ([payload?.code, payload?.error?.code].some((c) => c != null && String(c).trim() === String(RESTRICTED_CODE))) return true
  // 第二十九轮：text 非字符串（null/数字/对象）不再抛——调用点今天恒为 res.text()
  // 字符串，这是防御深度。
  return String(text ?? "").includes(`[${RESTRICTED_CODE}]`)
}

async function restrictedAnswer(res, signInState) {
  if (res.status !== 429) return null
  let text = ""
  try {
    text = await res.clone().text()
  } catch {
    return null
  }
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {}
  if (!restrictedSaid(payload, text)) return null
  res.body?.cancel().catch(() => {})
  const said = vendorErrorText(payload, "") || text.trim().slice(0, 500) || "商汤小浣熊已临时限制这个账号"
  const message = `${said}${said.includes(String(RESTRICTED_CODE)) ? "" : ` [${RESTRICTED_CODE}]`}（这个账号暂停使用 3 小时）`
  return new Response(
    JSON.stringify({ error: { message, type: "raccoon_restricted", code: RESTRICTED_CODE, resets_at: Math.ceil(Date.now() / 1000) + RESTRICTED_REST_S } }),
    { status: 429, headers: { "Content-Type": "application/json", "Retry-After": String(RESTRICTED_REST_S), "X-Magpie-Sign-In": signInState } },
  )
}

// 上游 HTTP 200 藏业务码：厂商的 auth/points API 就是这个信封（code!==0 即
// 失败，200001/200003 登录过期，200109 账号限制）。chat 路径不归一的话，
// 错误信封会被当 200 成功透传：provider test 假 ✓、AI SDK 空回复、过期账号
// 永远不被标记（skill A1/F3）。OpenAI 形状的成功体没有 code 字段，不受影响。
const ENVELOPE_SUCCESS_CODES = new Set(["0", "200"])
async function normalizeEnvelope(res) {
  if (res.status !== 200) return res
  const ct = (res.headers.get("content-type") || "").toLowerCase()
  if (!ct.includes("application/json")) return res
  let text = ""
  try {
    text = await res.clone().text()
  } catch {
    return res
  }
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {
    return res
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return res
  const raw = payload.code ?? payload.error?.code
  if (raw == null) return res
  const code = String(raw).trim()
  if (!/^-?\d+$/.test(code) || ENVELOPE_SUCCESS_CODES.has(code)) return res
  res.body?.cancel().catch(() => {})
  const num = Number(code)
  // 未知业务码 → 400 而不是 502：502 会被 classifyTransient 当瞬态错误
  // 白重试 3 次（确定性业务失败重试不会变好，还多撞上游 3 次）。
  // 与 marvis 3000100→400 同一先例（battle-tested M 章）。
  const status = num === 200001 || num === 200003 ? 401 : num === RESTRICTED_CODE ? 429 : 400
  const message = vendorErrorText(payload, `code=${code}`)
  const headers = { "Content-Type": "application/json" }
  if (status === 401) headers["X-Magpie-Sign-In"] = "expired"
  return new Response(
    JSON.stringify({ error: { message, type: status === 401 ? "authentication_error" : "api_error", code: num } }),
    { status, headers },
  )
}

// 第二十二轮：旧三元 `darwin ? mac : windows` 把 Linux（及任何非 mac）一律
// 报成 desktop-windows——Linux 宿主上的 web API 调用谎报平台。补 linux 分支。
const desktopPlatform = (plat = process.platform) =>
  plat === "darwin" ? "desktop-mac" : plat === "linux" ? "desktop-linux" : "desktop-windows"
const desktopHeaders = () => ({
  "X-Client-Platform": desktopPlatform(),
  // 第二十二轮：版本与 chat 路径同源（CLIENT_APP_VERSION），旧硬编码 v1.0.0
  // 让 setting_info/claim/onboarding 这些 web API 调用冒充一个过时客户端，
  // 与精心维护的桌面端身份（BUG-G：非官方/过时头触发 200109）不一致。
  "X-Client-Version": `v${CLIENT_APP_VERSION}`,
})

// ---- 桌面客户端的出网请求头 -------------------------------------------------
// 审计 BUG-G：fork 原实现把宿主/agent 的入站头整体转发给上游（实测
// User-Agent: dsh-agent/...、X-Forwarded-For 都原样带出去）。上游用小浣熊
// 桌面端 1.3.0 的内置 agent（openai-python 2.8.0）发请求；"检测到异常调用
// 或非官方客户端访问"的限制码 200109 正是靠这些头判断的。这里只发桌面客户端
// 自己那组头，会话/鉴权/追踪头随后单独加上，入站头只用来读会话 id。
const CLIENT_APP_VERSION = "1.3.0"
const CLIENT_PACKAGE = "@raccoon/office-desktop"
const OPENAI_PYTHON = "2.8.0"
const CPYTHON = "3.12.13"
const READ_TIMEOUT_S = "1200.0"

const clientPlatformName = (plat = process.platform, arch = process.arch) => {
  const os = plat === "darwin" ? "macos" : plat === "win32" ? "windows" : plat === "linux" ? "linux" : "unknown"
  const a = arch === "ia32" ? "x86" : ["x64", "arm", "arm64"].includes(arch) ? arch : "unknown"
  return `desktop-${os}-${a}`
}
const stainlessOS = (plat = process.platform) =>
  plat === "darwin" ? "MacOS" : plat === "win32" ? "Windows" : plat === "linux" ? "Linux" : `Other:${plat}`
const stainlessArch = (arch = process.arch) =>
  arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : arch === "ia32" ? "x32" : arch === "arm" ? "arm" : `other:${arch}`

let systemVersionRead
function systemVersion(plat = process.platform) {
  if (plat !== "darwin") return release().trim()
  if (systemVersionRead === undefined) {
    systemVersionRead = ""
    try {
      const plist = readFileSync("/System/Library/CoreServices/SystemVersion.plist", "utf8")
      const v = /<key>ProductVersion<\/key>\s*<string>([0-9.]+)<\/string>/.exec(plist)?.[1] ?? ""
      const parts = v.split(".").filter(Boolean)
      if (parts.length) systemVersionRead = [...parts, "0", "0"].slice(0, 3).join(".")
    } catch {}
  }
  return systemVersionRead
}

function clientChatHeaders(plat = process.platform, arch = process.arch) {
  const h = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": `AsyncOpenAI/Python ${OPENAI_PYTHON}`,
    "X-Stainless-Lang": "python",
    "X-Stainless-Package-Version": OPENAI_PYTHON,
    "X-Stainless-OS": stainlessOS(plat),
    "X-Stainless-Arch": stainlessArch(arch),
    "X-Stainless-Runtime": "CPython",
    "X-Stainless-Runtime-Version": CPYTHON,
    "X-Stainless-Async": "async:asyncio",
    "x-stainless-retry-count": "0",
    "x-stainless-read-timeout": READ_TIMEOUT_S,
    "x-client-name": CLIENT_PACKAGE,
    "x-client-platform": clientPlatformName(plat, arch),
    "x-client-version": `v${CLIENT_APP_VERSION}`,
    "x-client-channel": "official",
  }
  const os = systemVersion(plat)
  if (os) h["x-client-os-version"] = os
  return h
}

// 静态兜底 = 2026-12-10 23:00 真实 /model_catalog 全量 + 逐个 POST 200 验证。
// 旧表里的 raccoon-8c4485 / sn-kimi-k3 / sn-deepseek-v4-1-flash /
// raccoon-chat-ml-5-5 实测全是 400 {"code":100004,"message":"param model unsupport"}：
// catalog 正常时看不见，catalog 一挂回退就会给用户几个必失败的模型（审计 BUG-B）。
const FALLBACK_MODELS = [
  // 客户端内部模型（visible:false 但 chat 200，办公/代码/图像）
  { id: "raccoon-090dd3", name: "Raccoon-Work", context: 1_000_000, output: 100_000, images: true, reasoning: true, rate: 1, free: false },
  { id: "raccoon-19b265", name: "Raccoon-Work-A", context: 1_000_000, output: 100_000, images: false, reasoning: true, rate: 1, free: false },
  { id: "raccoon-405a1c", name: "Raccoon-Work-B", context: 1_000_000, output: 100_000, images: false, reasoning: true, rate: 1, free: false },
  // 可见 8 个
  { id: "sn-sensenova-6-8-flash", name: "SenseNova-6.8-Flash", context: 256_000, output: 63_999, images: true, reasoning: true, rate: 0, rateWas: 0.5, free: true },
  { id: "sn-sensenova-6-8-flash-lite", name: "SenseNova-6.8-Flash-Lite", context: 256_000, output: 63_999, images: true, reasoning: true, rate: 0, rateWas: 0.5, free: true },
  { id: "sn-qwen4-max", name: "Qwen4-Max", context: 1_000_000, output: 100_000, images: true, reasoning: true, rate: 0.75, free: false },
  { id: "sn-minimax-m4", name: "MiniMax-M4", context: 1_000_000, output: 262_144, images: true, reasoning: true, rate: 0.8, rateWas: 1, free: false },
  { id: "sn-glm-5-3", name: "GLM-5.3", context: 1_000_000, output: 100_000, images: false, reasoning: true, rate: 0.75, free: false },
  { id: "sn-kimi-k3-1-pro", name: "Kimi-K3.1-Pro", context: 1_000_000, output: 100_000, images: true, reasoning: true, rate: 1, free: false },
  { id: "sn-glm-5-3-flash", name: "GLM-5.3-Flash", context: 1_000_000, output: 100_000, images: true, reasoning: true, rate: 0.2, free: false },
  { id: "sn-deepseek-v4-1-flash-1017", name: "DeepSeek-V4.1-Flash-1017", context: 1_000_000, output: 100_000, images: true, reasoning: true, rate: 0.25, free: false },
]

// ---- JWT helpers ------------------------------------------------------------

function stripBearer(value) {
  return String(value ?? "").trim().replace(/^Bearer\s+/i, "").trim()
}

function decodeJwtClaims(token) {
  const raw = stripBearer(token)
  const parts = raw.split(".")
  if (parts.length < 2 || !parts[1]) return null
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8")
    const obj = JSON.parse(json)
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : null
  } catch {
    return null
  }
}

function jwtExpiryMs(token) {
  const claims = decodeJwtClaims(token)
  const exp = Number(claims?.exp)
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
}

function hexIdToDecimal(val) {
  const raw = String(val ?? "").trim().replace(/^0x/i, "")
  if (!raw || !/^[0-9a-fA-F]+$/.test(raw)) return ""
  try {
    return BigInt("0x" + raw).toString(10)
  } catch {
    return ""
  }
}

function extractUserId(claims) {
  if (!claims) return ""
  for (const k of ["sid", "iss"]) {
    const dec = hexIdToDecimal(claims[k])
    if (dec) return dec
  }
  for (const k of ["sub", "id", "user_id"]) {
    const s = String(claims[k] ?? "").trim()
    if (s) return s
  }
  return ""
}

function extractDisplayName(claims) {
  return String(claims?.name ?? "").trim()
}

// ---- the card's name --------------------------------------------------------

/**
 * A phone number as the cards show it: `86 13800138000` / `0086-…` / bare /
 * already masked → `138****8000`.
 */
function maskPhone(raw) {
  let digits = String(raw ?? "").replace(/\D/g, "")
  if (digits.startsWith("0086") && digits.length - 4 >= 7) digits = digits.slice(4)
  else if (digits.startsWith("86") && digits.length - 2 >= 7) digits = digits.slice(2)
  // a phone is 11 digits; anything else (shorter OR longer) is not a CN
  // mobile to mask. 第十九轮：旧判据 `< 11` 放行 12+ 位畸形串，把不是号码
  // 的东西 mask 上卡片；契约是恰好 11 位。
  if (digits.length !== 11) return ""
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`
}

// One read per token, re-read after PHONE_TTL_MS; stale entries are dropped
// when the map passes PHONE_CAP, so it does not grow for the life of the host.
// 挂 globalThis（陷阱 #90）：网关与 GUI 两份模块共享号码缓存，不各打一次
// user_info。
const PHONE_CAP = 2048
const phoneByToken = (globalThis.__magpieRaccoonPhone ??= new Map())
const PHONE_TTL_MS = 6 * 60 * 60 * 1000

/**
 * The account's own phone number, read from the web API with the token the
 * sign-in already holds (`GET /api/web/auth/v1/user_info` answers `data.phone`,
 * measured `13800138000` on an `sms`-registered account).
 *
 * The JWT names the signer only by `Raccoon-pu-<uuid>` — an id, not a name —
 * so the card used to show that string. Best effort: no token, a refusal or an
 * answer without a number leaves the JWT's name on the card, and never costs a
 * sign-in.
 */
// 第十八轮：上限需要真正被执行。旧实现只扫过期项，全新鲜时从 cap 一路长到
// 2×cap 才整体 clear——上限形同虚设，且全清把新鲜条目一起丢掉，下一波请求
// 全部重打 user_info。现在过期清扫后仍超限时，按写入时间从最旧淘汰到 cap 以下。
function evictPhoneCache(map, cap = PHONE_CAP, ttlMs = PHONE_TTL_MS, now = Date.now()) {
  if (map.size < cap) return
  for (const [k, v] of map) if (now - v.at >= ttlMs) map.delete(k)
  if (map.size >= cap) {
    const oldest = [...map.entries()].sort((a, b) => a[1].at - b[1].at)
    for (const [k] of oldest.slice(0, map.size - cap + 1)) map.delete(k)
  }
}

async function accountPhoneOf(access) {
  const token = stripBearer(access)
  if (!token) return ""
  const hit = phoneByToken.get(token)
  if (hit && Date.now() - hit.at < PHONE_TTL_MS) return hit.phone
  try {
    const res = await fetch(`${mainOrigin()}/api/web/auth/v1/user_info`, {
      headers: { Accept: "application/json", Authorization: "Bearer " + token },
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) return ""
    const payload = await res.json().catch(() => null)
    const phone = maskPhone(payload?.data?.phone)
    if (phone) {
      evictPhoneCache(phoneByToken)
      phoneByToken.set(token, { at: Date.now(), phone })
    }
    return phone
  } catch {
    return ""
  }
}

function vendorErrorText(payload, fallback) {
  for (const k of ["details", "message", "msg"]) {
    if (typeof payload?.[k] === "string" && payload[k].trim()) return payload[k].trim()
  }
  if (typeof payload?.error?.message === "string" && payload.error.message.trim()) {
    return payload.error.message.trim()
  }
  return fallback
}

// ---- Desktop auth.json (read-only) ------------------------------------------
//
// The desktop app has moved this file between releases. Builds that keep a
// client profile (1.1.x) put the box-agent home inside it and write
// <profile>/agent/config/auth.json, with the profile at
//   Windows: %USERPROFILE%\.office-raccoon (moved there from %APPDATA%)
//   macOS:   ~/Library/Application Support/office-raccoon
// (clientProfile.ts: openDefaultClientProfile, app.getPath("appData")).
// Older installs, and a profile the app still treats as legacy user data,
// keep ~/.box-agent/config/auth.json. Every layout is read, the profile ones
// first, so either build is picked up without an env override.

// The arguments are for tests: Bun reads homedir() once, at start.
function appDataDir(home, platform, env) {
  if (platform === "win32") return String(env.APPDATA ?? "").trim() || join(home, "AppData", "Roaming")
  if (platform === "darwin") return join(home, "Library", "Application Support")
  return String(env.XDG_CONFIG_HOME ?? "").trim() || join(home, ".config")
}

function desktopAuthCandidates(home = homedir(), platform = process.platform, env = process.env) {
  for (const envKey of ["RACCOON_BOX_AGENT_CONFIG_DIR", "BOX_AGENT_CONFIG_DIR"]) {
    const v = String(env[envKey] ?? "").trim()
    if (v) return [join(v, "auth.json")]
  }
  const profiles = [join(appDataDir(home, platform, env), "office-raccoon")]
  if (platform === "win32") profiles.unshift(join(home, ".office-raccoon"))
  return [
    ...profiles.map((p) => join(p, "agent", "config", "auth.json")),
    join(home, ".box-agent", "config", "auth.json"),
  ]
}

// The first candidate that is a file, else the first (which then reads as
// not signed in).
function desktopAuthPath(candidates = desktopAuthCandidates()) {
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {}
  }
  return candidates[0]
}

function readDesktopAuth() {
  const p = desktopAuthPath()
  try {
    const st = statSync(p)
    if (!st.isFile() || st.size <= 0 || st.size > 256 * 1024) return null
    const raw = JSON.parse(readFileSync(p, "utf8"))
    const access = stripBearer(raw?.access_token)
    if (!access) return null
    const claims = decodeJwtClaims(access)
    const uid = extractUserId(claims)
    const name = extractDisplayName(claims)
    const expires = jwtExpiryMs(access)
    return {
      access,
      refresh: "",
      expires,
      uid,
      name: name || (uid ? `Raccoon-${uid}` : PROVIDER_NAME),
      source: "desktop",
    }
  } catch {
    return null
  }
}

// ---- Token refresh (single-flight) ------------------------------------------

// 挂 globalThis（陷阱 #90）：同一进程里「网关对话」与「GUI 模型测试」各加载
// 一份模块，模块级 Map 会让两份各自发起刷新——同一个 refresh_token 被并发
// 花两次，若厂商轮换一次性 refresh token 就直接掉线。
const renewState = (globalThis.__magpieRaccoonRenew ??= { renewing: new Map(), renewed: new Map() })
const renewing = renewState.renewing
const renewed = renewState.renewed

async function callRefreshApi(refreshToken) {
  const res = await fetch(`${authBase()}/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ refresh_token: refreshToken }),
    signal: AbortSignal.timeout(30_000),
  })
  const text = await res.text()
  let payload = {}
  try {
    payload = JSON.parse(text) ?? {}
  } catch {}
  if (!res.ok) {
    const msg = vendorErrorText(payload, `HTTP ${res.status}`)
    const err = new Error(`商汤小浣熊刷新 Token 失败: ${msg}`)
    err.status = res.status
    // 只有 401/403 才是「这份 refresh_token 已失效」。429 是刷新端点被限流、
    // 400 是本次参数问题、408 是超时：都还留着有效凭据，标 expired 会把
    // 用户踢下线并让 magpie 停止续期（实测：429 → expired 后必须重新登录）。
    if (res.status === 401 || res.status === 403) err.signIn = "expired"
    throw err
  }
  const data = payload?.data ?? {}
  const access = stripBearer(data?.access_token)
  if (!access) {
    const msg = vendorErrorText(payload, "未返回新 Token")
    const err = new Error(`商汤小浣熊刷新 Token 失败: ${msg}`)
    err.status = res.status
    // 200 信封没给 token：只有精确的登录失效码才标 expired；其它业务码
    // （限流/风控）保留凭据让宿主下次重试（与 4xx 分类同一原则）。
    const c = Number(payload?.code)
    if (c === 200001 || c === 200003) err.signIn = "expired"
    throw err
  }
  const refresh = stripBearer(data?.refresh_token) || refreshToken
  const expires = jwtExpiryMs(access)
  const claims = decodeJwtClaims(access)
  const uid = extractUserId(claims)
  const name = extractDisplayName(claims)
  return { access, refresh, expires, ...(uid ? { uid } : {}), ...(name ? { name } : {}) }
}

async function renewToken(a, save, client) {
  const key = a.refresh
  const done = renewed.get(key)
  if (done && Date.now() - done.at < KEEP_RENEWED_MS) {
    const merged = { ...a, ...done.next }
    await save?.(merged)
    return merged
  }
  let r = renewing.get(key)
  if (!r) {
    r = (async () => {
      // 跨进程串行：宿主提供 auth.lock 时，同一个 provider 的刷新排队执行，
      // 防止多个 plugin host 进程同时花同一个 refresh_token（双花）
      // 结果从闭包拿，不依赖 lock 的返回值形状。
      let next
      const run = async () => {
        next = await callRefreshApi(a.refresh)
        return next
      }
      if (typeof client?.auth?.lock === "function") await client.auth.lock({ path: { id: PROVIDER_ID } }, run)
      else await run()
      renewed.set(key, { next, at: Date.now() })
      return next
    })().finally(() => renewing.delete(key))
    renewing.set(key, r)
  }
  const next = await r
  const merged = { ...a, ...next }
  await save?.(merged)
  return merged
}

function isStale(a, marginMs = EARLY_MS) {
  const exp = Number(a?.expires) || jwtExpiryMs(a?.access)
  return exp > 0 && Date.now() >= exp - marginMs
}

// Desktop sign-in is strictly read-only: never write the app's auth.json
// and never spend the desktop app's refresh token. The app holds one account
// at a time, so a seat keeps the token it was signed in with, saved on its own
// record through the client (as kiro does), and reads the app only to take a
// newer token for that same account. The app's current account never stands in
// for a seat it does not name: a seat answered with another account's token
// was billed to the wrong account and reported that account's credits, with
// nothing anywhere saying so (plugins #166).
//
// sameAccount says whether a seat names the account the app holds now. A uid
// the read token does not carry never agrees: the seat's own token is used, or
// the seat asks to be signed in again, rather than being answered with
// credentials it cannot be shown to own. A seat that names no account at all
// has nothing to protect and means the app's own account.
function sameAccount(seat, read) {
  if (!read) return false
  if (seat?.uid) return !!read.uid && String(seat.uid) === String(read.uid)
  // accountId is the identity, as on main: the seat's own name is what the
  // app's read carries for the same account.
  if (seat?.accountId) return !!read.name && String(seat.accountId) === String(read.name)
  return true
}

async function currentAuth(client, auth, force = false) {
  if (auth?.source === "desktop") {
    const d = readDesktopAuth()
    // the app holds this seat's account: its token is the newest there is,
    // and a seat asked again after a refusal takes it
    if (sameAccount(auth, d) && !isStale(d, EARLY_MS)) {
      let next = { ...auth, ...d }
      if (d.access && d.access !== auth.access) {
        // A desktop seat stored by an earlier version is named `Raccoon-pu-…`:
        // when the app's token changes, read the phone and keep it on the
        // record (magpie replaces an account only at sign-in, merging fields
        // on renewal).
        const phone = await accountPhoneOf(d.access)
        if (phone) next = { ...next, phone, cardName: phone }
        try {
          await client?.auth?.set?.({ path: { id: PROVIDER_ID }, body: next })
        } catch {}
      }
      return { a: next, didRenew: false }
    }
    // the app holds another account, or none: this seat goes on with the
    // token it was signed in with until that token ends
    if (!force && auth.access && !isStale(auth, EARLY_MS)) return { a: { ...auth }, didRenew: false }
    if (sameAccount(auth, d)) {
      const err = new Error("商汤小浣熊桌面端登录态已过期，请打开商汤小浣熊客户端重新登录")
      err.signIn = "expired"
      throw err
    }
    const err = new Error(
      d ? "商汤小浣熊桌面端已切换为其他账号，请重新登录" : "商汤小浣熊桌面端未登录，请打开商汤小浣熊客户端登录",
    )
    err.signIn = "expired"
    throw err
  }

  let a = { ...auth }
  for (let i = 0; i < 8 && a.refresh; i++) {
    const d = renewed.get(a.refresh)
    if (!d || Date.now() - d.at >= KEEP_RENEWED_MS) break
    a = { ...a, ...d.next }
  }
  if (!a.expires && a.access) a.expires = jwtExpiryMs(a.access)
  const alreadyRenewed = a.access !== auth.access || a.refresh !== auth.refresh
  if ((alreadyRenewed || !force) && !isStale(a, EARLY_MS)) {
    if (alreadyRenewed) {
      try {
        await client?.auth?.set?.({ path: { id: PROVIDER_ID }, body: a })
      } catch {}
    }
    return { a, didRenew: alreadyRenewed }
  }
  if (!a.refresh) {
    if (!force && a.access && (!a.expires || Date.now() < a.expires)) return { a, didRenew: alreadyRenewed }
    const err = new Error("商汤小浣熊登录态已过期且无 refresh_token，请重新登录")
    err.signIn = "expired"
    throw err
  }
  const next = await renewToken(
    a,
    async (updated) => {
      try {
        await client?.auth?.set?.({ path: { id: PROVIDER_ID }, body: updated })
      } catch {}
    },
    client,
  )
  return { a: next, didRenew: true }
}

// ---- Models catalog ---------------------------------------------------------

// 挂 globalThis（陷阱 #90）：同进程多份模块共享目录缓存/预热状态，
// 不各刷各的 catalog。inflight 去重 + 失败 30s 退避（skill §5）。
const catalogState = (globalThis.__magpieRaccoonCatalog ??= {
  cache: { origin: "", models: null, at: 0 },
  warm: { origin: "", retryAt: 0, pending: null },
  inflight: null,
  inflightOrigin: "",
  failAt: 0,
  failOrigin: "",
})
let catalogCache = catalogState.cache

// 第二十五轮：缓存新鲜判据统一。fetchLiveModels 查 TTL，warmCatalog 旧代码
// 不查——一旦缓存过就永不刷新，网关路径（每个请求只调 warmCatalog）长期用
// 陈旧目录的 thinking 级别。两处共用同一判据，TTL 到期即重新拉取。
function catalogCacheFresh(base, now = Date.now()) {
  return !!(catalogCache.models && catalogCache.origin === base && now - catalogCache.at < CATALOG_TTL_MS)
}

function numOf(v) {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v.trim()) : NaN
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

// ---- thinking levels --------------------------------------------------------
//
// The vendor does not take OpenAI's reasoning_effort: it takes a private field,
// raccoon_thinking_level, whose values are level_1 ... level_5 and whose valid set
// differs per model (a model may publish level_1/level_3/level_5 or
// level_1/level_2/level_4/level_5). The catalog publishes both in
// params.raccoon_thinking, so the levels are read from it rather than guessed.

// EFFORT_LEVEL is the level each effort name means, straight off the vendor's own
// labels: level_1 Minimal, level_2 Low, level_3 Medium, level_4 High, level_5 Max.
// A model that publishes all five gets a one-to-one mapping.
const EFFORT_NAMES = ["minimal", "low", "medium", "high", "max"]
const EFFORT_LEVEL = { minimal: 1, low: 2, medium: 3, high: 4, max: 5, xhigh: 5 }

function normalizeRaccoonThinking(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const levels = (Array.isArray(raw.display_levels) ? raw.display_levels : [])
    .map((l) => {
      const value = String(l?.value ?? l?.level ?? "").trim()
      const label = String(l?.label ?? "").trim()
      return value ? { value, label } : null
    })
    .filter(Boolean)
  const supported = raw.supported === true
  const canDisable = raw.can_disable === true
  const defaultLevel = String(raw.default_level ?? "").trim()
  if (!supported && !levels.length) return null
  return { supported, canDisable, defaultLevel, levels }
}

// levelNumber reads the N of level_N, so a model that skips a level still sorts.
function levelNumber(value) {
  const m = /^level[_-]?(\d+)$/i.exec(String(value ?? "").trim())
  return m ? Number(m[1]) : NaN
}

function levelsOf(thinking) {
  return [...(thinking?.levels ?? [])].sort(
    (a, b) => (levelNumber(a.value) || 0) - (levelNumber(b.value) || 0),
  )
}

// levelForEffort turns an effort name into one of the levels this model
// publishes, or null when the model publishes none. A model missing the level an
// effort names (qwen4 has level_1/3/5, not 2 or 4) takes the next level up; when
// it publishes nothing above, the highest it has.
function levelForEffort(effort, thinking) {
  if (!thinking || !levelsOf(thinking).length) return null
  const name = String(effort ?? "").trim().toLowerCase()
  if (!name) return null
  if (name === "off" || name === "none") return thinking.canDisable ? "off" : null
  const ordered = levelsOf(thinking)
  // the name itself may be a level ("level_3"), its number ("3"), or a label ("Medium")
  const byName = ordered.find(
    (l) =>
      l.value.toLowerCase() === name ||
      (l.label && l.label.toLowerCase() === name) ||
      levelNumber(l.value) === Number(name),
  )
  if (byName) return byName.value
  const target = EFFORT_LEVEL[name]
  if (target === undefined) return null
  const numbers = ordered.map((l) => levelNumber(l.value))
  if (numbers.every((n) => Number.isFinite(n))) {
    const above = ordered.find((l) => levelNumber(l.value) >= target)
    if (above) return above.value
    return ordered[ordered.length - 1].value
  }
  // levels that are not level_N: fall back to their place in the sorted list
  const index = Math.round(((ordered.length - 1) * (target - 1)) / 4)
  return ordered[index]?.value ?? null
}

// applyThinkingLevel rewrites a request body for the vendor: the level is set for
// the effort asked for, and the effort name never goes out — the vendor reads it
// as a different knob and thinks measurably less when it sees one, so once the
// model's levels are known the field is dropped even when no level matches.
// Returns null when there is nothing to change.
function applyThinkingLevel(bodyText, thinking) {
  if (typeof bodyText !== "string" || !bodyText.trim()) return null
  if (!thinking || !levelsOf(thinking).length) return null
  let body
  try {
    body = JSON.parse(bodyText)
  } catch {
    return null
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  let changed = false
  const level = levelForEffort(body.reasoning_effort, thinking)
  if (level === "off") {
    // the vendor's "off" value does not stop a model that thinks by default
    // (measured on sn-deepseek-v4-1-flash-1017: "off" 452 tokens, no field 409),
    // so the best this can do is fall back to the model's own default.
    if ("raccoon_thinking_level" in body) {
      delete body.raccoon_thinking_level
      changed = true
    }
  } else if (level && body.raccoon_thinking_level !== level) {
    body.raccoon_thinking_level = level
    changed = true
  }
  if ("reasoning_effort" in body) {
    delete body.reasoning_effort
    changed = true
  }
  return changed ? JSON.stringify(body) : null
}

// variantsFor is the level picker a client reads: an effort name, or off, mapped
// to the field the vendor wants.
function variantsFor(thinking) {
  if (!thinking || !levelsOf(thinking).length) return {}
  const out = {}
  if (thinking.canDisable) out.off = {}
  for (const name of EFFORT_NAMES) {
    const level = levelForEffort(name, thinking)
    if (level && level !== "off") out[name] = { raccoon_thinking_level: level }
  }
  return out
}

// thinkingOf finds a model's levels in the cached catalog. Three spellings of the
// same model have to meet: the id the catalog carries (which some builds suffix
// with "-p"), the bare id a client asks for, and the id the gateway prefixes with
// its provider.
function thinkingOf(modelId, models = catalogCache.models) {
  const id = String(modelId ?? "").trim()
  if (!id) return null
  const bare = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id
  const norm = (s) => String(s ?? "").trim().toLowerCase().replace(/-p$/, "")
  const wanted = norm(bare)
  if (!wanted) return null
  const hit = (models ?? []).find((m) => norm(m.id) === wanted)
  return hit?.thinking ?? null
}

function parseCatalog(payload) {
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload
  const categories = Array.isArray(data?.categories) ? data.categories : []
  const seen = new Set()
  const out = []
  for (const cat of categories) {
    for (const entry of Array.isArray(cat?.models) ? cat.models : []) {
      const id = String(entry?.name || entry?.model_name || "").trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      const codename = String(entry?.description ?? "").trim()
      const baseName = String(entry?.display_name ?? "").trim() || (codename && codename.length <= 64 ? codename : id)
      const displayName = baseName
      const tags = (Array.isArray(entry?.tags) ? entry.tags : []).map((t) => String(t ?? "").trim().toLowerCase()).filter(Boolean)
      const images = tags.some((t) => t === "vision" || t === "image" || t === "image-understanding")
      const context = Math.floor(numOf(entry?.context_window ?? entry?.contextWindow ?? entry?.params?.context_window ?? entry?.params?.contextWindow) || 200_000)
      const output = Math.floor(numOf(entry?.max_tokens ?? entry?.maxTokens ?? entry?.params?.max_tokens ?? entry?.params?.maxTokens) || 64_000)
      const baseRate = numOf(entry?.billing_multiplier)
      const effRate = numOf(entry?.billing_effective_multiplier)
      const rate = effRate ?? baseRate
      // free 只认厂商声明（skill §5：不是 rate===0）。catalog 实测带
      // billing_status: normal / discount / limited_free（2026-12-11，11 模型
      // 全有该字段）。有声明就用声明；老版本 catalog 没这字段才退回倍率判据。
      const billingStatus = String(entry?.billing_status ?? "").trim().toLowerCase()
      const free = billingStatus ? billingStatus === "limited_free" || billingStatus === "free" : rate === 0
      const rateWas = baseRate !== undefined && effRate !== undefined && effRate < baseRate ? baseRate : undefined
      // 活动限免（厂商声明 limited_free、原倍率 >0）在卡片名上标出来
      const limitedFree = free && baseRate !== undefined && baseRate > 0
      const label = limitedFree ? `${baseName}（限免）` : baseName
      // The catalog already says whether a model thinks and at which levels;
      // claiming thinking for every model is what #598 opened about. A catalog
      // that names no raccoon_thinking at all keeps the old claim, so nothing
      // regresses before the vendor serves the field.
      const rawThinking = entry?.params?.raccoon_thinking
      const thinking = normalizeRaccoonThinking(rawThinking)
      const declaresThinking = !!rawThinking && typeof rawThinking === "object" && !Array.isArray(rawThinking)
      out.push({
        id,
        name: label,
        context,
        output,
        images,
        reasoning: declaresThinking ? thinking?.supported === true : true,
        ...(thinking ? { thinking } : {}),
        free,
        ...(rate !== undefined ? { rate } : {}),
        ...(rateWas !== undefined ? { rateWas } : {}),
      })
    }
  }
  // 不硬编码追加"默认模型"：旧代码塞的 raccoon-chat-ml-5-5 实测 400
  // (code 100004)，catalog 里也不存在。catalog 自己给全了 11 个模型。
  return out
}

const CATALOG_FAIL_MS = 30_000
async function fetchLiveModels(token) {
  const base = llmBase()
  if (catalogCacheFresh(base)) {
    return catalogCache.models
  }
  // 并发去重：GUI 刷新 + 网关预热同时到达时只发一次 catalog 请求
  if (catalogState.inflight && catalogState.inflightOrigin === base) return catalogState.inflight
  // 失败短退避：厂商挂掉时每次 models() 都打一个 10s 超时请求 = 捶死上游
  if (catalogState.failOrigin === base && Date.now() < catalogState.failAt) {
    throw new Error("catalog 失败退避中")
  }
  const task = (async () => {
    const headers = { Accept: "application/json" }
    if (token) headers.Authorization = "Bearer " + stripBearer(token)
    const res = await fetch(`${base}/model_catalog`, {
      headers,
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const payload = await res.json()
    const models = parseCatalog(payload)
    if (!models.length) throw new Error("empty catalog")
    Object.assign(catalogCache, { origin: base, models, at: Date.now() })
    return models
  })()
  catalogState.inflight = task
  catalogState.inflightOrigin = base
  try {
    return await task
  } catch (e) {
    catalogState.failAt = Date.now() + CATALOG_FAIL_MS
    catalogState.failOrigin = base
    throw e
  } finally {
    if (catalogState.inflight === task) {
      catalogState.inflight = null
      catalogState.inflightOrigin = ""
    }
  }
}

// warmCatalog reads the catalog for a chat request that arrives before any model
// listing. It waits at most WARM_WAIT_MS, and a read that failed is not tried
// again for WARM_RETRY_MS, so a slow or failing catalog never holds every
// request up for fetchLiveModels' 10s.
const WARM_WAIT_MS = 2_000
const WARM_RETRY_MS = 60_000
const catalogWarm = catalogState.warm

async function warmCatalog(token) {
  const base = llmBase()
  if (catalogCacheFresh(base)) return
  if (catalogWarm.origin !== base) Object.assign(catalogWarm, { origin: base, retryAt: 0, pending: null })
  const w = catalogWarm
  if (!w.pending) {
    if (Date.now() < w.retryAt) return
    w.pending = fetchLiveModels(token)
      .catch(() => {
        w.retryAt = Date.now() + WARM_RETRY_MS
      })
      .finally(() => {
        w.pending = null
      })
  }
  let timer
  await Promise.race([w.pending, new Promise((r) => (timer = setTimeout(r, WARM_WAIT_MS)))])
  clearTimeout(timer)
}

// fellBack marks a list that isn't the account's own: magpie's plugin host
// reads Symbol.for("magpie.fellBack"), and never routes by such a list as
// if it were the account's plan (bitssly on X: a paid account left out of
// sn-kimi-k3-1-pro, which the defaults lack).
function fellBack(models) {
  return Object.assign({ ...(models ?? {}) }, { [Symbol.for("magpie.fellBack")]: true })
}

function configModels() {
  return Object.fromEntries(
    FALLBACK_MODELS.map((m) => [
      m.id,
      {
        name: m.free && m.rateWas > 0 ? `${m.name}（限免）` : m.name,
        limit: { context: m.context, output: m.output },
        tool_call: true,
        reasoning: !!m.reasoning,
        attachment: !!m.images,
        modalities: { input: m.images ? ["text", "image"] : ["text"], output: ["text"] },
        free: !!m.free,
        ...(m.rate !== undefined ? { rate: m.rate } : {}),
        ...(m.rateWas !== undefined ? { rateWas: m.rateWas } : {}),
      },
    ]),
  )
}

function runtimeModel(provider, m) {
  return {
    id: m.id,
    providerID: provider.id,
    name: m.name,
    api: { id: m.id, url: llmBase(), npm: NPM },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: m.context ?? 0, output: m.output ?? 0 },
    capabilities: {
      temperature: true,
      reasoning: !!m.reasoning,
      attachment: !!m.images,
      toolcall: true,
      input: { text: true, image: !!m.images, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: variantsFor(m.thinking),
    free: !!m.free,
    ...(m.rate !== undefined ? { rate: m.rate } : {}),
    ...(m.rateWas !== undefined ? { rateWas: m.rateWas } : {}),
  }
}

// ---- SSE model rewrite ------------------------------------------------------

const SSE_DONE_FRAME = "data: [DONE]\n\n"

// 上游挂死（首字节后不再发 data:）时，透传的流会永远挂着：maxConcurrency
// 默认 1，一个挂死的请求就把整个账号卡住，直到宿主超时。默认 120s 没有
// 真正的 data: 帧就判死；RACCOON_STREAM_IDLE_MS=0 可关掉。
function streamIdleMs() {
  const raw = String(process.env.RACCOON_STREAM_IDLE_MS ?? "").trim()
  if (!raw) return 120_000
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 120_000
}

// 总时长上限（第三轮自检 P2）：空闲看门狗只防「不发数据」，防不住
// 「一直发非 data: 帧/心跳」的上游——idle 每次都续上，流可以挂到天荒地老。
// 绝对截止兜住这一类：RACCOON_STREAM_TOTAL_MS 默认 600s，0 关掉。
function streamTotalMs() {
  const raw = String(process.env.RACCOON_STREAM_TOTAL_MS ?? "").trim()
  if (!raw) return 600_000
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 600_000
}

// 第二十轮：只有携带真实负载的 data 帧才算「上游还在干活」。空 data: 帧与
// [DONE] 不是输出——旧判据 lines.some(l => l.startsWith("data:")) 把空 data:
// 心跳也算进去，上游/代理 periodic 空帧就能无限续期 idle 看门狗（只剩 total 兜底）。
function sseFrameAlive(line) {
  if (!line.startsWith("data:")) return false
  const d = line.slice(5).trim()
  return d !== "" && d !== "[DONE]"
}

function rewriteSseModel(res, requestedModel, signInHeader, wantsStream = false, idleMsOverride) {
  const headers = new Headers(res.headers)
  headers.set("X-Magpie-Sign-In", signInHeader)
  const ct = (headers.get("content-type") || "").toLowerCase()
  const isJson = ct.includes("application/json")
  const isSse = ct.includes("text/event-stream")

  // 请求 stream:true 却收到 200 + JSON：客户端（AI SDK 一类）等的是 SSE 帧，
  // 原样回 JSON 会被当成空回复（skill C1）。折成单帧 SSE + [DONE]。
  if (wantsStream && isJson && res.status < 400) {
    return (async () => {
      const text = await res.text()
      // res.text() 已解压，重建 body 必须连带删掉 content-encoding
      headers.delete("content-length")
      headers.delete("content-encoding")
      headers.set("content-type", "text/event-stream; charset=utf-8")
      let obj = null
      try {
        obj = JSON.parse(text)
      } catch {}
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        const payload = String(text ?? "").trim()
        // 第二十四轮：多行纯文本不能塞进单个 data: 字段——SSE 按行分字段，
        // 裸换行后的行没有「data:」前缀会被客户端当未知字段丢弃（内容丢失）。
        // 逐行拆成 data: 行，再空行收帧。
        const frame = payload
          ? payload.split(/\r?\n/).map((l) => `data: ${l}`).join("\n") + "\n\n" + SSE_DONE_FRAME
          : SSE_DONE_FRAME
        return new Response(frame, { status: res.status, headers })
      }
      if (requestedModel && "model" in obj) obj.model = requestedModel
      // 第二十四轮：非流式成功体是 choices[].message，流式客户端（AI SDK/网关）
      // 读的是 choices[].delta。原样折成 SSE 帧会让 delta 缺失 → 空回复。
      // 把 message 转成 delta，object 标成 chunk，finish_reason 兜底 stop。
      if (Array.isArray(obj.choices)) {
        obj.choices = obj.choices.map((c) => {
          if (c && typeof c === "object" && c.message && !c.delta) {
            const { message, ...rest } = c
            return { ...rest, delta: message, finish_reason: c.finish_reason ?? "stop" }
          }
          return c
        })
      }
      if (obj.object === "chat.completion") obj.object = "chat.completion.chunk"
      return new Response(`data: ${JSON.stringify(obj)}\n\n${SSE_DONE_FRAME}`, { status: res.status, headers })
    })()
  }

  if (!requestedModel || !res.body) {
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  }
  if (isJson) {
    return (async () => {
      const text = await res.text()
      // res.text() 已解压：只要重建了 body，原压缩标记就失效。旧代码只在
      // 「JSON 里有 model 字段」时删它，没有 model 的错误信封会带着
      // content-encoding: gzip 发明文（审计 BUG-C）。
      headers.delete("content-length")
      headers.delete("content-encoding")
      try {
        const obj = JSON.parse(text)
        if (obj && typeof obj === "object" && "model" in obj) {
          obj.model = requestedModel
          return new Response(JSON.stringify(obj), { status: res.status, statusText: res.statusText, headers })
        }
      } catch {}
      return new Response(text, { status: res.status, statusText: res.statusText, headers })
    })()
  }
  if (!isSse) {
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  }
  const dec = new TextDecoder()
  const enc = new TextEncoder()
  const idleMs = Number.isFinite(idleMsOverride) ? Math.max(0, Math.floor(idleMsOverride)) : streamIdleMs()
  const totalMs = streamTotalMs()
  let buf = ""
  let idleTimer = null
  let totalTimer = null
  let idleCtl = null
  // 只有真正的 data: 帧才算「上游还在干活」；`: keepalive` 注释行不续期，
  // 否则上游一直发心跳就能绕过看门狗（skill C4）。
  const armIdle = () => {
    if (!idleMs) return
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      try {
        idleCtl?.error(new Error(`商汤小浣熊上游 ${Math.round(idleMs / 1000)}s 没有输出，已中断本次回答`))
      } catch {}
    }, idleMs)
    idleTimer.unref?.()
  }
  const kill = (reason) => {
    if (idleTimer) clearTimeout(idleTimer)
    if (totalTimer) clearTimeout(totalTimer)
    idleTimer = totalTimer = null
    try {
      idleCtl?.error(new Error(reason))
    } catch {}
  }
  const rewriteLine = (line) => {
    if (!line.startsWith("data:")) return line
    const dataStr = line.slice(5).trim()
    if (!dataStr || dataStr === "[DONE]") return line
    try {
      const obj = JSON.parse(dataStr)
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        // SSE 里的业务拒绝帧（{code:非零, 无 choices}）：转成 error 帧让
        // AI SDK 抛错，而不是当无 choices 的空 chunk 静默吞掉
        //（minimax-code BUG #146 同款；厂商是否真发待实测，防御性处理）。
        const raw = obj.code ?? obj.error?.code
        const code = raw == null ? "" : String(raw).trim()
        if (/^-?\d+$/.test(code) && !ENVELOPE_SUCCESS_CODES.has(code) && !obj.choices) {
          return "data: " + JSON.stringify({
            error: { message: vendorErrorText(obj, `code=${code}`), type: "api_error", code: Number(code) },
          })
        }
        if ("model" in obj && obj.model !== requestedModel) {
          obj.model = requestedModel
          return "data: " + JSON.stringify(obj)
        }
      }
    } catch {}
    return line
  }
  const stream = res.body.pipeThrough(
    new TransformStream({
      start(controller) {
        idleCtl = controller
        armIdle()
        if (totalMs) {
          totalTimer = setTimeout(() => {
            kill(`商汤小浣熊上游流式回答超过 ${Math.round(totalMs / 1000)}s 总时长上限，已中断（RACCOON_STREAM_TOTAL_MS 可调）`)
          }, totalMs)
          totalTimer.unref?.()
        }
      },
      transform(chunk, controller) {
        buf += dec.decode(chunk, { stream: true })
        const lines = buf.split(/\r?\n/)
        buf = lines.pop() ?? ""
        if (!lines.length) return
        if (lines.some(sseFrameAlive)) armIdle()
        controller.enqueue(enc.encode(lines.map(rewriteLine).join("\n") + "\n"))
      },
      flush(controller) {
        if (idleTimer) clearTimeout(idleTimer)
        if (totalTimer) clearTimeout(totalTimer)
        buf += dec.decode()
        const tail = buf.replace(/\r$/, "")
        if (tail) {
          const line = rewriteLine(tail)
          // 第二十轮：上游 abrupt close 时最后一行 data 可能没有结尾换行。
          // SSE 客户端按空行分帧，不补 \n\n 这最后一帧会被静默丢掉。
          controller.enqueue(enc.encode(line.startsWith("data:") ? line + "\n\n" : line + "\n"))
        }
      },
    }),
  )
  headers.delete("content-length")
  headers.delete("content-encoding") // SSE 字节被逐行改写，原压缩流已失效
  return new Response(stream, { status: res.status, statusText: res.statusText, headers })
}

// ---- Usage, Check-in & Onboarding -------------------------------------------

async function apiGetJson(path, token, extraHeaders = {}, method = "GET") {
  const res = await fetch(`${mainOrigin()}${path}`, {
    method,
    headers: {
      Accept: "application/json",
      Authorization: "Bearer " + stripBearer(token),
      ...extraHeaders,
    },
    signal: AbortSignal.timeout(20_000),
  })
  const text = await res.text()
  let payload = {}
  try {
    payload = JSON.parse(text) ?? {}
  } catch {}
  if (res.status === 401) {
    const err = new Error(vendorErrorText(payload, "登录态已过期"))
    err.status = 401
    err.signIn = "expired"
    throw err
  }
  if (!res.ok) {
    const err = new Error(vendorErrorText(payload, `HTTP ${res.status}`))
    err.status = res.status
    throw err
  }
  // 业务码归一与 chat 路径同一套判据：字符串码（"200001"）也要认，
  // 成功码 0/"0"/200/"200" 放行。原来只认 typeof number：字符串错误码
  // 被当成功透传，数字 200 成功码反而被当错误抛。
  const rawCode = payload?.code ?? payload?.error?.code
  if (rawCode != null) {
    const code = String(rawCode).trim()
    if (/^-?\d+$/.test(code) && !ENVELOPE_SUCCESS_CODES.has(code)) {
      const err = new Error(vendorErrorText(payload, `code=${code}`))
      const num = Number(code)
      if (num === 200001 || num === 200003) {
        err.status = 401
        err.signIn = "expired"
      }
      throw err
    }
  }
  return payload?.data ?? payload
}

function beijingTodayKey(nowMs = Date.now()) {
  // 第二十九轮：非法/越界 nowMs 不再抛 Invalid time value——NaN/Infinity/超 Date
  // 范围（±8.64e15）时退回当前时刻。调用点今天都用无参 Date.now()，这是防御深度。
  let ms = Number.isFinite(nowMs) ? nowMs : Date.now()
  if (Math.abs(ms + 8 * 3600_000) > 8.64e15) ms = Date.now()
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10)
}

// 第二十八轮：厂商日期值不可信。queryUsage 的 until 直接 new Date(pro_expired_time)
// .toISOString()——pro_expired_time 是 truthy 但非法的日期串（或越界数值）时
// toISOString 抛 Invalid time value，整张用量卡崩（其余日期点的 ms 已预校验，
// 唯独 until 裸用原始值）。统一走安全格式化：非法/空/越界一律 null，调用方省略该字段。
function isoDateOrNull(value) {
  if (value == null || value === "") return null
  let ms
  if (typeof value === "number") ms = value
  else if (typeof value === "string") {
    const s = value.trim()
    if (!s) return null
    ms = /^\d+$/.test(s) ? Number(s) : Date.parse(s)
  } else return null
  if (!Number.isFinite(ms)) return null
  try { return new Date(ms).toISOString() } catch { return null }
}

async function claimDesktopOnboardingGrant(token) {
  try {
    const d = await apiGetJson("/api/web/desktop/v1/login/points/grant", token, desktopHeaders(), "POST")
    if (d?.granted === true) {
      const pts = Number(d?.popup?.points)
      // G3 只认流水：厂商没报点数就不编造（旧默认 3000 是静态猜测，实际
      // 发放可能不是这个数）。真实到账由 performCheckIn 的账单前后对照报出。
      return { points: Number.isFinite(pts) && pts > 0 ? Math.floor(pts) : 0, settled: true }
    }
    if (d?.granted === false) {
      return { points: 0, settled: true }
    }
  } catch {}
  return { points: 0, settled: false }
}

// allBills 读账号的发放（income）账单。审计 BUG-H：fork 原来只读 v1，
// 而 v1 对 oauth 登录态会 403、单页封顶 100 且忽略 paging.offset（忙账号
// 最新一页全是消费、发放被挤掉）。上游 0.1.27 与桌面客户端都改用 v2 +
// next_cursor 翻页；这里同样以 v2 为准，v1 只作 v2 拒绝时的退路。
const BILLS_V2_PAGES = 10
const BILLS_V2_LIMIT = 200

async function incomeBillsV2(token) {
  const items = []
  const keys = new Set()
  const cursors = new Set()
  let cursor = ""
  for (let page = 0; page < BILLS_V2_PAGES; page++) {
    const q = new URLSearchParams({ type: "income", "paging.limit": String(BILLS_V2_LIMIT) })
    if (cursor) q.set("cursor", cursor)
    const d = await apiGetJson(`/api/web/points/v2/bills?${q}`, token)
    if (!Array.isArray(d?.items)) throw new Error("v2 积分账单没有 items")
    for (const item of d.items) {
      const k = billKey(item)
      if (keys.has(k)) continue
      keys.add(k)
      items.push(item)
    }
    const next = d.next_cursor ?? d.paging?.next_cursor
    const nextCursor = next == null ? "" : String(next)
    if (!nextCursor || d.items.length === 0) return { items }
    if (cursors.has(nextCursor)) return { items }
    cursors.add(nextCursor)
    cursor = nextCursor
  }
  return { items }
}

async function allBills(token) {
  let first
  try {
    return await incomeBillsV2(token)
  } catch (e) {
    if (e?.signIn === "expired") throw e
    first = e
  }
  try {
    const income = await apiGetJson(`/api/web/points/v1/bills?type=income&paging.limit=200&paging.offset=0`, token)
    if (Array.isArray(income?.items)) return income
  } catch (e) {
    if (e?.signIn === "expired") throw e
  }
  let bills = null
  for (const limit of [1000, 5000]) {
    let page
    try {
      page = await apiGetJson(`/api/web/points/v1/bills?paging.limit=${limit}&paging.offset=0`, token)
    } catch (e) {
      if (e?.signIn === "expired") throw e
      // 加大页失败：保留已拿到的页。原来异常直穿，把 limit=1000 已成功的
      // 1000 条账单一起丢掉——部分数据好过没有数据。
      break
    }
    if (!Array.isArray(page?.items)) break
    bills = page
    if (page.items.length < limit) break
  }
  if (Array.isArray(bills?.items)) return bills
  throw first
}

// availablePoints is the account's balance. /points/v1/balance answers 403,
// to the vendor's own web page too (plugins #520), so a failure there reads
// the same number from /office/v3/setting_info. Balance stays first while it may come back:
// setting_info is the call the clients make on opening, and it can hand out
// the day's credits. An expired sign-in is said as such, not read again.
async function availablePoints(token) {
  let first
  try {
    const points = await apiGetJson("/api/web/points/v1/balance", token)
    const n = Number(points?.available_points)
    if (Number.isFinite(n)) {
      // daily_points is the daily-grant pool the vendor keeps itself (300/day,
      // each grant lasting 7 days). It includes remainders of grants already
      // past expire_at but not swept yet, so it is the authoritative "free
      // credits still left"; the bills only say when the next slice expires.
      const d = Number(points?.daily_points)
      return { avail: Math.floor(n), daily: Number.isFinite(d) ? Math.floor(d) : null }
    }
    first = new Error("balance has no available_points")
  } catch (e) {
    if (e?.signIn === "expired") throw e
    first = e
  }
  let info
  try {
    info = await apiGetJson("/api/web/office/v3/setting_info", token)
  } catch (e) {
    if (e?.signIn === "expired") throw e
    throw first
  }
  const n = Number(info?.available_points)
  if (!Number.isFinite(n)) throw first
  return { avail: Math.floor(n), daily: null }
}

// topBalance holds, per account and per set of grants, the highest balance
// a read has seen. A balance over every listed grant (plugins #936) has no
// grant total to measure spending against, so the window's total is that
// highest balance and what was spent since is what it has gone down by
// (plugins #1030: 9,965 then 9,964 read 0 / 9,965 then 0 / 9,964). A new
// or expired grant changes the set and starts it again. It is kept on disk
// too (plugins #1182: what was spent read 0 again after every restart), one
// entry per account, so a restarted host goes on from the same top.
// 挂 globalThis（陷阱 #90）：同一进程里「网关对话」与「GUI 模型测试」各加载
// 一份模块，模块级 Map 会让两份各记一份最高余额——各自只跟自己的旧值取 max，
// 谁后读到自己较小的缓存就把磁盘上的更高值写低，花费用量随即读小。
const topBalance = (globalThis.__magpieRaccoonTop ??= new Map())

const topBalanceFile = () =>
  process.env.RACCOON_TOP_BALANCE_FILE ||
  join(process.env.MAGPIE_CONFIG_DIR || join(homedir(), ".config", "magpie"), "raccoon-top-balance.json")

function readTops() {
  try {
    const raw = JSON.parse(readFileSync(topBalanceFile(), "utf8"))
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  } catch {
    return {}
  }
}

// savedTop is the top a past host saw for this account and set of grants,
// or 0 when it saw none (or the file can't be read).
function savedTop(account, grants) {
  const e = readTops()[account]
  const n = Number(e?.top)
  return e?.grants === grants && Number.isFinite(n) && n > 0 ? n : 0
}

// saveTop writes through a temp file and a rename, so a host reading it
// mid-write never sees half of it. A failed write keeps the memory copy.
function saveTop(account, grants, top) {
  try {
    const file = topBalanceFile()
    const all = readTops()
    // 「最高余额」只能往上走：同一组发放下，别的宿主进程（或另一份模块）刚写过
    // 一个更高的 top 时，写回一个更小的值会把最高水位抹掉，花费用量随即读小
    // （plugins #1030 那类「花费用量又变 0」）。同组发放取两者的较大值。
    const prev = all[account]
    const kept = prev?.grants === grants ? Number(prev?.top) : NaN
    const next = Number.isFinite(kept) && kept > 0 ? Math.max(kept, top) : top
    if (prev?.grants === grants && prev?.top === next) return
    all[account] = { grants, top: next }
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(all))
    renameSync(tmp, file)
  } catch {}
}

// The daily pool: 300 credits granted per day, each slice lasting 7 days, so
// the ceiling the vendor's own rule implies is 2,100. This is only the window's
// limit; the remaining side always comes from the vendor's daily_points, never
// from this arithmetic. A vendor that grants more per day still reads right,
// because the bills' unexpired daily grants are summed too and the limit takes
// whichever is larger.
const DAILY_POOL_CAP = 2100

async function queryUsage(token, account = "") {
  const [pool, entitlement, bills] = await Promise.all([
    availablePoints(token),
    apiGetJson("/api/web/auth/v1/entitlement_info", token).catch(() => null),
    allBills(token).catch(() => null),
  ])

  const avail = pool.avail

  // entitlement_info answers 403 too (plugins #520): an unread plan is
  // left unsaid, not read as Free.
  const office = entitlement?.office ?? entitlement?.code ?? {}
  const proEnable = office?.pro_enable === true || entitlement?.code?.pro_enable === true
  const planType = office?.active_plan?.type || office?.plan_type || ""
  const plan = !entitlement ? undefined : proEnable ? (planType && planType !== "none" ? planType : "Pro") : "Free"
  const expireAt = office?.pro_expired_time || office?.active_plan?.subscription_expired_at || null
  const untilIso = proEnable && expireAt ? isoDateOrNull(expireAt) : null

  // Sum only what the vendor actually reports as granted in bills.
  // If bills don't account for the current balance, report the balance with no window.
  let grantedFromBills = 0
  let soonestExpMs = 0
  let expiringPts = 0
  // The daily pool's own slice: what will expire inside the vendor's 7-day
  // window, and when. Kept apart from the aggregate so the card can show it
  // on its own line (300/day, 7 days deep).
  let dailyUnexpired = 0
  let dailySoonestMs = 0
  let dailySoonestPts = 0
  const expired = []
  const grantKeys = []
  const now = Date.now()
  for (const item of Array.isArray(bills?.items) ? bills.items : []) {
    const pts = Math.floor(Number(item?.points) || 0)
    if (pts <= 0) continue
    grantKeys.push(billKey(item))
    const expStr = typeof item?.expire_at === "string" ? item.expire_at : ""
    const expMs = expStr ? Date.parse(expStr) : 0
    if (expMs > 0 && expMs <= now) {
      expired.push({ pts, expMs })
      continue
    }
    grantedFromBills += pts
    if (String(item?.biz_type ?? "") === "daily_grant" && expMs > now) {
      dailyUnexpired += pts
      if (!dailySoonestMs || expMs < dailySoonestMs) {
        dailySoonestMs = expMs
        dailySoonestPts = pts
      } else if (expMs === dailySoonestMs) {
        dailySoonestPts += pts
      }
    }
    if (expMs > now) {
      if (!soonestExpMs || expMs < soonestExpMs) {
        soonestExpMs = expMs
        expiringPts = pts
      } else if (expMs === soonestExpMs) {
        expiringPts += pts
      }
    }
  }
  // A grant past its expire_at can still be in the balance: the vendor takes
  // what is left of it some time later, not at expire_at (plugins #936: a
  // 9,623 balance against 9,600 of unexpired grants). Until then the balance
  // is made of it too, so the latest expired grants are counted back in, the
  // newest first, only as far as the balance needs them.
  expired.sort((a, b) => b.expMs - a.expMs)
  for (const g of expired) {
    if (grantedFromBills >= avail) break
    grantedFromBills += g.pts
  }
  // A balance a little over every grant the bills list (plugins #936: 9,623
  // against 9,600 of grants, none expired) holds credits that come back
  // outside income bills. That remainder is counted into the window, so
  // the card still shows one. A balance far over the bills is left
  // balance-only: the bills don't explain it.
  if (grantedFromBills > 0 && avail > grantedFromBills && avail - grantedFromBills <= avail / 10) {
    const grants = createHash("sha256").update(grantKeys.sort().join("\n")).digest("hex")
    const key = `${account}\n${grants}`
    // 每次都把磁盘上的 top 一并读进来：另一份模块实例/宿主进程可能已经见过
    // 更高的余额，只认本进程缓存会把那一截丢掉。
    const top = Math.max(avail, topBalance.get(key) ?? 0, savedTop(account, grants))
    topBalance.set(key, top)
    saveTop(account, grants, top)
    grantedFromBills = top
  }
  const runsOutAt = soonestExpMs ? isoDateOrNull(soonestExpMs) : null
  const runsOut = soonestExpMs ? Math.min(avail, expiringPts) : 0

  // The daily pool comes first when the vendor reports it: 300 credits a day,
  // each slice good for 7 days, so what will lapse is the vendor's
  // daily_points - not the aggregate. Same reading direction as the aggregate
  // (used / limit), so the card reads one way. The aggregate is display-only
  // beside it: it also holds reward/top-up credits that never lapse, and the
  // pool that expires is what routing should weigh. When the vendor says no
  // daily_points (the setting_info fallback), the aggregate stays the only
  // window and keeps its routing weight - nothing is left unweighed.
  const windows = []
  // A pool of 0 shows nothing: the account may have no daily grants at all,
  // and a "2,100 / 2,100 used" line would read the whole account as spent.
  // Credits then keeps its routing weight.
  const dailyRemain = typeof pool.daily === "number" && pool.daily > 0 ? Math.floor(pool.daily) : null
  if (dailyRemain !== null) {
    // The limit is the vendor's 300/day x 7 days, but never less than what it
    // says is left or than the unexpired daily grants in bills already add up
    // to - so a larger grant schedule reads as "0% used" instead of a negative
    // one, and the percentage stays honest.
    const limit = Math.max(DAILY_POOL_CAP, dailyRemain, dailyUnexpired)
    const usedPts = Math.max(0, limit - dailyRemain)
    const dailySoonestAt = dailySoonestMs ? isoDateOrNull(dailySoonestMs) : null
    windows.push({
      name: "Daily pool",
      used: limit > 0 ? (100 * usedPts) / limit : 0,
      display: `${usedPts} / ${limit}`,
      amount: usedPts,
      limit,
      unit: "credits",
      ...(dailySoonestAt ? { runsOutAt: dailySoonestAt, runsOut: Math.min(dailyRemain, dailySoonestPts || dailyRemain) } : {}),
    })
  }

  if (grantedFromBills > 0 && grantedFromBills >= avail) {
    const used = grantedFromBills - avail
    windows.push({
      name: "Credits",
      used: (100 * used) / grantedFromBills,
      display: `${used} / ${grantedFromBills}`,
      amount: used,
      limit: grantedFromBills,
      unit: "credits",
      // Display-only only while the daily pool is on the card too; alone it
      // is the window routing weighs.
      ...(dailyRemain !== null ? { aside: true } : {}),
      ...(runsOutAt ? { runsOutAt, runsOut } : {}),
    })
  }

  if (windows.length === 0) {
    return {
      ...(plan ? { plan } : {}),
      ...(untilIso ? { until: untilIso } : {}),
      balance: `${avail} credits`,
      windows,
    }
  }
  return {
    ...(plan ? { plan } : {}),
    ...(untilIso ? { until: untilIso } : {}),
    windows,
  }
}

function usageAccount(a) {
  return String(a?.accountId || a?.uid || a?.phone || a?.name || "")
}

// 第二十六轮：过期判据统一。全库其余处（allBills/availablePoints/setting_info
// catch/auth.refresh）都用 e.signIn==="expired"，但 performCheckIn 的账单 catch、
// usage 与 checkin 的 401 刷新重试触发只认 e.status===401。apiGetJson 目前两者
// 都设，可一旦错误被包装/重抛只保住 signIn（丢了 status），这三处就把过期当
// 普通失败：不刷新重试、不标过期。统一认 signIn 或 401。
function isExpiredError(e) {
  return e?.signIn === "expired" || e?.status === 401
}

// checkin 失败结果：与 usage 钩子同口径回传 signIn，过期账号签到时宿主才标
// 过期（旧代码只回 {outcome:"failed",message}，过期信号被吞）。
function checkinFailure(e) {
  return { outcome: "failed", message: e?.message ?? String(e), signIn: isExpiredError(e) ? "expired" : "kept" }
}

// usage 缓存（skill §4：成功 60s、失败 5s）：GUI 轮询 + 多 host 进程各自
// 调 usage() 时，不缓存就是每个卡片刷新打 3+ 个厂商 API——「异常调用」
// 限制码 200109 的触发条件之一。挂 globalThis 让同进程多份模块共享。
const usageCache = (globalThis.__magpieRaccoonUsage ??= new Map())
const USAGE_OK_TTL_MS = 60_000
const USAGE_ERR_TTL_MS = 5_000
async function cachedQueryUsage(token, account) {
  // 账号标识为空时退回 token 指纹：不然所有无名账号共用 "" 键，
  // 互相串缓存（A 账号的额度显示在 B 账号卡片上）。
  const key = account || "tok:" + String(token ?? "").slice(-24)
  const hit = usageCache.get(key)
  if (hit && Date.now() - hit.at < (hit.ok ? USAGE_OK_TTL_MS : USAGE_ERR_TTL_MS)) {
    if (hit.ok) return hit.result
    throw hit.err
  }
  try {
    const result = await queryUsage(token, account)
    usageCache.set(key, { ok: true, result, at: Date.now() })
    if (usageCache.size > 64) usageCache.delete(usageCache.keys().next().value)
    return result
  } catch (err) {
    // expired 不缓存：刷新重试后要真读一遍，不能把过期错误钉住 5s
    if (err?.signIn !== "expired") {
      usageCache.set(key, { ok: false, err, at: Date.now() })
      if (usageCache.size > 64) usageCache.delete(usageCache.keys().next().value)
    }
    throw err
  }
}

// 领到积分后把额度缓存清掉（第十五轮）：cachedQueryUsage 的成功结果是 60s TTL，
// 不清的话「刚签到 +300」之后 GUI 仍然显示旧额度，用户看到的就是「签到没生效」
//（plugins #1030 那类「花费用量又变 0」的反面）。两个键都清：账号键 + token 指纹键。
function dropUsageCache(a) {
  const key = usageAccount(a)
  if (key) usageCache.delete(key)
  usageCache.delete("tok:" + String(a?.access ?? "").slice(-24))
}

function billKey(item) {
  return String(item?.bill_id || item?.biz_id || `${item?.created_at ?? ""}:${item?.points ?? 0}:${item?.event_name ?? ""}`)
}

function isCheckinGrantBill(item, today) {
  const pts = Math.floor(Number(item?.points) || 0)
  if (pts <= 0) return false
  const createdAt = String(item?.created_at ?? "")
  if (createdAt.slice(0, 10) !== today) return false
  const biz = String(item?.biz_type ?? "")
  return !biz || biz === "daily_grant" || biz === "reward_grant"
}

// ---- 每日积分改为手动领取（上游 0.1.27 / plugins #2211、#2290）-------------
// 2026-12-09 起小浣熊不再自动发每日积分：要在客户端或网页版点「领取积分」
// 并过阿里云验证码。fork 原来无视 setting_info 的 daily_point_claim，直接
// 报「今日已签到」——是假签到（审计 BUG-I）。
// 第十三轮起验证码由插件自动过（scripts/claim-captcha.mjs），失败才降级成
// 「提示 + 用量卡片上的打开网页版按钮」。
// 第十二轮实测（2026-12-11，真号）：每日领取在服务端强校验租户令牌，但不校验操作者是谁——
//   prepare → 200 {claim_token, points:300}
//   claim 只带 claim_token / captcha_param:"" → 400 100000
//   claim 带 captcha_param:"dummy"            → 400 1000201 captcha_invalid「验证失败，请重新验证」
// 桌面端没有另一条免验证的领取接口（/desktop/v1/points/{daily-claim,checkin,setting_info} 全 404）。
// 但网页端那条路能走通：真实有头 Chromium + CDP 真实输入过「拖到最右边」滑块，拿到
// captchaVerifyParam 后带 claim_token 提交即可（实测服务端接受，见 docs/claim-captcha.md）。
// 所以自动领取交给随包发布的 scripts/claim-captcha.mjs；它失败时降级为人工提示。
const CLAIM_PAGE = "https://xiaohuanxiong.com/work/home"
const SELF_DIR = dirname(fileURLToPath(import.meta.url))
const CLAIM_SCRIPT = join(SELF_DIR, "scripts", "claim-captcha.mjs")

function claimRuntimeNode() {
  const env = process.env.RACCOON_NODE
  if (env && existsSync(env)) return env
  // 宿主可能把自己的可执行文件当 process.execPath，那就退回 PATH 里的 node
  const exe = process.execPath || ""
  return /node(\.exe)?$/i.test(exe) ? exe : "node"
}

// 从混合输出里取最后一个完整 JSON 对象。
// 第十三轮实测：脚本的日志行里也会出现 "{"（例如打印对象摘要），原来的
// /\{[\s\S]*\}\s*$/ 会从**第一个** { 贪婪匹到末尾，整段 JSON.parse 失败 →
// detail=null → 明明领到了却报「脚本失败」。改成从尾部做括号配平。
function lastJsonObject(text) {
  const s = String(text || "")
  // 第二十七轮：旧代码从最后一个 } 反向扫描找配对 {，但反向的字符串/转义
  // 判定是坏的——串值里含奇数个转义引号（如 {"reason":"said \"hi"}）时，
  // 反向把 \" 当成串边界，inStr 错位，配对 { 找不到 → 返回 null。领取脚本
  // 明明成功了，结果却被当「脚本失败/超时无结果」丢掉。改正向扫描：转义
  // 处理天然正确，记录每个顶层 {…} 候选，返回最后一个能解析的。
  let last = null
  let depth = 0
  let inStr = false
  let esc = false
  let start = -1
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    // 合法 JSON 字符串不含裸换行：遇裸换行重置串状态，日志行里的 stray
    // 引号就不会吞掉后面的 JSON（深度跨行保留，兼容 pretty-print）。
    if (ch === "\n") { inStr = false; esc = false; continue }
    if (inStr) {
      if (esc) esc = false
      else if (ch === "\\") esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === "{") { if (depth === 0) start = i; depth++ }
    else if (ch === "}") {
      if (depth > 0 && --depth === 0 && start >= 0) {
        try { last = JSON.parse(s.slice(start, i + 1)) } catch {}
        start = -1
      }
    }
  }
  return last
}

// 超时必须杀整棵树。Windows 上 child.kill() 是 TerminateProcess，脚本里的
// exit/SIGINT 钩子**不会**执行，屏幕外的 Chrome 就变成孤儿进程并锁住用户目录
// （第十三轮实测：那是 0.4.3 之前 11 个残留目录的真正来源之一）。
function killProcessTree(pid) {
  if (!pid) return
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {})
    } else {
      process.kill(pid, "SIGKILL")
    }
  } catch {}
}

// 同一账号的自动领取必须单飞：GUI 与 chat 是两份模块副本（陷阱 #90），
// 并发两个 checkin 会各起一个屏幕外浏览器抢同一个挑战，白烧 40 秒还可能被风控。
const autoClaimState = (globalThis.__magpieRaccoonAutoClaim ??= { inflight: new Map() })

/** 跑一次自动领取。返回 {ok, detail, reason}；任何异常都收敛成失败，不抛。 */
async function autoClaimDaily(token, timeoutMs = Number(process.env.RACCOON_CLAIM_TIMEOUT_MS) || 240000, deps = {}) {
  if (process.env.RACCOON_AUTO_CLAIM === "0") return { ok: false, skipped: "RACCOON_AUTO_CLAIM=0" }
  // 测试进程里绝不真起浏览器：node --test 的孩子会带 NODE_TEST_CONTEXT
  if (process.env.NODE_TEST_CONTEXT && process.env.RACCOON_AUTO_CLAIM !== "1") return { ok: false, skipped: "测试环境" }
  if (!token) return { ok: false, skipped: "没有可用令牌" }
  if (!existsSync(CLAIM_SCRIPT)) return { ok: false, skipped: "领取脚本未随包发布" }
  const key = String(token).slice(-24)
  const running = autoClaimState.inflight.get(key)
  if (running) return await running
  const p = runAutoClaim(token, timeoutMs, deps).finally(() => autoClaimState.inflight.delete(key))
  autoClaimState.inflight.set(key, p)
  return await p
}

async function runAutoClaim(token, timeoutMs, deps) {
  const spawnImpl = deps.spawn || spawn
  const killImpl = deps.killTree || killProcessTree
  return await new Promise((resolve) => {
    let child
    try {
      child = spawnImpl(claimRuntimeNode(), [CLAIM_SCRIPT], {
        env: { ...process.env, RC_ACCESS_TOKEN: token },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      })
    } catch (e) {
      resolve({ ok: false, reason: String(e?.message || e) })
      return
    }
    let out = ""
    let settled = false
    let timer = null
    const done = (v) => { if (!settled) { settled = true; if (timer) clearTimeout(timer); resolve(v) } }
    timer = setTimeout(() => {
      killImpl(child?.pid)
      // 万一脚本在被杀前已经把结果打出来了，别把成功当失败
      const detail = lastJsonObject(out)
      done(detail
        ? { ok: !!detail.ok, code: 0, detail, reason: `超时 ${Math.round(timeoutMs / 1000)}s（但已拿到结果）` }
        : { ok: false, reason: `超时 ${Math.round(timeoutMs / 1000)}s` })
    }, timeoutMs)
    child.stdout?.on("data", (d) => { out += d })
    child.stderr?.on("data", (d) => { out += d })
    child.on("error", (e) => done({ ok: false, reason: String(e?.message || e) }))
    child.on("close", (code) => {
      const detail = lastJsonObject(out)
      const c = detail?.claim?.claim
      const reason = detail?.reason || (c ? `${c.biz || c.code}：${c.details || c.message || ""}` : "") || (code === 0 ? "" : "脚本失败")
      done({ ok: code === 0 && !!detail?.ok, code, detail, reason })
    })
  })
}

// 文案不能撒谎：0.4.4 的预检在「今日已领」时 0.2 秒返回 ok:true，但那一刻**一个领取
// 请求都没提交**。旧代码一律写「自动领取成功 +300」，是假陈述。只有拿到 code 0 的响应
// 才算真领取；预检短路单独说一句。
function autoClaimNote(autoClaim, claim) {
  if (!autoClaim) return ""
  if (!autoClaim.ok) {
    if (autoClaim.skipped) return ""
    return claim === "claimable" ? `自动领取未成（${autoClaim.reason || "未知原因"}）` : ""
  }
  const c = autoClaim?.detail?.claim || {}
  // 业务码有 number/string 两种形态（ENVELOPE_SUCCESS_CODES 同源问题）：
  // "0"（字符串）也是真领取，别把成功说成「完成（…）」。第二十一轮：成功判据
  // 对齐信封成功集（0/"0"/200/"200"），旧判据 Number(code)===0 漏掉 200 形态。
  const real = !!c.claim && (ENVELOPE_SUCCESS_CODES.has(String(c.claim.code ?? "").trim()) || c.claim.biz === "OK")
  if (real) return "自动领取成功"
  if (c.claimed) return "预检确认今日已领取（未重复提交）"
  return `自动领取完成${c.skip ? `（${c.skip}）` : ""}`
}

// 厂商说 claimed 但当日账单没有 daily_grant 时不能报「已领取」——那是 BUG-I 式假签到。
// 单提出来是为了能离线测（第十四轮：这条分支以前是死代码，永远走不到）。
function claimedOutcome(hasDailyBill, autoNote) {
  const note = String(autoNote || "")
  if (hasDailyBill) {
    if (!note) return { outcome: "done", message: "今日每日积分已领取" }
    // 预检短路的 note 本身已经说了「已领取」，再套括号就成了
    // 「已领取（预检确认今日已领取（未重复提交））」——嵌套又重复。
    return {
      outcome: "done",
      message: note.includes("已领取") ? `今日每日积分：${note}` : `今日每日积分已领取（${note}）`,
    }
  }
  return {
    outcome: "inactive",
    message: note
      ? `${note}，但收入账单里还没有今天的 daily_grant（等入账后再看）`
      : "厂商标记今日已领取，但收入账单里还没有今天的 daily_grant（等入账后再看）",
    until: new Date(Date.now() + CHECKIN_RECHECK_MS).toISOString(),
  }
}

// 账单读不到时的签到结论收敛成纯函数（能离线测）。第十七轮：claim==="claimed"
// 原来只凭 setting_info 就报「今日每日积分已领取」——与 #209 修掉的「先信状态
// 后看账单」同源：账单读不到就没有入账证据，不断言「已领取」，给重查时间。
function billsReadFailedOutcome(claim, onboardingPts, hint, errText) {
  if (onboardingPts > 0) {
    return { outcome: "claimed", credit: onboardingPts, message: `桌面端首次登录奖励 +${onboardingPts}` + (claim === "claimable" ? `；${hint}` : "") }
  }
  if (claim === "claimable") return { outcome: "captcha", message: hint }
  if (claim === "claimed") {
    return {
      outcome: "inactive",
      message: "厂商标记今日已领取，但积分账单暂时读不到，无法确认 daily_grant 是否入账（稍后再看）",
      until: new Date(Date.now() + CHECKIN_RECHECK_MS).toISOString(),
    }
  }
  return { outcome: "failed", message: `读不到积分账单，无法确认今日是否已签到：${errText}` }
}

function claimHint(points = 0) {
  const amount = points > 0 ? `今日 ${points} 分` : "今日"
  return `${amount}每日积分还没领：厂商服务端强制校验滑块，没有真实验证令牌的领取请求会被直接拒绝（1000201）。自动领取没成（多半是本机没有 Chrome/Edge，或被风控拦了），请今天 24:00 前打开 ${CLAIM_PAGE} →「资源用量 › 积分明细」点「每日积分领取」，拖一次滑块即到账。`
}
const DAILY_CLAIM_HINT = claimHint(0)
const CLAIM_ACTION = {
  id: "daily-claim",
  label: "Claim daily credits",
  labels: { zh: "领取每日积分", "zh-TW": "領取每日積分", ja: "デイリーポイントを受け取る", de: "Tagespunkte abholen" },
}
const CLAIM_OPENED = {
  message:
    "Raccoon's web app is open in your browser. Signed in there as this account, press 「领取积分」 on the daily credits card, or 「每日积分领取」 under 「资源用量 › 积分明细」.",
  messages: {
    zh: "已在浏览器打开小浣熊网页版。确认登录的是这个账号，在每日积分卡片上点「领取积分」，或到「资源用量 › 积分明细」点「每日积分领取」，按提示完成滑块安全验证即到账。",
    "zh-TW": "已在瀏覽器打開小浣熊網頁版。確認登入的是這個帳號，在每日積分卡片上點「领取积分」，或到「资源用量 › 积分明细」點「每日积分领取」，按提示完成滑塊安全驗證即到帳。",
    ja: "ブラウザで小浣熊のウェブ版を開きました。このアカウントでログインしていることを確かめて、デイリーポイントのカードの「领取积分」か、「资源用量 › 积分明细」の「每日积分领取」を押し、スライダー認証を完了すると付与されます。",
    de: "Raccoons Web-App ist im Browser geöffnet. Dort mit diesem Konto angemeldet, drücke 「领取积分」 auf der Karte der Tagespunkte oder 「每日积分领取」 unter 「资源用量 › 积分明细」 und schließe die Schieberegler-Prüfung ab; danach werden die Punkte gutgeschrieben.",
  },
}
const CHECKIN_RECHECK_MS = 30 * 60_000

// 挂 globalThis（陷阱 #90）：同进程多份模块共享领取状态与桌面首登去重。
const claimState = (globalThis.__magpieRaccoonClaim ??= { waiting: new Map(), settled: new Set() })
const claimWaiting = claimState.waiting
const claimWaitFile = () => join(dirname(topBalanceFile()), "raccoon-daily-claim.json")

function readClaimWaits() {
  try {
    const raw = JSON.parse(readFileSync(claimWaitFile(), "utf8"))
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  } catch {
    return {}
  }
}

function claimWaitsToday(account) {
  if (!account) return false
  // 第十八轮：磁盘始终权威。旧实现只在首次 miss 时读盘，之后永不刷新：
  // 另一宿主进程写入/清除今日待领时，本进程卡片按钮永远不出现/不消失。
  // usage 有 60s 缓存，这里至多每账号每分钟读一次小文件，代价可忽略。
  const disk = readClaimWaits()[account]
  const day = typeof disk === "string" ? disk : ""
  claimWaiting.set(account, day)
  return day === beijingTodayKey()
}

function setClaimWait(account, day) {
  if (!account) return
  claimWaiting.set(account, day)
  try {
    const file = claimWaitFile()
    const all = readClaimWaits()
    if ((all[account] ?? "") === day) return
    if (day) all[account] = day
    else delete all[account]
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(all))
    renameSync(tmp, file)
  } catch {}
}

function dailyClaimInfo(info) {
  const c = info?.daily_point_claim
  if (!c || typeof c !== "object" || c.enabled !== true) return { status: "", points: 0 }
  const status = c.status === "claimable" || c.status === "claimed" ? c.status : ""
  const points = Math.floor(Number(c.points) || 0)
  return { status, points: points > 0 ? points : 0 }
}

function dailyClaimOf(info) {
  return dailyClaimInfo(info).status
}

async function grantBillsToday(token, today) {
  const bills = await allBills(token)
  if (!Array.isArray(bills?.items)) throw new Error("积分账单没有 items")
  return bills.items.filter((x) => isCheckinGrantBill(x, today))
}

const desktopOnboardingSettled = claimState.settled

// 第二十一轮：把「新增发放」结算提成纯函数（能离线测）。onboarding 双计守卫
// 要看今日账单里有没有任何 reward_grant（after.some），而不是只看「新增」的
// reward_grant：奖励账单早在 beforeKeys 里（今日已结算但 settled 标志没落盘，
// alreadySettled=false 又跑了一遍 claimDesktopOnboardingGrant）时，旧判据
// hasNewRewardBill=false 会把 onboardingPts 再加一遍，假报「+N」。beforeKeys
// 缺失（前快照失败）时旧代码同样恒 false，守卫一并失效。
function settleNewGrants(beforeKeys, after, onboardingPts) {
  let newlyGranted = 0
  const names = []
  const list = Array.isArray(after) ? after : []
  if (beforeKeys) {
    for (const item of list) {
      if (beforeKeys.has(billKey(item))) continue
      newlyGranted += Math.floor(Number(item?.points) || 0)
      const ev = String(item?.event_name || "积分发放")
      if (!names.includes(ev)) names.push(ev)
    }
  }
  const hasRewardBill = list.some((item) => String(item?.biz_type ?? "") === "reward_grant")
  if (onboardingPts > 0 && !hasRewardBill) {
    newlyGranted += onboardingPts
    if (!names.includes("桌面端首次登录奖励")) names.push("桌面端首次登录奖励")
  }
  return { newlyGranted, names }
}

async function performCheckIn(a, save) {
  const token = a.access
  const today = beijingTodayKey()

  // 调用前的今日发放账单快照：第二次签到报「已签到」而不是又报「已领取」。
  let beforeKeys = null
  try {
    beforeKeys = new Set((await grantBillsToday(token, today)).map(billKey))
  } catch {}

  // setting_info 的 daily_point_claim 决定今日积分要不要领取
  // （2026-12-09 起厂商改为手动 + 验证码；验证码由 scripts/claim-captcha.mjs 自动过，
  //  失败才降级成人工提示——见下面 autoClaim）。
  let claim = ""
  let claimPoints = 0
  try {
    const cinfo = dailyClaimInfo(
      await apiGetJson("/api/web/office/v3/setting_info", token, {
        ...desktopHeaders(),
        "X-Raccoon-Language": "zh",
      }),
    )
    claim = cinfo.status
    claimPoints = cinfo.points
  } catch (e) {
    if (e?.signIn === "expired") throw e
  }

  // 今日积分可领 → 先试自动领取（真浏览器过滑块）。领到了就把状态改成 claimed，
  // 领不到就保留原样，由下面的 hint 说明人工怎么补。
  let autoClaim = null
  if (claim === "claimable") {
    try {
      autoClaim = await autoClaimDaily(token)
    } catch (e) {
      autoClaim = { ok: false, reason: String(e?.message || e) }
    }
    if (autoClaim?.ok) {
      try {
        const after = dailyClaimInfo(
          await apiGetJson("/api/web/office/v3/setting_info", token, {
            ...desktopHeaders(),
            "X-Raccoon-Language": "zh",
          }),
        )
        if (after.status === "claimed") claim = "claimed"
        if (after.points > 0) claimPoints = after.points
      } catch {}
    }
  }
  setClaimWait(usageAccount(a), claim === "claimable" ? today : "")
  // 说清「今天几分待领」，别只给一句「需要验证码」
  const hint = claim === "claimable" ? claimHint(claimPoints) : ""
  const autoNote = autoClaimNote(autoClaim, claim)

  let onboardingPts = 0
  const accountKey = a?.uid || a?.accountId || a?.access
  const alreadySettled = a?.onboardingSettled || (a?.source === "desktop" && desktopOnboardingSettled.has(accountKey))
  if (!alreadySettled) {
    const grant = await claimDesktopOnboardingGrant(token)
    onboardingPts = grant.points
    if (grant.settled) {
      if (a?.source === "desktop") desktopOnboardingSettled.add(accountKey)
      else if (save) await save({ ...a, onboardingSettled: true }).catch(() => {})
    }
  }

  let after
  try {
    after = await grantBillsToday(token, today)
  } catch (e) {
    if (isExpiredError(e)) throw e
    return billsReadFailedOutcome(claim, onboardingPts, hint, e?.message ?? String(e))
  }

  const { newlyGranted, names } = settleNewGrants(beforeKeys, after, onboardingPts)

  if (newlyGranted > 0) {
    return {
      outcome: "claimed",
      credit: newlyGranted,
      message: `${names.join(" + ") || "今日积分"} +${newlyGranted}` + (claim === "claimable" ? `；${hint}` : ""),
    }
  }
  // 修复 BUG-I：厂商说要人工领取，就报「待领取 + 去哪领」，绝不假报「今日已签到」
  if (claim === "claimable") {
    return { outcome: "captcha", message: autoNote ? `${autoNote}；${hint}` : hint }
  }
  // 先看账单再信 setting：claim === "claimed" 时旧代码直接 return，下面那条
  // after.some(daily_grant) 永远走不到（死代码）。厂商把状态置成 claimed 而当日
  // daily_grant 还没入账时，报「今日每日积分已领取」就是 BUG-I 的翻版（假签到）。
  const hasDailyBill = after.some((item) => String(item?.biz_type ?? "") === "daily_grant")
  if (claim === "claimed") {
    return claimedOutcome(hasDailyBill, autoNote)
  }
  if (hasDailyBill) {
    return { outcome: "done", message: "今日已签到" }
  }
  return {
    outcome: "inactive",
    message: "今日每日积分未入账：收入账单里还没有今天的每日发放（daily_grant）",
    until: new Date(Date.now() + CHECKIN_RECHECK_MS).toISOString(),
  }
}

// ---- Sign-in flows ----------------------------------------------------------

function buildAuthorizeUrl(state) {
  const u = new URL("/code/authorize", mainOrigin())
  u.searchParams.set("login_source", "desktop")
  u.searchParams.set("appname", "办公小浣熊客户端")
  u.searchParams.set("state", state)
  return u.toString()
}

function parseCallbackInput(raw, expectedState) {
  const text = String(raw ?? "").trim()
  if (!text) throw new Error("请输入回调链接或 Token")
  if (text.startsWith("{")) {
    const obj = JSON.parse(text)
    const access = stripBearer(obj?.access_token ?? obj?.accessToken)
    const refresh = stripBearer(obj?.refresh_token ?? obj?.refreshToken)
    if (!access) throw new Error("JSON 中缺少 access_token")
    // 第二十五轮：直接令牌也要是真 JWT。旧代码只查非空，垃圾串（如 "a.b.c"）
    // 被当 access_token 收下 → toSuccessAuth 解不出 uid/expiry → 僵尸座位
    // （显示已登录但每个请求 401）。decodeJwtClaims 解不出就拒。
    if (!decodeJwtClaims(access)) throw new Error("access_token 不是合法的 JWT，请粘贴完整的登录令牌")
    return { direct: { access, refresh } }
  }
  if (text.split(".").length === 3 && !text.includes("://")) {
    const access = stripBearer(text)
    if (!decodeJwtClaims(access)) throw new Error("Token 不是合法的 JWT，请粘贴完整的 access_token")
    return { direct: { access, refresh: "" } }
  }
  let u
  try {
    u = new URL(text)
  } catch {
    throw new Error("无效的回调链接或 Token 格式")
  }
  const code = (u.searchParams.get("code") || "").trim()
  const state = (u.searchParams.get("state") || "").trim()
  if (!code) throw new Error("回调链接中缺少授权码 code")
  // 第十九轮：expectedState 存在时 state 必须精确匹配，缺 state 也要拒。
  // 旧判据 `expectedState && state && state !== expectedState` 在回调不带
  // state 时整条短路放行——一条 foreign/陈旧 `?code=…`（无 state）就被接受
  // 并换取凭证，state 绑定本次登录的意义落空（浏览器 loopback 那条路早已
  // 严格要求 state，手动粘贴这条对齐它）。
  if (expectedState) {
    if (!state) throw new Error("回调链接缺少 state，请使用本次打开页面产生的完整回调链接")
    if (state !== expectedState) throw new Error("回调链接 state 不匹配，请使用本次打开页面产生的回调链接")
  }
  return { code }
}

async function exchangeAuthCode(code) {
  const res = await fetch(`${authBase()}/login_with_authorization_code`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ authorization_code: code }),
    signal: AbortSignal.timeout(30_000),
  })
  const payload = await res.json().catch(() => ({}))
  if (Number(payload?.code) === 200035) {
    throw new Error("授权码已失效，请重新发起网页登录")
  }
  const data = payload?.data ?? {}
  const access = stripBearer(data?.access_token)
  const refresh = stripBearer(data?.refresh_token)
  if (!res.ok || !access || !refresh) {
    throw new Error(vendorErrorText(payload, `换取凭证失败 (HTTP ${res.status})`))
  }
  return { access, refresh }
}

async function toSuccessAuth(access, refresh, extra = {}) {
  const claims = decodeJwtClaims(access)
  const uid = extractUserId(claims)
  const name = extractDisplayName(claims)
  const expires = jwtExpiryMs(access)
  const phone = await accountPhoneOf(access)
  return {
    access,
    refresh: refresh || "",
    expires,
    // accountId is the account's identity in magpie (its user-set name, proxy,
    // model picks and a gateway key's list hang off it), so it stays what main
    // computes; the phone is a separate field (`phone`, `cardName`) that usage
    // shows as the card's name.
    accountId: name || (uid ? `Raccoon-${uid}` : PROVIDER_NAME),
    ...(phone ? { phone, cardName: phone } : {}),
    uid: uid || "",
    ...(name ? { name } : {}),
    ...extra,
    // type 必须最后写（陷阱 #89）：extra 里若带 type:"oauth" 会覆盖 success，
    // 宿主拿到 oauth 不认登录成功。
    type: "success",
  }
}

async function browserSignIn(timeoutMs = 10 * 60 * 1000) {
  // The current authorize page accepts desktop loopback callbacks only with
  // a 64-character hex state and a 127.0.0.1 /auth/callback URL.
  const state = randomBytes(32).toString("hex")
  const url = new URL(buildAuthorizeUrl(state))
  url.searchParams.set("desktop_callback", "loopback")
  let complete, timer, origin, received = false, settled = false
  const done = new Promise((resolve) => { complete = resolve })
  const finish = (result) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    complete(result)
    server.close()
    server.closeIdleConnections?.()
  }
  const server = createServer(async (req, res) => {
    const reply = (status, text) => {
      res.writeHead(status, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'",
      })
      res.end(text)
    }
    const url = new URL(req.url || "/", "http://127.0.0.1")
    if (req.headers.host !== origin || url.pathname !== "/auth/callback") return reply(404, "Not found")
    if (req.method !== "GET") return reply(405, "Method not allowed")
    const q = url.searchParams
    if (q.getAll("state").length !== 1 || q.get("state") !== state) return reply(400, "回调不属于本次登录，请回到原授权页重试。")
    if (settled || received) return reply(409, "本次回调已经处理，请回到 Magpie 查看结果。")
    if (q.get("error")) {
      reply(400, "登录未获授权，请回到 Magpie 重新登录。")
      finish({ type: "failed", error: "商汤小浣熊授权被拒绝，请重新登录" })
      return
    }
    const code = q.get("code") || ""
    if (q.getAll("code").length !== 1 || !code || code.length > 4096) return reply(400, "回调缺少有效授权码，请回到原授权页重试。")
    received = true
    try {
      const tokens = await exchangeAuthCode(code)
      if (settled) return reply(408, "登录已超时，请回到 Magpie 重新登录。")
      reply(200, "商汤小浣熊登录成功，可以关闭此页并返回 Magpie。")
      finish(await toSuccessAuth(tokens.access, tokens.refresh))
    } catch (e) {
      reply(502, "登录未完成，请返回 Magpie 查看错误并重新登录。")
      finish({ type: "failed", error: e?.message ?? String(e) })
    }
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  origin = `127.0.0.1:${server.address().port}`
  url.searchParams.set("redirect", `http://${origin}/auth/callback`)
  timer = setTimeout(() => finish({ type: "failed", error: "商汤小浣熊登录超时，请重新登录" }), timeoutMs)
  timer.unref?.()
  return {
    url: url.toString(),
    instructions: "在浏览器完成商汤小浣熊登录并确认授权后，会自动返回此处；无需填写短信验证码或复制网页地址。",
    method: "auto",
    async callback() { return await done },
  }
}

function manualSignIn() {
  const state = randomUUID()
  const url = buildAuthorizeUrl(state)
  return {
    url,
    instructions:
      "在浏览器完成商汤小浣熊登录后，复制地址栏或弹窗跳转的 office-raccoon://auth/callback?code=... 链接粘贴到下方（也支持直接粘贴 JWT access_token）：",
    method: "code",
    async callback(input) {
      try {
        const parsed = parseCallbackInput(input, state)
        const tokens = parsed.direct ? parsed.direct : await exchangeAuthCode(parsed.code)
        return await toSuccessAuth(tokens.access, tokens.refresh)
      } catch (e) {
        return { type: "failed", error: e?.message ?? String(e) }
      }
    },
  }
}

function desktopSignIn() {
  return {
    url: "",
    instructions: "直接复用本机商汤小浣熊客户端的实时登录态（只读，不写入桌面端文件）。",
    method: "auto",
    async callback() {
      // A new seat takes the account the app holds now, and its token, and
      // keeps them on its own record: the app is signed in to one account at
      // a time and drops the previous one's token as soon as it rotates off
      // disk. Only the app's own account is offered here, so a seat is never
      // quietly handed some other account's credentials.
      const d = readDesktopAuth()
      if (!d) {
        return {
          type: "failed",
          error: `未检测到本机商汤小浣熊登录态（已查找 ${desktopAuthCandidates().join("、")}）`,
        }
      }
      if (isStale(d, EARLY_MS)) {
        return { type: "failed", error: "商汤小浣熊桌面端登录态已过期，请先打开商汤小浣熊客户端重新登录" }
      }
      // the app's own token reads the phone too, so a seat added here is named
      // like one signed in through the browser
      const phone = await accountPhoneOf(d.access)
      return {
        type: "success",
        access: d.access,
        refresh: "",
        expires: d.expires,
        source: "desktop",
        accountId: d.name || PROVIDER_NAME,
        ...(phone ? { phone, cardName: phone } : {}),
        uid: d.uid || "",
      }
    },
  }
}

// ---- conversation identity --------------------------------------------------
//
// Raccoon's own desktop client names every chat request by its conversation and
// its turn: X-RACCOON-Session-ID stays the same across a conversation, and
// X-RACCOON-Turn-ID is new for each message the user sends. The session comes
// from the host through the chat.headers hook (magpie and OpenCode 1.x) or a
// session header magpie already sends; when the host names none, it is derived
// from the account and the conversation's first user message, which later turns
// repeat.

const RACCOON_SESSION_HEADER = "x-magpie-raccoon-session"
const INBOUND_SESSION_HEADERS = [
  RACCOON_SESSION_HEADER,
  "x-magpie-session",
  "x-opencode-session",
  "x-session-id",
  "session_id",
  "session-id",
  "x-session-affinity",
  "x-conversation-id",
]

// uuidish is a version 4 UUID made of a hash's first 16 bytes, the shape the
// desktop client's ids have.
function uuidish(seed) {
  const b = Buffer.from(createHash("sha256").update(seed).digest().subarray(0, 16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = b.toString("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

function textOfContent(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("")
}

function sessionFromHeaders(headers) {
  try {
    const h = new Headers(headers ?? {})
    for (const name of INBOUND_SESSION_HEADERS) {
      const value = String(h.get(name) ?? "").trim()
      // magpie's synthetic session (a hash of the first user message) names no
      // conversation: it is skipped, as the built-in clients skip it.
      if (value && !/^magpie-[0-9a-f]{24}$/.test(value)) return value.slice(0, 128)
    }
  } catch {}
  return ""
}

function firstUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  return textOfContent(messages.find((message) => message?.role === "user")?.content).trim()
}

// sessionFor is the conversation id one request goes out under: the session the
// host names, or, when it names none, one derived from the account and the
// conversation's first user message so every turn of that conversation reuses
// the same id.
function sessionFor(headers, body, account) {
  const host = sessionFromHeaders(headers)
  if (host) return host
  const stamp = conversationStamp(body, account)
  return stamp ? derivedSessionOf(stamp) : ""
}

// derivedSessionOf names a conversation the host gave no session for, in the
// plain UUID shape the desktop client's fallback session id has.
function derivedSessionOf(stamp) {
  return uuidish(`raccoon-session|${stamp}`)
}

// conversationStamp is what a conversation's session id is derived from when
// the host names none: the account and the first user message every later turn
// repeats.
function conversationStamp(body, account) {
  const first = firstUserText(body)
  if (!account || !first) return ""
  return `${account}\0${first}`
}

// turnOf is the message a request answers: the user messages count, so the
// tool-call steps of one turn share an id and the next message the user sends
// gets a new one. The shape is the desktop client's fallback,
// <session>-turn-<n>, used when the host sends no turn id.
function turnOf(session, body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const users = messages.filter((message) => message?.role === "user")
  if (!users.length) return ""
  return `${session}-turn-${users.length}`
}

// ---- Plugin export ----------------------------------------------------------

export const RaccoonAuthPlugin = async ({ client, magpie } = {}) => {
  // 请求体无损去重默认开；显式关闭（magpie 插件选项 body_dedupe=false）才不做。
  const dedupeOn = () => {
    try { return magpie?.option?.(PROVIDER_ID, "body_dedupe") !== false } catch { return true }
  }
  const saveAuth = async (next) => {
    try {
      await client?.auth?.set?.({ path: { id: PROVIDER_ID }, body: next })
    } catch {}
  }

  return {
    // the conversation a request belongs to, for the loader's fetch to name
    // its session and turn with
    "chat.headers": async (input, output) => {
      const id = input?.model?.providerID ?? input?.provider?.info?.id
      if (id !== PROVIDER_ID || !input?.sessionID || !output?.headers) return
      const session = String(input.sessionID).trim()
      if (!session || /^magpie-[0-9a-f]{24}$/.test(session)) return
      output.headers[RACCOON_SESSION_HEADER] = session.slice(0, 128)
    },
    config: async (config) => {
      config.provider ??= {}
      const was = config.provider[PROVIDER_ID] ?? {}
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: NPM,
        api: llmBase(),
        ...was,
        models: { ...configModels(), ...(was.models ?? {}) },
      }
    },
    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth } = {}) {
        try {
          let token = ""
          if (auth?.type === "oauth" && (auth.access || auth.source === "desktop")) {
            const { a } = await currentAuth(client, auth)
            token = a.access
          }
          const ms = await fetchLiveModels(token)
          if (!ms.length) return fellBack(provider.models)
          return Object.fromEntries(ms.map((m) => [m.id, runtimeModel(provider, m)]))
        } catch {
          // the defaults aren't this account's list: magpie keeps the one
          // it read last, or takes the account to serve every model
          return fellBack(provider.models)
        }
      },
    },
    auth: {
      provider: PROVIDER_ID,
      refreshLead: LEAD_MS,
      options: [
        {
          key: "body_dedupe",
          label: "请求体无损去重",
          description: "（默认开）只折叠逐字节相同的重复消息（相邻重复 / 重复 system / 整段重复粘贴），删的是纯重复、不丢信息。小浣熊按输入 token 计积分，重复部分不再重复扣费。",
          default: true,
        },
      ],
      async refresh(auth) {
        if (auth?.type !== "oauth" || !auth.access || auth.source === "desktop") return undefined
        if (!auth.refresh) return undefined
        // 续期失败 ≠ 账号坏（skill A5/A6）：只有终局 expired 才抛给宿主；
        // 429/5xx/网络抖动保留旧 token 返 undefined，宿主下次 lead 再试。
        // 原来裸抛瞬态错误，宿主可能据此停续期甚至误判账号状态。
        let a, didRenew
        try {
          ;({ a, didRenew } = await currentAuth(client, auth, true))
        } catch (e) {
          if (e?.signIn === "expired") throw e
          return undefined
        }
        if (!didRenew) return undefined
        // An account stored by an older version was named by `Raccoon-pu-…`;
        // its renewal is where the phone can still be read and put on the card.
        const phone = await accountPhoneOf(a.access)
        return {
          access: a.access,
          refresh: a.refresh,
          expires: a.expires,
          ...(a.uid ? { uid: a.uid } : {}),
          ...(a.name ? { name: a.name } : {}),
          ...(phone ? { phone, cardName: phone } : {}),
        }
      },
      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "oauth") return {}
        return {
          baseURL: llmBase(),
          apiKey: "raccoon",
          async fetch(input, init = {}) {
            const req = input instanceof Request ? input : null
            let bodyText = init?.body
            if (bodyText === undefined && req) {
              // body 已被读过的 Request 再 clone() 会抛 TypeError；按「没有
              // body」处理，别让一个畸形入参把整个请求打成异常。
              try {
                bodyText = await req.clone().text()
              } catch {
                bodyText = undefined
              }
            }
            let parsedBody = null
            try {
              parsedBody = typeof bodyText === "string" ? JSON.parse(bodyText) : null
            } catch {}
            const requestedModel = typeof parsedBody?.model === "string" ? parsedBody.model : ""
            const wantsStream = parsedBody?.stream === true

            let a
            let didRenew = false
            try {
              ;({ a, didRenew } = await currentAuth(client, await getAuth()))
            } catch (e) {
              const expired = e?.signIn === "expired"
              return new Response(
                JSON.stringify({
                  error: {
                    message: e?.message ?? String(e),
                    type: expired ? "authentication_error" : "api_error",
                  },
                }),
                {
                  status: expired ? 401 : 502,
                  headers: {
                    "Content-Type": "application/json",
                    "X-Magpie-Sign-In": expired ? "expired" : "kept",
                  },
                },
              )
            }
            // The levels a model takes come from the catalog. Warm it here, and
            // again when the base URL changed, so a request that arrives before
            // any model listing still gets levelled.
            await warmCatalog(a.access)
            const thinking = thinkingOf(requestedModel)
            if (thinking) {
              const levelled = applyThinkingLevel(bodyText, thinking)
              if (levelled) bodyText = levelled
            }
            // 无损瘦身：只折叠逐字节相同的重复消息（不丢信息），
            // 按输入 token 计费下省掉「同一份内容发了多遍」的量。
            if (dedupeOn()) {
              const slimmed = slimChatBody(bodyText)
              if (slimmed !== null) bodyText = slimmed
            }

            const sendOnce = (cred, attempt = 0) => {
              // 会话 id 从入站头读（宿主/agent 可能给了），但出网头只发桌面客户端
              // 自己那组：入站的 User-Agent / X-Forwarded-For / X-Magpie-* 一律不带。
              // 审计 BUG-G：非官方客户端头正是 200109 限制的触发条件之一。
              const inbound = new Headers(init?.headers ?? req?.headers)
              const session = sessionFor(inbound, parsedBody, cred?.uid || cred?.accountId || "")
              const headers = new Headers(clientChatHeaders())
              // 流式请求要按 SSE 协商：客户端头模板是 application/json，
              // 不覆盖的话上游看到的是「非流式」，按 Accept 决策的网关会
              // 直接回一坨 JSON（审计 BUG-G）。
              if (wantsStream) headers.set("Accept", "text/event-stream")
              headers.set("Authorization", "Bearer " + cred.access)
              headers.set("X-RACCOON-Call-Kind", "session_turn")
              if (attempt > 0) headers.set("X-RACCOON-Retry-Attempt", String(attempt))
              if (session) {
                headers.set("X-RACCOON-Session-ID", session)
                const turn = turnOf(session, parsedBody)
                if (turn) headers.set("X-RACCOON-Turn-ID", turn)
              }
              // 显式 chat 超时优先；否则非流式吃 600s 兜底（流式由
              // idle+total 看门狗管，不加请求级计时器）。
              const timeoutMs = chatTimeoutMs() || (!wantsStream ? nonStreamTimeoutMs() : 0)
              const signal = init?.signal ?? req?.signal
              const timed =
                timeoutMs > 0 && !signal
                  ? AbortSignal.timeout(timeoutMs)
                  : timeoutMs > 0 && signal
                    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
                    : signal
              return fetch(req ? req.url : input, {
                ...init,
                method: init?.method ?? req?.method ?? "POST",
                headers,
                body: bodyText,
                signal: timed,
              })
            }

            // ---- 解限流链路（参考 cat-clash/1111 / magpie-marvis 0.9.0）----
            // pacing 节流 → 熔断闸 → 出网 → 401 刷新重试 → 429/5xx 退避重试
            // → 归一 429 Retry-After → 空 body 错误补文案。
            const accountKey = a?.uid || a?.accountId || "raccoon"
            const maxRetries = retryMax()
            let res = null
            let attempt = 0
            let retried429 = 0
            // 刷新尝试过但因瞬态原因失败（429/5xx/网络）：不能据此判账号失效。
            // 否则有效凭据的用户被踢去重新登录，且宿主标 expired 后会停止续期
            //（与 auth.refresh 的「只有终局 expired 才抛」同一条 skill A5/A6）。
            let refreshTransient = false
            // 循环外留用：出循环后算 signInState 要用（同 signInNow 的判据）
            let authDead = false

            while (true) {
              const breaker = breakerCheck(accountKey)
              if (!breaker.allowed) {
                const secs = Math.max(1, Math.ceil(breaker.retryAfterMs / 1000))
                res = busyResponse(429, `商汤小浣熊请求过于频繁，已本地熔断，请 ${secs}s 后重试`, {
                  "Retry-After": String(secs),
                  "X-Magpie-Rate-Limit-Local": "breaker",
                })
                break
              }

              await pacingGate(accountKey)

              try {
                res = await sendOnce(a, attempt)
              } catch (e) {
                // 用户/宿主取消：原样抛，宿主认得自己的 abort
                if (init?.signal?.aborted || req?.signal?.aborted) throw e
                // 插件侧超时（chat 超时 / 非流式兜底）：上游可能已在生成并
                // 计费，不重发（524 同规则）；合成可读 504，别让宿主收裸异常。
                if (isAbortError(e)) {
                  res = busyResponse(
                    504,
                    "商汤小浣熊上游未在时限内返回，已中断本次请求（RACCOON_NONSTREAM_TIMEOUT_MS / RACCOON_CHAT_TIMEOUT_MS 可调）",
                  )
                  break
                }
                // 网层错误（连接重置/DNS 等，响应头都没拿到）：大概率发送前失败，
                // 重发安全；但无法排除「上游已收到、响应前重置」，故只重试 netRetryMax
                // 次（默认 1，独立于 HTTP 瞬态 retryMax=3），把双计费窗口压到最小。
                if (attempt < netRetryMax()) {
                  attempt += 1
                  await sleep(backoffMs(attempt))
                  continue
                }
                throw e
              }

              // 200 + JSON 业务信封归一（code!==0 → 真实错误状态码）
              res = await normalizeEnvelope(res)

              if (res.status === 401 && a.refresh && a.source !== "desktop" && !didRenew) {
                try {
                  const retryAuth = await currentAuth(client, a, true)
                  a = retryAuth.a
                  didRenew = true
                  const again = await sendOnce(a, attempt)
                  res.body?.cancel().catch(() => {})
                  res = await normalizeEnvelope(again)
                } catch (e) {
                  if (e?.signIn !== "expired") refreshTransient = true
                }
              }

              // 账号被小浣熊临时限制（200109）：不本地重试，原样带厂商文案 +
              // Retry-After 10800，让 magpie 休息 3 小时（审计 BUG-E）。
              // 401 判 expired 的前提是「凭据没换新过」且「刷新不是因为瞬态原因
              // 失败」：新 token 仍被 401 拒绝说明问题在上游/代理；刷新撞
              // 429/5xx/断网同理。两者都不该把有效凭据的用户踢去重新登录
              //（第三轮自检 P1；第十一轮：刷新瞬态失败不再算终局）。
              authDead = res.status === 401 && !didRenew && !refreshTransient
              const signInNow = authDead ? "expired" : didRenew ? "renewed" : "kept"
              const restricted = await restrictedAnswer(res, signInNow)
              if (restricted) {
                breakerReset(accountKey)
                return restricted
              }

              const tr = classifyTransient(res.status)
              if (tr.transient && attempt < maxRetries) {
                // 流式请求体不重试：上游可能已经开始生成并计费
                if (!wantsStream) {
                  attempt += 1
                  if (res.status === 429) retried429 += 1
                  const waitMs = retryAfterMsOf(res) || backoffMs(attempt)
                  // 丢弃的响应 body 要显式取消，否则重试风暴下连接一直挂着
                  res.body?.cancel().catch(() => {})
                  await sleep(waitMs)
                  continue
                }
              }

              // 429 归一：上游没给 Retry-After 时补一个（退避时长），
              // magpie 拿它当账号休息窗口，避免立刻再撞。
              if (res.status === 429 && retryAfterMsOf(res) === 0) {
                const secs = Math.max(1, Math.ceil(backoffMs(retried429) / 1000))
                res = withHeader(res, "Retry-After", String(secs))
              }

              // 结果记账：成功清零；只有上游忙/限流（429/5xx）才进熔断计数。
              // 审计 BUG-F：400/403/404 是用户参数或模型级错误，连败 5 次会
              // 把正常账号本地熔断，第 6 个完全合法的请求被 429 拒绝。
              if (res.ok) breakerReset(accountKey)
              else if (classifyTransient(res.status).transient || res.status >= 500) breakerRecord(accountKey)

              res = await clarifyError(res, attempt)
              break
            }

            // 同 signInNow：新 token 仍 401 → kept（上游/代理问题）；刷新瞬态失败 → kept
            const signInState = authDead ? "expired" : didRenew && res.ok ? "renewed" : "kept"
            return rewriteSseModel(res, requestedModel, signInState, wantsStream)
          },
        }
      },
      async usage(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "oauth" || !(auth.access || auth.source === "desktop")) {
          return { error: "not signed in", signIn: "kept" }
        }
        // didRenew 提到 try 外：刷新成功后新 token 仍被 401 拒绝时，
        // 问题在上游/代理而不是登录态，不能标 expired 踢用户重登
        //（与 loader 的 signInState 同一规则，第三轮 P1）。
        let didRenew = false
        try {
          let a
          ;({ a, didRenew } = await currentAuth(client, auth))
          let result
          try {
            result = await cachedQueryUsage(a.access, usageAccount(a))
          } catch (e) {
            if (isExpiredError(e) && a.refresh && a.source !== "desktop") {
              const retryAuth = await currentAuth(client, a, true)
              a = retryAuth.a
              didRenew = true
              result = await cachedQueryUsage(a.access, usageAccount(a))
            } else {
              throw e
            }
          }
          return {
            ...result,
            // The card's name: the phone when the record has one, else what
            // the account is called (an older record has no phone).
            user: a.cardName || a.accountId || a.name || a.uid,
            // 今日积分要人工领取时给卡片按钮（宿主支持才给；老宿主/OpenCode 忽略）
            ...(magpie?.cardActions && claimWaitsToday(usageAccount(a)) ? { actions: [CLAIM_ACTION] } : {}),
            signIn: didRenew ? "renewed" : "kept",
          }
        } catch (e) {
          return {
            error: e?.message ?? String(e),
            signIn: e?.signIn === "expired" && !didRenew ? "expired" : "kept",
          }
        }
      },
      // 卡片按钮：只在用户点击时打开小浣熊网页版，验证码由厂商页面自己跑。
      // 插件不发 prepare / captcha / claim 任何请求。
      async action(getAuth, provider, { id } = {}) {
        if (id !== CLAIM_ACTION.id) throw new Error(`Raccoon's card has no action ${JSON.stringify(String(id))}`)
        return { url: CLAIM_PAGE, ...CLAIM_OPENED }
      },
      async checkin(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "oauth" || !(auth.access || auth.source === "desktop")) {
          return { outcome: "failed", message: "not signed in" }
        }
        // 领到分就要让下一次 usage 读到新额度（不然 60s 内还是旧数字）
        const settle = (r) => {
          if (r && (r.outcome === "claimed" || r.outcome === "done")) dropUsageCache(a)
          return r
        }
        let a = null
        try {
          ;({ a } = await currentAuth(client, auth))
          try {
            return settle(await performCheckIn(a, saveAuth))
          } catch (e) {
            if (isExpiredError(e) && a.refresh && a.source !== "desktop") {
              ;({ a } = await currentAuth(client, a, true))
              return settle(await performCheckIn(a, saveAuth))
            }
            throw e
          }
        } catch (e) {
          return checkinFailure(e)
        }
      },
      methods: [
        {
          type: "oauth",
          label: "商汤小浣熊账号 (浏览器登录 / 自动返回)",
          authorize: async () => browserSignIn(),
        },
        {
          type: "oauth",
          label: "商汤小浣熊桌面端登录态（读取本机客户端）",
          authorize: async () => desktopSignIn(),
        },
        {
          type: "oauth",
          label: "手动粘贴回调链接或 Token（非短信验证码）",
          authorize: async () => manualSignIn(),
        },
      ],
    },
  }
}

export const _internal = {
  topBalance,
  savedTop,
  saveTop,
  topBalanceFile,
  browserSignIn,
  desktopAuthPath,
  desktopAuthCandidates,
  sameAccount,
  stripBearer,
  maskPhone,
  decodeJwtClaims,
  jwtExpiryMs,
  hexIdToDecimal,
  extractUserId,
  extractDisplayName,
  parseCatalog,
  isExpiredError,
  checkinFailure,
  catalogCacheFresh,
  warmCatalog,
  toSuccessAuth,
  claimWaiting,
  apiGetJson,
  fetchLiveModels,
  catalogState,
  phoneByToken,
  evictPhoneCache,
  accountPhoneOf,
  allBills,
  claimDesktopOnboardingGrant,
  normalizeRaccoonThinking,
  levelForEffort,
  applyThinkingLevel,
  variantsFor,
  thinkingOf,
  parseCallbackInput,
  rewriteSseModel,
  sseFrameAlive,
  streamIdleMs,
  streamTotalMs,
  beijingTodayKey,
  isoDateOrNull,
  billKey,
  clientChatHeaders,
  desktopHeaders,
  restrictedSaid,
  restrictedAnswer,
  normalizeEnvelope,
  cachedQueryUsage,
  usageCache,
  dropUsageCache,
  dailyClaimOf,
  dailyClaimInfo,
  autoClaimDaily,
  lastJsonObject,
  autoClaimNote,
  claimedOutcome,
  settleNewGrants,
  billsReadFailedOutcome,
  claimHint,
  claimWaitsToday,
  setClaimWait,
  incomeBillsV2,
  renewToken,
  desktopPlatform,
  desktopOnboardingSettled,
  renewed,
  renewing,
  pacingGate,
  breakerCheck,
  breakerRecord,
  breakerReset,
  classifyTransient,
  retryAfterMsOf,
  backoffMs,
  retryMax,
  netRetryMax,
  chatTimeoutMs,
  nonStreamTimeoutMs,
  CLAIM_OPENED,
  DAILY_CLAIM_HINT,
  CLAIM_PAGE,
}

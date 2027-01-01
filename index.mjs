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

import { createHash, createHmac, randomUUID, randomBytes } from "node:crypto"
import { createServer } from "node:http"
import { spawn } from "node:child_process"
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir, release } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { fetch as undiciFetch, ProxyAgent, Agent } from "./vendor/undici/index.js"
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
  postRetryMax,
  chatTimeoutMs,
  nonStreamTimeoutMs,
  sleep,
  isAbortError,
  busyResponse,
  withHeader,
  clarifyError,
  billingExhaustedSaid,
  billingCooldownMs,
  holdAccount,
  holdClear,
  holdReasonOf,
  readTextLimited,
  withFileLock,
  paceFeedback,
  paceBaseOf,
} from "./resilience.mjs"
import {
  withAccountSlot,
  chatConcurrencyLimit,
  slotStateOf,
  noteOutbound,
  noteOutcome,
  budgetCheck,
  usageSummary,
  dailyBudget,
  pickRotationSeat,
  markSeatRotated,
  seatRotationOn,
  readSeats,
  usageFile,
  seatsFile,
} from "./governance.mjs"
import { dedupeMessages, slimChatBody } from "./src/body-slim.mjs"
import { FALLBACK_MODELS } from "./src/fallback-models.mjs"
import {
  sidecarChat,
  sidecarTransportMode,
  sidecarFailClosedResponse,
  redactSensitive,
  closeSidecar,
  resetSidecar,
  sidecarState,
  encodeNdjson,
  decodeNdjsonLine,
  responseFromFrames,
  SidecarUnavailableError,
} from "./sidecar.mjs"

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
// F16：厂商限制时长可配置（默认 3 小时）；F4：200113 短时限流与 200109 账号限制分开。
const restrictedRestS = () => Math.max(1, Math.trunc(Number(envText("RACCOON_RESTRICTED_REST_S", String(3 * 3600))) || 3 * 3600))
const rateLimitRestS = () => Math.max(1, Math.trunc(Number(envText("RACCOON_RATE_LIMIT_REST_S", "60")) || 60))
const RATE_LIMIT_CODES = new Set([200113])

function fmtRest(secs) {
  if (secs % 3600 === 0) return `${secs / 3600} 小时`
  if (secs % 60 === 0) return `${secs / 60} 分钟`
  return `${secs} 秒`
}

// ---- 调试日志（F24） ---------------------------------------------------------
// RACCOON_DEBUG=1/true/yes/on 时向 stderr 打结构化事件；只打事件名、账号哈希、
// 状态码、等待毫秒等安全字段，token/Authorization/手机号等键名一律丢弃。
function debugOn() {
  const v = String(process.env.RACCOON_DEBUG ?? "").trim().toLowerCase()
  return v === "1" || v === "true" || v === "yes" || v === "on"
}
function acctTag(accountKey) {
  return createHash("sha256").update(String(accountKey ?? "")).digest("hex").slice(0, 8)
}
function dbg(event, fields = {}) {
  if (!debugOn()) return
  try {
    const safe = {}
    for (const [k, v] of Object.entries(fields)) {
      if (/token|access|refresh|auth|cookie|secret|phone/i.test(k)) continue
      safe[k] = v
    }
    console.error("[raccoon] " + JSON.stringify({ t: new Date().toISOString(), event, ...safe }))
  } catch {}
}

// ---- 出网 fetch 层（F5） ------------------------------------------------------
// 默认沿用宿主全局 fetch（Bun 会按 HTTPS_PROXY 环境变量走代理）。插件选项/环境变量
// 可指定 proxy："direct"（绕过代理）或一个显式代理 URL。本地代理连接失败
// （ECONNREFUSED proxyconnect）时，请求根本没出本机，自动用直连再试一次。
const outbound = { impl: null, proxy: undefined }
const nativeFetch = globalThis.fetch
function resolveProxy(magpie, options) {
  let raw = options?.proxy
  if (raw === undefined) {
    try {
      raw = magpie?.option?.(PROVIDER_ID, "proxy")
    } catch {}
  }
  if (raw === undefined || raw === null || raw === "") raw = process.env.RACCOON_PROXY
  const s = String(raw ?? "").trim()
  if (!s) return undefined
  if (/^(direct|off|none|false|0)$/i.test(s)) return ""
  return s
}
// 只认「本地/显式代理连不上」这一类（请求没出本机）。普通 ECONNRESET/超时是上游
// 响应层问题，不能改直连重发（可能已计费），由 netRetryMax 那套保守逻辑处理。
const PROXY_DOWN_RE = /proxyconnect|failed to connect to (?:the )?proxy|proxy.*(?:refused|unreachable|ECONNREFUSED)/i
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "::ffff:127.0.0.1"])
// F5 复核：Node/undici 的 fetch 拒绝通常只在外层给 "TypeError: fetch failed"，
// 真正的原因（ECONNREFUSED 127.0.0.1:9）在 e.cause 链里。旧判据只看 e.message，
// 于是随包 ProxyAgent 走死代理时永远识别不出「本地代理没开」，直连回退形同虚设。
// 这里把 cause 链拼起来，并且只把「代理端点本身被拒」当作回退依据：
// 目标站点自己 ECONNREFUSED（地址/端口不是代理）绝不能重发。
function errorChain(e) {
  const out = []
  const seen = new Set()
  let cur = e
  while (cur && out.length < 8 && !seen.has(cur)) {
    seen.add(cur)
    out.push(cur)
    cur = cur.cause
  }
  return out
}
function proxyEndpoint(sel, input) {
  let raw = sel
  if (raw === undefined) {
    raw = envProxyUrlFor(input)
  }
  if (!raw) return null
  try {
    const u = new URL(raw)
    const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase()
    const port = Number(u.port) || (u.protocol === "https:" ? 443 : 80)
    return { port, hosts: LOCAL_HOSTS.has(host) ? LOCAL_HOSTS : new Set([host]) }
  } catch {
    return null
  }
}
function noProxyMatches(host, port, noProxy) {
  for (let p of String(noProxy ?? "").split(/[,\s]+/)) {
    p = p.trim().toLowerCase()
    if (!p) continue
    if (p === "*") return true
    p = p.replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    let pPort = ""
    if (p.startsWith("[")) {
      const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(p)
      if (!m) continue
      p = m[1]
      pPort = m[2] ?? ""
    } else if ((p.match(/:/g) || []).length === 1) {
      const i = p.lastIndexOf(":")
      if (/^\d+$/.test(p.slice(i + 1))) {
        pPort = p.slice(i + 1)
        p = p.slice(0, i)
      }
    }
    if (pPort && String(port) !== pPort) continue
    if (p.startsWith(".")) {
      if (host === p.slice(1) || host.endsWith(p)) return true
    } else if (host === p || host.endsWith("." + p)) return true
  }
  return false
}
// F5 复核：Node 22/24 的原生 fetch 默认不读 HTTP(S)_PROXY（除非显式开
// NODE_USE_ENV_PROXY）；Bun 会读。这里在 Node 路按目标协议显式选环境代理，
// 并遵守 NO_PROXY；globalThis.fetch 被测试/宿主替换时仍走替换后的实现。
function envProxyUrlFor(input) {
  let u
  try {
    u = new URL(typeof input === "string" ? input : input?.url || String(input))
  } catch {
    return ""
  }
  const env = process.env
  const names =
    u.protocol === "https:"
      ? ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]
      : ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]
  let raw = ""
  for (const name of names) {
    const v = String(env[name] ?? "").trim()
    if (v) {
      raw = v
      break
    }
  }
  if (!raw) return ""
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase()
  const port = u.port || (u.protocol === "https:" ? "443" : "80")
  if (noProxyMatches(host, port, env.NO_PROXY ?? env.no_proxy ?? "")) return ""
  return raw
}
function isProxyDownError(e, sel, input) {
  const nodes = errorChain(e)
  const msg = nodes
    .map((n) => [n?.code, n?.message, n?.address, n?.port].filter((v) => v !== undefined && v !== null && v !== "").join(" "))
    .join(" | ")
  if (!msg) return false
  if (PROXY_DOWN_RE.test(msg)) return true
  if (!/ECONNREFUSED/i.test(msg)) return false
  const proxy = proxyEndpoint(sel, input)
  if (!proxy) return false
  const sameEndpoint = nodes.some(
    (n) =>
      String(n?.code ?? "").toUpperCase() === "ECONNREFUSED" &&
      Number(n?.port) === proxy.port &&
      proxy.hosts.has(String(n?.address ?? n?.hostname ?? "").toLowerCase()),
  )
  if (sameEndpoint) return true
  const lower = msg.toLowerCase()
  return [...proxy.hosts].some((h) => lower.includes(`${h}:${proxy.port}`))
}
// M3：Node 的全局 fetch 在进程启动时就固定了 dispatcher，运行期改 NODE_USE_ENV_PROXY
// 或全局 dispatcher 都不保证生效且会污染宿主。这里用随包 vendor 的 undici 给每个请求
// 显式指定 dispatcher：显式代理 → ProxyAgent；direct → 新建不读环境代理的 Agent。
// Bun 原生认 init.proxy，继续走全局 fetch；注入的 options.fetch/magpie.fetch 优先。
const dispatchers = new Map()
function dispatcherFor(proxy) {
  const key = proxy === "" ? "\u0000direct" : proxy
  let d = dispatchers.get(key)
  if (!d) {
    d = proxy === "" ? new Agent() : new ProxyAgent(proxy)
    if (dispatchers.size >= 32) dispatchers.delete(dispatchers.keys().next().value)
    dispatchers.set(key, d)
  }
  return d
}
async function hostFetch(input, init = {}) {
  const impl = outbound.impl
  const sel = outbound.proxy
  const call = (p) => {
    if (impl) {
      // [RA-26/D9] 宿主注入的 fetch 同样要吃代理。
      // 旧实现把 p 原样传下去：p===undefined 时等于把「用什么代理」完全交给
      // 注入实现自己决定，而它通常只认 NODE_USE_ENV_PROXY / 全局 dispatcher。
      // 本机实测（routing/2026-12-30）出现过 3 连 getaddrinfo ENOTFOUND
      // xiaohuanxiong.com：注入 fetch 直连、DNS 解析不了，插件却以为代理已生效。
      // 这里在未显式指定代理时主动解析 env 代理并显式下发。
      const explicit = p === undefined ? envProxyUrlFor(input) || "" : p
      return impl(input, { ...init, proxy: explicit })
    }
    if (p === undefined) {
      if (typeof Bun === "undefined" && globalThis.fetch === nativeFetch) {
        const envProxy = envProxyUrlFor(input)
        if (envProxy) return undiciFetch(input, { ...init, dispatcher: dispatcherFor(envProxy) })
      }
      return globalThis.fetch(input, init)
    }
    if (typeof Bun !== "undefined") return globalThis.fetch(input, { ...init, proxy: p })
    return undiciFetch(input, { ...init, dispatcher: dispatcherFor(p) })
  }
  try {
    return await call(sel)
  } catch (e) {
    const msg = String(e?.message || e)
    if (sel !== "" && isProxyDownError(e, sel, input)) {
      // 代理连接失败 = 请求没有出本机，POST 重发安全；改直连再试一次
      dbg("proxy_fallback_direct", { reason: msg.slice(0, 120) })
      return await call("")
    }
    // [RA-26/D9] 反向兜底：直连被 DNS 挡住、但本机明明配了代理时，改走 env 代理。
    // 旧实现只做了 代理→直连 一个方向，于是「系统代理开着但进程直连」的机器上
    // 全部请求都是 ENOTFOUND，用户看到的就是「插件不能用」。
    if (sel === "" && /ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH/i.test(msg)) {
      const envProxy = envProxyUrlFor(input)
      if (envProxy) {
        dbg("direct_fallback_proxy", { reason: msg.slice(0, 120) })
        return await call(envProxy)
      }
    }
    throw e
  }
}

// F12：统一有界读取小 JSON 响应（手机号、续期结果、授权码换取等），超限视为读取失败。
const SMALL_JSON_MAX = 64 * 1024
async function readJsonLimited(res, maxBytes = SMALL_JSON_MAX, label = "接口响应", opts = {}) {
  // 无流响应（测试替身 / 只实现 json() 的适配器）：走 json() 并做近似体积检查
  if (!res || typeof res.body?.getReader !== "function") {
    if (typeof res?.json === "function") {
      const obj = await res.json()
      if (Buffer.byteLength(JSON.stringify(obj ?? null)) > maxBytes) throw new Error(`商汤小浣熊${label}超过 ${maxBytes} 字节上限`)
      return obj
    }
    throw new Error(`商汤小浣熊${label}不可读`)
  }
  const { text, truncated } = await readTextLimited(res, maxBytes, opts)
  if (truncated) throw new Error(`商汤小浣熊${label}超过 ${maxBytes} 字节上限`)
  return JSON.parse(text)
}

function restrictedSaid(payload, text) {
  if ([payload?.code, payload?.error?.code].some((c) => c != null && String(c).trim() === String(RESTRICTED_CODE))) return true
  // 第二十九轮：text 非字符串（null/数字/对象）不再抛——调用点今天恒为 res.text()
  // 字符串，这是防御深度。
  const t = String(text ?? "")
  if (t.includes(`[${RESTRICTED_CODE}]`)) return true
  // F8：厂商文案兜底。实测限制文案（usage.jsonl 11-25/26）不带 [200109]；
  // 若响应体 code 不是 200109 或 HTTP 状态不是 429，只认数字码就会漏判，
  // 把 3 小时账号限制当普通错误重试。文案只用于识别厂商的「账号受限」措辞。
  const words = /异常调用|暂时受限|临时限制|模型调用功能已(?:暂时)?受限|账号已临时限制|非官方客户端/
  return (
    words.test(t) ||
    (typeof payload?.message === "string" && words.test(payload.message)) ||
    (typeof payload?.msg === "string" && words.test(payload.msg)) ||
    (typeof payload?.error?.message === "string" && words.test(payload.error.message))
  )
}

async function restrictedAnswer(res, signInState) {
  if (res.status !== 429 && res.status !== 400 && res.status !== 403) return null
  let text = ""
  try {
    // F12：限制响应体读取有界（最多 64KiB）
    text = (await readTextLimited(res.clone(), 64 * 1024)).text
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
  const restS = restrictedRestS()
  const message = `${said}${said.includes(String(RESTRICTED_CODE)) ? "" : ` [${RESTRICTED_CODE}]`}（这个账号暂停使用 ${fmtRest(restS)}）`
  return new Response(
    JSON.stringify({ error: { message, type: "raccoon_restricted", code: RESTRICTED_CODE, resets_at: Math.ceil(Date.now() / 1000) + restS } }),
    { status: 429, headers: { "Content-Type": "application/json", "Retry-After": String(restS), "X-Magpie-Sign-In": signInState } },
  )
}

// 厂商内容安全闸：实测 400 `Inappropriate input/output rejected for security
// reasons`（无业务码、无 Retry-After）。它不是账号限制（200109）、不是积分
// 不足、也不是客户端参数错误：`provider test` 的短提示词永远过，真实对话
// 的长系统提示词会被判——这正是本机「测试通过、对话就失败」的形态。
// 座位 = 一段独立会话，实测同一条对话换一个座位就能过，所以处置是
// 「换座位重发一次」，绝不写账号冷却（内容问题写 3h 冷却会把好账号静默停掉）。
const VENDOR_CODE_WORDS = new Set(["200001", "200003", "200109", "200113", "100004"])
const SAFETY_WORDS = /inappropriate\s+input\s*\/?\s*output|rejected\s+for\s+security\s+reasons|内容安全|安全审核|违规内容|不当内容|内容不合规/i

function safetyRejectedSaid(payload, text) {
  // 有明确业务码的信封走各自的码（登录过期/账号限制/限流/模型不支持），别在这里抢判
  const codes = [payload?.code, payload?.error?.code]
    .map((c) => (c == null ? "" : String(c).trim()))
    .filter(Boolean)
  if (codes.some((c) => VENDOR_CODE_WORDS.has(c))) return false
  const t = String(text ?? "")
  if (SAFETY_WORDS.test(t)) return true
  return [payload?.message, payload?.msg, payload?.error?.message].some(
    (m) => typeof m === "string" && SAFETY_WORDS.test(m),
  )
}

// safetyRejectedAnswer 只探测、不消费原响应（clone 读取），换不到座位时
// 宿主拿到的仍是厂商原文与原状态码。
async function safetyRejectedAnswer(res) {
  if (res.status !== 400 && res.status !== 403) return null
  let text = ""
  try {
    text = (await readTextLimited(res.clone(), 64 * 1024)).text
  } catch {
    return null
  }
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {}
  if (!safetyRejectedSaid(payload, text)) return null
  return { said: vendorErrorText(payload, "") || text.trim().slice(0, 500) }
}

// 上游 HTTP 200 藏业务码：厂商的 auth/points API 就是这个信封（code!==0 即
// 失败，200001/200003 登录过期，200109 账号限制）。chat 路径不归一的话，
// 错误信封会被当 200 成功透传：provider test 假 ✓、AI SDK 空回复、过期账号
// 永远不被标记（skill A1/F3）。OpenAI 形状的成功体没有 code 字段，不受影响。
const ENVELOPE_SUCCESS_CODES = new Set(["0", "200"])
// [D5] 非数字业务码里的「成功词」：命中原样透传（`{"code":"ok"}` 是成功体）。
const ENVELOPE_SUCCESS_WORDS = new Set(["0", "200", "ok", "success", "succeed", "succeeded", "true", "none"])
// [D5] 鉴权词表：只有**码或文案明确指向登录态**才判 401。别用泛化正则把「模型要
// 付费令牌/套餐不支持」这类模型级错误写成整账号掉登录（skill A5）。
const ENVELOPE_AUTH_RE =
  /(unauthori[sz]ed|unauthenticated|invalid[\s_-]?token|token[\s_-]?(expired|invalid|required|missing)|not[\s_-]?logged[\s_-]?in|login[\s_-]?(required|expired|invalid)|sign[\s_-]?in[\s_-]?(required|expired)|session[\s_-]?(expired|invalid)|auth[a-z]*[\s_-]?(failed|required|expired|invalid))/i
/**
 * [D5/D6] 统一的「假成功信封」判据（HTTP 200 JSON 与 SSE data 帧共用）。
 * 返回 { status, code, message, rateLimited, type }；null = 真成功，原样透传。
 * 覆盖五类真实失败形状：数字码、非数字业务码、success:false、
 * error_code+error_msg、error 对象/字符串（skill A1/AC4/A9）。
 */
function envelopeFailureOf(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null
  const errRaw = payload.error
  const errObj = errRaw && typeof errRaw === "object" && !Array.isArray(errRaw) && Object.keys(errRaw).length ? errRaw : null
  const errStr = typeof errRaw === "string" ? errRaw.trim() : ""
  const rawCode = payload.code ?? errObj?.code ?? payload.error_code ?? payload.errorCode
  const code = rawCode == null ? "" : String(rawCode).trim()
  const text = [payload.message, payload.msg, payload.detail, payload.error_msg, errObj?.message, errStr]
    .filter((v) => typeof v === "string" && v.trim())
    .join(" ")
  const boolFail = payload.success === false || payload.success === "false" || payload.ok === false
  // error_msg / msg_detail 单独出现也算失败信号（有些网关只给文案不给码）。
  const frameSaid =
    payload.error_code != null || payload.errorCode != null || (typeof payload.error_msg === "string" && payload.error_msg.trim())
  if (!code && !boolFail && !errObj && !errStr && !frameSaid) return null
  let status = 400
  let outCode = code || "upstream_envelope_failed"
  let rateLimited = false
  if (/^-?\d+$/.test(code)) {
    if (ENVELOPE_SUCCESS_CODES.has(code)) return null
    const num = Number(code)
    // 未知业务码 → 400 而不是 502：502 会被 classifyTransient 当瞬态错误白重试
    // （确定性业务失败重试不会变好，还多撞上游）。200113 是短时限流，必须归一为 429。
    status = num === 200001 || num === 200003 ? 401 : num === RESTRICTED_CODE ? 429 : RATE_LIMIT_CODES.has(num) ? 429 : 400
    outCode = num
    rateLimited = RATE_LIMIT_CODES.has(num)
  } else {
    if (code && ENVELOPE_SUCCESS_WORDS.has(code.toLowerCase())) return null
    if ((code && ENVELOPE_AUTH_RE.test(code)) || ENVELOPE_AUTH_RE.test(text)) {
      status = 401
      outCode = code || "upstream_auth_failed"
    }
  }
  const fallback = code
    ? `code=${code}`
    : typeof payload.error_msg === "string" && payload.error_msg.trim()
      ? payload.error_msg.trim()
      : payload.error_code != null || payload.errorCode != null
        ? `error_code=${payload.error_code ?? payload.errorCode}`
        : "上游返回失败信封"
  return {
    status,
    code: outCode,
    rateLimited,
    message: vendorErrorText(payload, fallback),
    type: status === 401 ? "authentication_error" : status === 429 ? "rate_limit_error" : "api_error",
  }
}

// [D6] SSE 单帧错误归一：复用 envelopeFailureOf，只输出 AI SDK 认识的 error 帧形状。
function vendorErrorOf(obj) {
  const fail = envelopeFailureOf(obj)
  return fail ? { message: fail.message, type: fail.type, code: fail.code } : null
}

async function normalizeEnvelope(res, { textPlain = true } = {}) {
  if (res.status !== 200) return res
  const ct = (res.headers.get("content-type") || "").toLowerCase()
  // F26：text/plain 的 200 信封也归一（厂商/网关有时不给 application/json）。
  // 复核：流式请求若收到误标 text/plain 的 SSE/慢流，预读 64KiB 会把首帧卡到
  // EOF/60s。loader 对流式请求传 textPlain:false；非流式与直接调用保持原行为。
  if (!ct.includes("application/json") && !(textPlain && ct.includes("text/plain"))) return res
  let text = ""
  try {
    // F12：clone 读取有界；超限截断后 JSON.parse 失败 → 原响应不动
    text = (await readTextLimited(res.clone(), 64 * 1024)).text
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
  const fail = envelopeFailureOf(payload)
  if (!fail) return res
  res.body?.cancel().catch(() => {})
  const headers = { "Content-Type": "application/json" }
  if (fail.status === 401) headers["X-Magpie-Sign-In"] = "expired"
  if (fail.status === 429 && fail.rateLimited) headers["Retry-After"] = String(rateLimitRestS())
  return new Response(
    JSON.stringify({ error: { message: fail.message, type: fail.type, code: fail.code } }),
    { status: fail.status, headers },
  )
}

// 第二十二轮：旧三元 `darwin ? mac : windows` 把 Linux（及任何非 mac）一律
// 报成 desktop-windows——Linux 宿主上的 web API 调用谎报平台。补 linux 分支。
// [RA-26 / MITM 2027-01-01] 官方客户端有**两套独立身份命名空间**，不可互换：
//   · 非 chat（Electron/Chromium 主进程、runtime/hb、web API）：
//     X-Client-Name=raccoon-work / Platform=desktop-windows（无 arch） / Version=1.3.9（裸号）
//     证据 build/electron/main/remote/connectors/mobile/device/desktopDeviceIdentity.js:17-28、
//     抓包 seq 16/28/85/107/305。
//   · Box-Agent Python chat（/api/web/llm/v2/chat/completions）：
//     x-client-name=@raccoon/office-desktop / platform=desktop-windows-x64（带 arch） /
//     version=v1.3.9（带 v 前缀）。证据抓包 seq 309/310/320/335。
// 本函数服务于非 chat 路径，因此保持三选一、无 arch 后缀。
const desktopPlatform = (plat = process.platform) =>
  plat === "darwin" ? "desktop-macos" : plat === "linux" ? "desktop-linux" : "desktop-windows"
const desktopHeaders = () => ({
  // [RA-26] 非 chat 路径四件套（抓包 seq 85/107/305 实证）：
  //   X-Client-Name    = package.json 的 clientName（"raccoon-work"）
  //   X-Client-Platform= desktop-windows / desktop-macos / desktop-linux（无 arch 后缀）
  //   X-Client-Version = app.getVersion()（裸版本号，无 "v" 前缀）
  //   X-Client-Page    = 当前一级路由
  "X-Client-Name": clientPackage(),
  "X-Client-Platform": desktopPlatform(),
  "X-Client-Version": clientAppVersion(),
})

// ---- 桌面客户端的出网请求头 -------------------------------------------------
// 审计 BUG-G：fork 原实现把宿主/agent 的入站头整体转发给上游（实测
// User-Agent: dsh-agent/...、X-Forwarded-For 都原样带出去）。这里只发桌面客户端
// 自己那组头，会话/鉴权/追踪头随后单独加上，入站头只用来读会话 id。
//
// [RA-26 / MITM 2027-01-01 更正] 上面这段旧结论已被一手抓包证伪：
//   · 官方 chat 确实由 Box-Agent（AsyncOpenAI 2.8.0 / Python SDK）发出，自带
//     `AsyncOpenAI/Python 2.8.0` UA 与全套 `X-Stainless-*` 头（seq 309/310/320/335）。
//   · `X-RACCOON-Session-ID` / `X-RACCOON-Turn-ID` / `X-RACCOON-Title` 真实存在，
//     但形态是 UUIDv7 / 纯 UUID / 会话标题；`X-RACCOON-Call-Kind` 只出现在
//     title_generate / utility / memory_experience 辅助调用，主对话不带。
//   · `X-Client-Device-Id` / `X-Raccoon-Runtime-Id` 只在非 chat 链路出现，
//     chat 路径带它们属于跨通道串味（风控关联抓手），已从 chat 模板删除。
//   证据：tmp/raccoon-capture/docs/network-capture.md、
//         tmp/raccoon-capture/raw/evidence/network_capture_full_redacted.jsonl
//   （`X-Raccoon-Runtime-Id` 输入是官方 user uuid，与 cred.uid/accountId 不同源，
//     故 chat 模板不再自行构造。）
// F16：客户端指纹全部可被环境变量覆盖（厂商升级后只改配置，不必改代码）。
// 调用时读取，改完对下一个请求生效。
const envText = (name, fallback) => {
  const v = String(process.env[name] ?? "").trim()
  return v || fallback
}

// 已装官方客户端的真实版本号：优先读它的 package.json，读不到再退回基线。
// 这样厂商升级客户端后自动跟上，不会像旧版那样写死 1.3.0 冒充过时客户端。
let installedClientVersion
function installedClientVersionOf() {
  if (installedClientVersion !== undefined) return installedClientVersion
  installedClientVersion = ""
  const roots = []
  for (const base of [
    process.env.RACCOON_DESKTOP_ROOT,
    process.env.PROGRAMFILES,
    process.env["PROGRAMFILES(X86)"],
    process.env.LOCALAPPDATA,
  ]) {
    const b = String(base ?? "").trim()
    if (!b) continue
    roots.push(join(b, "@raccoonoffice-desktop"), join(b, "raccoonoffice-desktop"))
  }
  for (const root of roots) {
    try {
      const meta = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
      const v = String(meta?.version ?? "").trim()
      if (/^\d+\.\d+\.\d+/.test(v)) {
        installedClientVersion = v
        return v
      }
    } catch {}
  }
  return installedClientVersion
}

const CLIENT_VERSION_BASELINE = "1.3.9"
const clientAppVersion = () => envText("RACCOON_CLIENT_VERSION", installedClientVersionOf() || CLIENT_VERSION_BASELINE)
// 官方客户端有两条路径、两种版本格式，不能混：
//   · Electron 主进程 shared/client/requestHeaders.js:buildClientHeaders 用
//     `'X-Client-Version': app.getVersion()` —— **裸版本号**（1.3.9），不带 v。
//   · Box-Agent（chat 实际发起方）box_agent/client_info.py:131-142 用
//     `('x-client-version', version)`，该值经 /^v?(0|[1-9][0-9]*)\./ 校验且官方下发
//     时**带 v 前缀**（v1.3.9）。
// 因此 web API 用裸号、chat 用带 v 号，各自对齐各自的官方来源。
const clientAppVersionForChat = () => (/^v/i.test(clientAppVersion()) ? clientAppVersion() : `v${clientAppVersion()}`)
// 非 chat 路径的 X-Client-Name：package.json 的 clientName（抓包 seq 85/107/305）。
const clientPackage = () => envText("RACCOON_CLIENT_PACKAGE", "raccoon-work")
// chat 路径的 x-client-name：Box-Agent 的真实值（抓包 seq 309/310/320/335）。
const chatClientPackage = () => envText("RACCOON_CHAT_CLIENT_PACKAGE", "@raccoon/office-desktop")
const clientChannel = () => envText("RACCOON_CLIENT_CHANNEL", "official")
const openaiPython = () => envText("RACCOON_OPENAI_PYTHON", "2.8.0")
const cpythonVersion = () => envText("RACCOON_CPYTHON", "3.12.13")
const readTimeoutS = () => envText("RACCOON_READ_TIMEOUT_S", "1200.0")

// 非 chat 平台值三选一、无 arch 后缀；chat 平台值带 arch 后缀。
const clientPlatformName = (plat = process.platform, _arch = process.arch) => desktopPlatform(plat)
const chatClientPlatform = (plat = process.platform, arch = process.arch) => {
  const a = arch === "arm64" ? "arm64" : arch === "ia32" ? "ia32" : "x64"
  if (plat === "win32") return `desktop-windows-${a}`
  if (plat === "darwin") return `desktop-macos-${a}`
  if (plat === "linux") return `desktop-linux-${a}`
  return desktopPlatform(plat)
}
const stainlessOS = (plat = process.platform) =>
  plat === "darwin" ? "MacOS" : plat === "win32" ? "Windows" : plat === "linux" ? "Linux" : `Other:${plat}`
// Box-Agent 的 X-Stainless-Arch 来自 Python platform.machine()：AMD64 → other:amd64（seq 310）。
const stainlessArch = (arch = process.arch) =>
  arch === "arm64" ? "arm64" : arch === "x64" ? "other:amd64" : arch === "ia32" ? "x32" : arch === "arm" ? "arm" : `other:${arch}`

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

// X-Raccoon-Runtime-Id：HMAC-SHA256(uuid, floor(now/300000))，输出 UUID v4 形状。
// 官方实现见 runtimeHeartbeat.js:12-28 —— 5 分钟一个窗口：同窗口内稳定、跨窗口变化。
// uuid 用账号标识（uid/accountId）派生，没有真实 uuid 时也能给出稳定值。
function raccoonRuntimeId(uuid, nowMs = Date.now()) {
  const key = String(uuid ?? "").trim().toLowerCase()
  if (!key) return ""
  try {
    const window = Math.floor(nowMs / 300000)
    const bytes = Buffer.from(createHmac("sha256", key).update(String(window), "utf8").digest().subarray(0, 16))
    bytes[6] = (bytes[6] & 0x0f) | 0x80
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = bytes.toString("hex")
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-")
  } catch {
    return ""
  }
}

// X-Client-Device-Id：优先复用已装官方客户端的**真实**设备 ID（同机即同设备，
// 指纹与官方完全一致）；读不到才自己生成一枚并落盘，此后不变
// （官方 desktopDeviceIdentity.js:66-124 同语义）。
function desktopDeviceIdentityCandidates(home = homedir(), platform = process.platform, env = process.env) {
  const appData = appDataDir(home, platform, env)
  return [
    join(appData, "office-raccoon", "desktop-device-identity.json"),
    join(home, ".office-raccoon", "desktop-device-identity.json"),
  ]
}
let deviceIdCache
function clientDeviceId() {
  const forced = envText("RACCOON_CLIENT_DEVICE_ID", "")
  if (forced) return forced
  if (deviceIdCache !== undefined) return deviceIdCache
  deviceIdCache = ""
  for (const p of desktopDeviceIdentityCandidates()) {
    try {
      const j = JSON.parse(readFileSync(p, "utf8"))
      const id = String(j?.clientDeviceId ?? "").trim()
      if (/^[0-9a-zA-Z-]{8,64}$/.test(id)) {
        deviceIdCache = id
        return id
      }
    } catch {}
  }
  const file = envText(
    "RACCOON_DEVICE_ID_FILE",
    join(process.env.MAGPIE_CONFIG_DIR || join(homedir(), ".config", "magpie"), "raccoon-device-id.json"),
  )
  try {
    const j = JSON.parse(readFileSync(file, "utf8"))
    const id = String(j?.clientDeviceId ?? "").trim()
    if (/^[0-9a-zA-Z-]{8,64}$/.test(id)) {
      deviceIdCache = id
      return id
    }
  } catch {}
  const id = randomUUID()
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(
      file,
      JSON.stringify({ schemaVersion: 1, clientDeviceId: id, createdAt: new Date().toISOString() }, null, 2) + "\n",
      { mode: 0o600 },
    )
  } catch {}
  deviceIdCache = id
  return id
}

// 指纹模式（RACCOON_FINGERPRINT）：
//   relay   —— 与官方 chat 中继逐字节一致：只发 content-type（+流式的 Accept）
//   official —— 与官方 Box-Agent 发出的请求同形（默认）
//   relay    —— 只发 content-type（Electron 侧 startHostedModelRelay 的转发形状）
//   legacy   —— 0.4.27 的原样行为，仅用于 A/B 对照
//   minimal  —— 只发 content-type，不带任何身份头
const FINGERPRINT_MODES = new Set(["official", "relay", "legacy", "minimal"])
const fingerprintMode = () => {
  const v = String(process.env.RACCOON_FINGERPRINT ?? "").trim().toLowerCase()
  return FINGERPRINT_MODES.has(v) ? v : "official"
}

function legacyOpenAiHeaders(plat = process.platform, arch = process.arch) {
  const h = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": `AsyncOpenAI/Python ${openaiPython()}`,
    "X-Stainless-Lang": "python",
    "X-Stainless-Package-Version": openaiPython(),
    "X-Stainless-OS": stainlessOS(plat),
    "X-Stainless-Arch": stainlessArch(arch),
    "X-Stainless-Runtime": "CPython",
    "X-Stainless-Runtime-Version": cpythonVersion(),
    "X-Stainless-Async": "async:asyncio",
    "x-stainless-retry-count": "0",
    "x-stainless-read-timeout": readTimeoutS(),
    "x-client-name": clientPackage(),
    "x-client-platform": clientPlatformName(plat, arch),
    "x-client-version": `v${clientAppVersion()}`,
    "x-client-channel": "official",
  }
  const os = systemVersion(plat)
  if (os) h["x-client-os-version"] = os
  return h
}

function clientChatHeaders(plat = process.platform, arch = process.arch, accountUuid = "", nowMs = Date.now()) {
  const mode = fingerprintMode()
  if (mode === "legacy") return legacyOpenAiHeaders(plat, arch)
  const h = { "Content-Type": "application/json" }
  if (mode === "minimal" || mode === "relay") return h
  // 官方 openai SDK 默认带 Accept: application/json；流式由响应侧决定（seq 310 实证）。
  h["Accept"] = "application/json"
  // ── official：逐项对齐 Box-Agent（AsyncOpenAI 2.8.0）真实 chat 请求头 ──────
  // 证据：MITM 抓包 seq=309/310/320/335，报告 tmp/raccoon-capture/docs/network-capture.md。
  // 两套身份不可混用：非 chat 是 raccoon-work/desktop-windows/1.3.9，
  // chat 是 @raccoon/office-desktop/desktop-windows-x64/v1.3.9。
  // chat 路径不发 x-client-device-id / X-Raccoon-Runtime-Id（仅非 chat 链路）。
  h["User-Agent"] = `AsyncOpenAI/Python ${openaiPython()}`
  h["x-stainless-lang"] = "python"
  h["x-stainless-package-version"] = openaiPython()
  h["x-stainless-os"] = stainlessOS(plat)
  h["x-stainless-arch"] = stainlessArch(arch)
  h["x-stainless-runtime"] = "CPython"
  h["x-stainless-runtime-version"] = cpythonVersion()
  h["x-stainless-async"] = "async:asyncio"
  h["x-stainless-retry-count"] = "0"
  h["x-stainless-read-timeout"] = readTimeoutS()
  h["x-client-name"] = chatClientPackage()
  h["x-client-platform"] = chatClientPlatform(plat, arch)
  h["x-client-version"] = clientAppVersionForChat()
  h["x-client-channel"] = clientChannel()
  const os = systemVersion(plat)
  if (os) h["x-client-os-version"] = os
  h["X-Stainless-Raw-Response"] = "true"
  return h
}

// [sidecar] 官方 Box-Agent（抓包附录 A）的出网头顺序与混合大小写。
// 旧 `new Headers()` 会强制全小写 + 字典序；Python sidecar 用有序对象直传，
// 可把这层残差也抹掉。clientChatHeaders() 的返回值本身不变（既有测试契约）。
const CHAT_HEADER_ORDER = [
  "Accept",
  "Content-Type",
  "User-Agent",
  "X-Stainless-Lang",
  "X-Stainless-Package-Version",
  "X-Stainless-OS",
  "X-Stainless-Arch",
  "X-Stainless-Runtime",
  "X-Stainless-Runtime-Version",
  "Authorization",
  "X-Stainless-Async",
  "X-RACCOON-Session-ID",
  "X-RACCOON-Turn-ID",
  "X-RACCOON-Title",
  "x-client-name",
  "x-client-platform",
  "x-client-version",
  "x-client-os-version",
  "x-client-channel",
  "X-Stainless-Raw-Response",
  "x-stainless-retry-count",
  "x-stainless-read-timeout",
]
const CHAT_HEADER_CASE = {
  "x-stainless-lang": "X-Stainless-Lang",
  "x-stainless-package-version": "X-Stainless-Package-Version",
  "x-stainless-os": "X-Stainless-OS",
  "x-stainless-arch": "X-Stainless-Arch",
  "x-stainless-runtime": "X-Stainless-Runtime",
  "x-stainless-runtime-version": "X-Stainless-Runtime-Version",
  "x-stainless-async": "X-Stainless-Async",
}
function orderedChatHeaders(base, cred, session, parsedBody) {
  const canonical = {}
  for (const [k, v] of Object.entries(base || {})) canonical[CHAT_HEADER_CASE[k.toLowerCase()] || k] = String(v)
  canonical.Authorization = "Bearer " + cred.access
  if (session) {
    canonical["X-RACCOON-Session-ID"] = session
    const turn = turnOf(session, parsedBody)
    if (turn) canonical["X-RACCOON-Turn-ID"] = turn
    const title = safeTitle(firstUserText(parsedBody))
    if (title) canonical["X-RACCOON-Title"] = title
  }
  const out = {}
  for (const k of CHAT_HEADER_ORDER) if (k in canonical) out[k] = canonical[k]
  for (const [k, v] of Object.entries(canonical)) if (!(k in out)) out[k] = v
  return out
}

// 静态兜底表已移到 src/fallback-models.mjs（F17）：2026-12-20 活体目录快照，
// 由 scripts/sync-fallback.mjs --check 对照活体目录；目录正常时始终用活体。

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

// ---- refresh_token 能不能拿去换 -------------------------------------------------
//
// 商汤小浣熊的 /api/web/auth/v1/refresh 只认真正的 refresh_token。2026-12-28 实测
// （经本机代理的只读探针）：
//   提交 access_token   → 401 AUTH_AUTHORIZATION_VERIFY_FAILED
//                         "authorization verify failed"
//   提交空值 / 垃圾串    → 400 COMMON_INVALID_ARGUMENT
//                         "param token invalid format invalid"
//   提交伪造 iss 的 JWT  → 400 "param payload iss invalid invalid"
// 也就是说参数名、header、body 编码都没问题，401 只说明「这枚令牌不会被接受」。而上游
// 对「格式合法但不是 refresh_token」和「refresh 真被撤销」返回同一个 code 200003，
// 插件没法靠错误码区分，只能本地先判定这枚 refresh 到底能不能拿去换。
//
// 真因（2026-12-28 用回环授权码实登录一次，直接看 login_with_authorization_code 的
// 响应）：上游把**同一枚令牌**同时放进 access_token 和 refresh_token 两个字段 ——
// 各 432B、claims 逐字段相同、jti 前缀都是 ak-（access key）、exp 相同（30 天）。
// 也就是说这个站点根本没有可续期的 refresh_token，所谓「刷新」永远只能拿到 401。
// 次要来源：宿主在插件返回 type:"success" 而 refresh 为空串时会拿 access 补槽
//（本机 129 个凭证槽里 probe-signin / muse-web 是这种形状）。两条路径结果一样：
// 槽里的 refresh 就是 access 本身。插件里任何一处都没有把 access 写进 refresh
//（git 历史亦然）。
//
// 后果：拿补出来的值去刷新必然 401 → 旧代码把它当「登录失效」 → 反复把人踢下线，
// 而每轮都要先花掉一次跨进程锁和一次可能 30 秒超时的网络请求。
//
// 判定只认确定性证据（避免误杀真正的 refresh_token）：
//   · 空值           —— 没有 refresh；
//   · 与 access 全等 —— 同一枚令牌被放进两个槽。
// 其余一律当可用、交给上游判：真令牌不能因为形状像 access 就在本地被拒，那会把
// 每 30 天一次的自动续期变成强制重登。
function refreshUsable(refresh, access) {
  const r = stripBearer(refresh)
  if (!r) return false
  const a = stripBearer(access)
  if (a && r === a) return false
  return true
}

// ---- 授权码轮换续期：不靠 refresh_token，也能在插件侧自动续 30 天 -------------------
//
// 2026-12-28 逆向官网 /authorize 页面（chunk 3963）与实测链路，得到完整的换码协议：
//   1) POST /api/web/auth/v1/authorization_code
//      Authorization: Bearer <当前仍有效的 access_token>
//      {"captcha_param":"<阿里云滑块令牌>"}
//      → {"code":0,"data":{"captcha_result":true,"authorization_code":"ac_…","expires_in":300}}
//   2) POST /api/web/auth/v1/login_with_authorization_code
//      {"authorization_code":"ac_…"} → 新的 30 天 access_token
// 浏览器授权页点「授权」走的正是这两步（此前只看到第 2 步，以为必须人工登录）。
// 滑块复用本包 scripts/claim-captcha.mjs 已有的阿里云验证器，全程无头、不需要
// 浏览器登录 cookie、不需要短信验证码。每 30 天续一次，用户不再需要手动重登。
const CODE_RENEW_LEAD_MS = 7 * 24 * 3600_000
const CODE_RENEW_MIN_GAP_MS = 6 * 3600_000
const codeRenewAt = ((globalThis.__magpieRaccoonRenew ??= { renewing: new Map(), renewed: new Map() }).codeRenewAt ??= new Map())

function codeRenewLeadMs() {
  const d = Number(process.env.RACCOON_RENEW_LEAD_DAYS)
  return Number.isFinite(d) && d > 0 ? d * 24 * 3600_000 : CODE_RENEW_LEAD_MS
}

function shouldCodeRenew(a) {
  const exp = Number(a?.expires) || jwtExpiryMs(a?.access)
  const now = Date.now()
  // 换码要求当前 Bearer 仍有效：只在「还没过期、但进入提前续期窗口」时轮换。
  return !!(a?.access && exp > now && exp - now <= codeRenewLeadMs())
}

async function postAuthJson(path, body, token) {
  const res = await hostFetch(`${authBase()}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "Accept-Language": "zh-Hans",
      ...(token ? { Authorization: "Bearer " + stripBearer(token) } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  })
  const { text } = await readTextLimited(res, SMALL_JSON_MAX)
  let payload = {}
  try {
    payload = JSON.parse(text) ?? {}
  } catch {}
  if (!res.ok) throw new Error(`商汤小浣熊授权码续期失败: ${vendorErrorText(payload, `HTTP ${res.status}`)}`)
  const c = String(payload?.code ?? "0").trim()
  if (c && /^-?\d+$/.test(c) && !ENVELOPE_SUCCESS_CODES.has(c)) {
    throw new Error(`商汤小浣熊授权码续期失败: ${vendorErrorText(payload, `code=${c}`)}`)
  }
  return payload?.data ?? payload ?? {}
}

async function defaultSolveCaptcha() {
  // 允许宿主/测试注入外部滑块求解器（默认用本包 scripts/claim-captcha.mjs）
  const custom = globalThis.__magpieRaccoonCaptchaSolver
  if (typeof custom === "function") return String((await custom()) ?? "")
  try {
    const mod = await import("./scripts/claim-captcha.mjs")
    return String((await mod.solveCaptchaParam?.()) ?? "")
  } catch (e) {
    dbg("code_renew_solver_error", { message: String(e?.message ?? e).slice(0, 120) })
    return ""
  }
}

async function renewByAuthorizationCode(a, { solve } = {}) {
  if (!shouldCodeRenew(a)) return null
  const key = "code:" + accountKeyOf(a)
  const last = codeRenewAt.get(key)
  if (last && Date.now() - last < CODE_RENEW_MIN_GAP_MS) return null
  mapSetCapped(codeRenewAt, key, Date.now(), 256)
  let r = renewing.get(key)
  if (!r) {
    r = (async () => {
      const param = await (solve ?? defaultSolveCaptcha)()
      if (!param) {
        dbg("code_renew_captcha_failed", { nearEnd: true })
        return null
      }
      const mint = await postAuthJson("/authorization_code", { captcha_param: param }, a.access)
      if (mint?.captcha_result !== true || !mint?.authorization_code) {
        dbg("code_renew_mint_failed", { nearEnd: true })
        return null
      }
      const tokens = await exchangeAuthCode(mint.authorization_code)
      const claims = decodeJwtClaims(tokens.access)
      const expires = jwtExpiryMs(tokens.access)
      if (!expires || expires <= Date.now()) return null
      const uid = extractUserId(claims)
      const name = extractDisplayName(claims)
      dbg("code_renew_ok", { aheadS: Math.round((expires - Date.now()) / 1000) })
      return {
        access: tokens.access,
        refresh: refreshUsable(tokens.refresh, tokens.access) ? tokens.refresh : "",
        expires,
        ...(uid ? { uid } : {}),
        ...(name ? { name } : {}),
      }
    })().catch((e) => {
      // 续期失败（验证码被拒/限流/网络）绝不踢下线：保留旧令牌，6h 后再试。
      dbg("code_renew_error", { message: String(e?.message ?? e).slice(0, 120) })
      return null
    }).finally(() => renewing.delete(key))
    renewing.set(key, r)
  }
  return await r
}

// loader / 请求路径只在后台「踢一脚」，绝不把对话卡在滑块的 10~40s 上。
// 成功就 auth.set 推新令牌给宿主；失败保留旧令牌，6h 后自然再试。
function kickCodeRenew(client, a) {
  const key = "code:" + accountKeyOf(a)
  if (renewing.has(key)) return
  void renewByAuthorizationCode(a)
    .then(async (next) => {
      if (!next) return
      try {
        await client?.auth?.set?.({ path: { id: PROVIDER_ID }, body: { ...a, ...next } })
      } catch {}
    })
    .catch(() => {})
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
    const res = await hostFetch(`${mainOrigin()}/api/web/auth/v1/user_info`, {
      headers: { Accept: "application/json", Authorization: "Bearer " + token },
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) return ""
    const payload = await readJsonLimited(res, SMALL_JSON_MAX, "手机号接口").catch(() => null)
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
  const res = await hostFetch(`${authBase()}/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ refresh_token: refreshToken }),
    signal: AbortSignal.timeout(30_000),
  })
  // F12：续期响应有界读取（64KiB）
  const { text } = await readTextLimited(res, SMALL_JSON_MAX)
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
  // 只收真 refresh_token：上游偶尔把同一枚 access 也塞进 refresh_token 字段
  // （或宿主补过槽），存回去等于把下一轮刷新也毁了 —— 宁可继续用这枚刚被上游
  // 接受过的旧值。
  const fresh = stripBearer(data?.refresh_token)
  const refresh = refreshUsable(fresh, access) ? fresh : refreshToken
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
      mapSetCapped(renewed, key, { next, at: Date.now() }, 256)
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
  // 宿主的 refresh 槽可能被 access 填满（见 refreshUsable）：那种值换不回令牌，
  // 只当「没有 refresh_token」处理，别拿它每轮去撞上游换回一个 401。
  const canRenew = refreshUsable(a.refresh, a.access)
  if (a.refresh && !canRenew) dbg("refresh_slot_unusable", { shape: "same-as-access" })
  // 上游不发真 refresh_token 的账号：进入提前续期窗口后，用「滑块 + 授权码」轮换
  // 一枚新的 30 天令牌。这里**不阻塞请求**（过一次滑块要 10~40s）：后台起飞行
  // 任务，本次照用仍有效的旧令牌；宿主会收到 auth.set 推来的新令牌。
  if (!canRenew && shouldCodeRenew(a)) kickCodeRenew(client, a)
  for (let i = 0; i < 8 && canRenew; i++) {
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
  if (!canRenew) {
    if (!force && a.access && (!a.expires || Date.now() < a.expires)) return { a, didRenew: alreadyRenewed }
    // 两种「续不了期」分开说：被宿主补成 access 的槽位说明这份登录是 access-only
    //（粘贴令牌 / 上游没给 refresh_token），用户需要的是重新走一次浏览器登录。
    const err = new Error(
      a.refresh
        ? "商汤小浣熊登录态无法续期：存着的 refresh_token 与 access_token 是同一枚令牌（不是真的刷新令牌），请重新登录"
        : "商汤小浣熊登录态已过期且无 refresh_token，请重新登录",
    )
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

// F23：一次 parse / 一次 stringify 同时完成「思考档位改写 + 无损去重」。
// 旧 loader 依次调用 applyThinkingLevel 与 slimChatBody，大请求体（带图常见
// 60–300KB+）每轮被完整解析、序列化两遍。两个纯函数保留供既有测试与外部调用；
// loader 走这里。语义与两次调用逐字节一致（无改动返回 null，调用方原样转发）。
function shapeChatBody(bodyText, thinking, dedupe = false, minBytes = 1024) {
  if (typeof bodyText !== "string" || !bodyText.trim()) return null
  let body
  try {
    body = JSON.parse(bodyText)
  } catch {
    return null
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  let changed = false
  if (thinking && levelsOf(thinking).length) {
    const level = levelForEffort(body.reasoning_effort, thinking)
    if (level === "off") {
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
  }
  // MITM 2027-01-01：官方 chat 请求体不含 stream / stream_options / reasoning_effort；
  // SSE 由服务端默认返回。本地 wantsStream 在 shapeChatBody 之前已从原始 body 读取。
  for (const k of ["stream", "stream_options", "reasoning_effort"]) {
    if (k in body) {
      delete body[k]
      changed = true
    }
  }
  if (dedupe && Array.isArray(body.messages) && body.messages.length >= 2) {
    const bytes = typeof Buffer !== "undefined" ? Buffer.byteLength(bodyText, "utf8") : new TextEncoder().encode(bodyText).length
    if (bytes >= minBytes) {
      const deduped = dedupeMessages(body.messages)
      if (deduped !== body.messages) {
        body.messages = deduped
        changed = true
      }
    }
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
      // F17：目录没报 context/output 时不再凭空补 200000/64000——省略该字段，
      // 由宿主按「未知」处理，避免对外宣称一个未经厂商声明的上限。
      const ctxRaw = numOf(entry?.context_window ?? entry?.contextWindow ?? entry?.params?.context_window ?? entry?.params?.contextWindow)
      const outRaw = numOf(entry?.max_tokens ?? entry?.maxTokens ?? entry?.params?.max_tokens ?? entry?.params?.maxTokens)
      const context = ctxRaw !== undefined ? Math.floor(ctxRaw) : undefined
      const output = outRaw !== undefined ? Math.floor(outRaw) : undefined
      const baseRate = numOf(entry?.billing_multiplier)
      const effRate = numOf(entry?.billing_effective_multiplier)
      // free 只认厂商声明（skill §5：不是 rate===0）。catalog 实测带
      // billing_status: normal / discount / limited_free（2026-12-11，11 模型
      // 全有该字段）。有声明就用声明；老版本 catalog 没这字段才退回倍率判据。
      const billingStatus = String(entry?.billing_status ?? "").trim().toLowerCase()
      let rate = effRate ?? baseRate
      const free = billingStatus ? billingStatus === "limited_free" || billingStatus === "free" : rate === 0
      // F17：厂商声明 free 但没给 effective 倍率时，按活动实际倍率 0 计
      //（否则会出现 free=true 且 rate=0.5 的自相矛盾卡片）。
      if (free && effRate === undefined && rate !== undefined && rate > 0) rate = 0
      const rateWas = baseRate !== undefined && rate !== undefined && rate < baseRate ? baseRate : undefined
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
        ...(context !== undefined ? { context } : {}),
        ...(output !== undefined ? { output } : {}),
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
    const res = await hostFetch(`${base}/model_catalog`, {
      headers,
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    // F12：目录响应有界读取（2MiB）
    const payload = await readJsonLimited(res, 2 * 1024 * 1024, "模型目录", { idleMs: 10000, totalMs: 30000 })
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
    // F17：目录没报的上限不再写成 0（0 会被当「零上下文」）；缺哪项省略哪项
    limit: { ...(m.context != null ? { context: m.context } : {}), ...(m.output != null ? { output: m.output } : {}) },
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
  // F6：不把厂商信封明确给出的 expired 降级成 kept/renewed。normalizeEnvelope 对
  // 200+200001/200003 已经写了 X-Magpie-Sign-In: expired；loader 的 signInState
  // 在「刷新成功后仍被 200001 拒绝」时按 P6 只敢给 kept，旧代码无条件 set 会把
  // 权威 expired 覆盖掉，死号永远不被标过期。只保留这一种升级方向。
  const priorSignIn = String(headers.get("X-Magpie-Sign-In") || "").toLowerCase()
  if (!(priorSignIn === "expired" && String(signInHeader || "").toLowerCase() !== "expired")) {
    headers.set("X-Magpie-Sign-In", signInHeader)
  }
  const ct = (headers.get("content-type") || "").toLowerCase()
  const isJson = ct.includes("application/json")
  const isSse = ct.includes("text/event-stream")

  // 请求 stream:true 却收到 200 + JSON：客户端（AI SDK 一类）等的是 SSE 帧，
  // 原样回 JSON 会被当成空回复（skill C1）。折成单帧 SSE + [DONE]。
  if (wantsStream && isJson && res.status < 400) {
    return (async () => {
      // F12：非流式 JSON → SSE 的响应体有界读取（32MiB）
      const { text, truncated } = await readTextLimited(res, 32 * 1024 * 1024, { idleMs: 20000, totalMs: 120000 })
      if (truncated) return busyResponse(502, "商汤小浣熊上游非流式响应体超过 32MiB 上限，已拒绝改写为流式", { "X-Magpie-Sign-In": signInHeader || "kept" })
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
      // F12：JSON 模型名改写响应体有界读取（32MiB）
      const { text, truncated } = await readTextLimited(res, 32 * 1024 * 1024, { idleMs: 20000, totalMs: 120000 })
      if (truncated) return busyResponse(502, "商汤小浣熊上游 JSON 响应体超过 32MiB 上限，已拒绝改写", { "X-Magpie-Sign-In": signInHeader || "kept" })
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
  const byteLen = (s) => (typeof Buffer !== "undefined" ? Buffer.byteLength(s, "utf8") : enc.encode(s).length)
  const idleMs = Number.isFinite(idleMsOverride) ? Math.max(0, Math.floor(idleMsOverride)) : streamIdleMs()
  const totalMs = streamTotalMs()
  // F13：单行 carry 上限（默认 1MiB）。上游发一条永不换行的超长行时，旧代码的
  // buf 会无限增长；超过上限直接以错误帧结束流并取消上游 reader。
  const carryMax = Math.max(1, Math.trunc(Number(envText("RACCOON_SSE_CARRY_MAX", String(1024 * 1024))) || 1024 * 1024))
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
        // [D6] SSE 错误帧归一：数字码 / error_code / error 对象或字符串 / success:false
        // 同一口径（与 normalizeEnvelope 共用 envelopeFailureOf）。choices 只有**非空
        // 数组**才算真有内容，`choices: []` 不给错误帧豁免（skill AC9）。
        const bad = vendorErrorOf(obj)
        const hasChoices = Array.isArray(obj.choices) ? obj.choices.length > 0 : !!obj.choices
        if (bad && !hasChoices) {
          return "data: " + JSON.stringify({ error: bad })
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
        // F13 复核：上限必须覆盖「这一块刚好把该行补完并带换行」的完整行，
        // 不能只查 split 后残留的 carry（否则同一 chunk 内超长行直接放行）；
        // 按 UTF-8 字节计，与 1MiB 上限/文案一致。
        if (byteLen(buf) > carryMax || lines.some((line) => byteLen(line) > carryMax)) {
          kill(`商汤小浣熊上游 SSE 单行超过 ${carryMax} 字节上限，已中断本次回答`)
          return
        }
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

// [D6] SSE 帧内错误必须在治理层之前识别：HTTP 200 + text/event-stream 里的
// {"code":200109} / {"error_code":...} / {"success":false} / {"error_msg":...}
// 若等到 rewriteSseModel 才转 error 帧，local hold / 401 刷新 / 429 Retry-After
// 全都不会触发（200109 全局停发失效）。这里用 tee 双分支对首帧做有界预读：
// 命中错误帧 → 取消上游并把真实状态码交回主循环；未命中 → 原样流式交给下游，
// 不等待流结束，保持 SSE 语义（对首字节仅增加 ≤250ms 判定窗口）。
const SSE_PREFLIGHT_MAX_CHARS = 64 * 1024
const SSE_PREFLIGHT_FIRST_MS = 5000
const SSE_PREFLIGHT_IDLE_MS = 250
async function sseErrorGate(res) {
  if (!res || res.status !== 200 || !res.body || typeof res.body.tee !== "function") return res
  const ct = String(res.headers.get("content-type") || "").toLowerCase()
  if (!ct.includes("text/event-stream")) return res
  let peek
  let hostBranch
  try {
    ;[peek, hostBranch] = res.body.tee()
  } catch {
    return res
  }
  const reader = peek.getReader()
  const dec = new TextDecoder()
  let buf = ""
  let idleTimer = null
  let idleReject = null
  const idle = new Promise((_, rej) => { idleReject = rej })
  idle.catch(() => {})
  const arm = (ms) => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => idleReject(null), ms)
    idleTimer.unref?.()
  }
  try {
    arm(SSE_PREFLIGHT_FIRST_MS)
    while (buf.length < SSE_PREFLIGHT_MAX_CHARS) {
      const { done, value } = await Promise.race([reader.read(), idle])
      if (done) break
      arm(SSE_PREFLIGHT_IDLE_MS)
      buf += dec.decode(value, { stream: true })
      // 已出现完整 SSE 帧（空行收帧）就立刻判定，不等后续生成。
      if (/\r?\n\r?\n/.test(buf)) break
    }
  } catch {
    // 预读超时/取消：按无错误帧处理，保留 hostBranch 原样流式透传
  } finally {
    if (idleTimer) clearTimeout(idleTimer)
    try { reader.cancel().catch(() => {}) } catch {}
  }
  for (const line of buf.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue
    const d = line.slice(5).trim()
    if (!d || d === "[DONE]") continue
    let obj
    try {
      obj = JSON.parse(d)
    } catch {
      continue
    }
    const fail = envelopeFailureOf(obj)
    const hasChoices = obj && typeof obj === "object" && !Array.isArray(obj)
      ? Array.isArray(obj.choices) ? obj.choices.length > 0 : !!obj.choices
      : false
    if (fail && !hasChoices) {
      try { hostBranch.cancel().catch(() => {}) } catch {}
      const headers = { "Content-Type": "application/json" }
      if (fail.status === 401) headers["X-Magpie-Sign-In"] = "expired"
      if (fail.status === 429 && fail.rateLimited) headers["Retry-After"] = String(rateLimitRestS())
      // 200109 带 [200109] 与厂商原文，让 restrictedAnswer 全局停发 + 落盘冷却。
      return new Response(
        JSON.stringify({
          error: {
            message: `${fail.message}${fail.code === RESTRICTED_CODE ? ` [${RESTRICTED_CODE}]` : ""}`,
            type: fail.type,
            code: fail.code,
          },
        }),
        { status: fail.status, headers },
      )
    }
  }
  return new Response(hostBranch, { status: res.status, statusText: res.statusText, headers: new Headers(res.headers) })
}

// ---- Usage, Check-in & Onboarding -------------------------------------------

async function apiGetJson(path, token, extraHeaders = {}, method = "GET") {
  const res = await hostFetch(`${mainOrigin()}${path}`, {
    method,
    headers: {
      Accept: "application/json",
      Authorization: "Bearer " + stripBearer(token),
      ...extraHeaders,
    },
    signal: AbortSignal.timeout(20_000),
  })
  // F12：接口 JSON 有界读取（8MiB；超限直接报错，不把插件进程内存拖高）
  const { text, truncated } = await readTextLimited(res, 8 * 1024 * 1024, { idleMs: 15000, totalMs: 60000 })
  if (truncated) {
    const err = new Error("商汤小浣熊接口响应体超过 8MiB 上限")
    err.status = 502
    throw err
  }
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

// F11/F25：跨进程文件锁统一由 resilience.mjs 提供（withFileLock），
// topBalance / 待领状态 / 冷却落盘共用同一把锁实现。

// saveTop writes through a temp file and a rename, so a host reading it
// mid-write never sees half of it. A failed write keeps the memory copy.
// F11：整个「读盘 → 取较大值 → 写盘」在跨进程锁内完成，保证同一组发放下
// 磁盘上的最高水位只升不降（并发写入不再回退）。
function saveTop(account, grants, top) {
  try {
    const file = topBalanceFile()
    const r = withFileLock(file, () => {
      const all = readTops()
      // 「最高余额」只能往上走：同一组发放下，别的宿主进程（或另一份模块）刚写过
      // 一个更高的 top 时，写回一个更小的值会把最高水位抹掉，花费用量随即读小
      // （plugins #1030 那类「花费用量又变 0」）。同组发放取两者的较大值。
      const prev = all[account]
      const kept = prev?.grants === grants ? Number(prev?.top) : NaN
      const next = Number.isFinite(kept) && kept > 0 ? Math.max(kept, top) : top
      if (prev?.grants === grants && prev?.top === next) return
      all[account] = { grants, top: next }
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
      writeFileSync(tmp, JSON.stringify(all))
      renameSync(tmp, file)
    })
    return r.ok
  } catch {
    return false
  }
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
  // F26：无名账号不再共用空字符串键（topBalance / savedTop 会串号）；退回 token 哈希。
  const acctKey = account || "tok:" + createHash("sha256").update(String(token ?? "")).digest("hex").slice(0, 16)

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
    const key = `${acctKey}\n${grants}`
    // 每次都把磁盘上的 top 一并读进来：另一份模块实例/宿主进程可能已经见过
    // 更高的余额，只认本进程缓存会把那一截丢掉。
    const top = Math.max(avail, topBalance.get(key) ?? 0, savedTop(acctKey, grants))
    mapSetCapped(topBalance, key, top, 2048)
    saveTop(acctKey, grants, top)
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
  let dailyPct = null
  // A pool of 0 shows nothing: the account may have no daily grants at all,
  // and a "2,100 / 2,100 used" line would read the whole account as spent.
  // Credits then keeps its routing weight.
  const dailyRemain = typeof pool.daily === "number" && pool.daily > 0 ? Math.floor(pool.daily) : null
  if (dailyRemain !== null) {
    // The limit is the vendor's 300/day x 7 days, but never less than what it
    // says is left or than the unexpired daily grants in bills already add up
    // to - so a larger grant schedule reads as "0% used" instead of a negative
    // one, and the percentage stays honest.
    // F2：厂商/账单能证明的实际发放总额优先（dailyUnexpired 是未过期的 daily_grant
    // 账单之和）；账单读不到（dailyUnexpired=0）才退回 300/天 × 7 天的理论上限。
    const limit = dailyUnexpired > 0 ? Math.max(dailyRemain, dailyUnexpired) : Math.max(DAILY_POOL_CAP, dailyRemain)
    const usedPts = Math.max(0, limit - dailyRemain)
    dailyPct = limit > 0 ? (100 * usedPts) / limit : 0
    const dailySoonestAt = dailySoonestMs ? isoDateOrNull(dailySoonestMs) : null
    windows.push({
      name: "Daily pool",
      used: dailyPct,
      display: `${usedPts} / ${limit}`,
      amount: usedPts,
      limit,
      unit: "credits",
      ...(dailySoonestAt ? { runsOutAt: dailySoonestAt, runsOut: Math.min(dailyRemain, dailySoonestPts || dailyRemain) } : {}),
    })
  }

  if (grantedFromBills > 0 && grantedFromBills >= avail) {
    const used = grantedFromBills - avail
    const creditsPct = (100 * used) / grantedFromBills
    windows.push({
      name: "Credits",
      used: creditsPct,
      display: `${used} / ${grantedFromBills}`,
      amount: used,
      limit: grantedFromBills,
      unit: "credits",
      // F2：只有当 Daily pool 的「已用%」不低于 Credits 时才把 Credits 降为 aside
      //（显示不参与路由）。总余额消耗更快时（活体实测 Daily 40.8% vs Credits 88.4%），
      // Credits 必须保留路由权重，否则宿主按乐观窗口继续往快耗尽的账号上堆请求。
      ...(dailyRemain !== null && dailyPct !== null && dailyPct >= creditsPct ? { aside: true } : {}),
      ...(runsOutAt ? { runsOutAt, runsOut } : {}),
    })
  }

  // F2：余额真的为 0 而账单又读不到时，也必须给宿主一个「已耗尽」窗口，
  // 不能只给一句 balance 字符串（宿主无 used 可权衡，会继续路由）。
  if (windows.length === 0 && avail <= 0) {
    windows.push({ name: "Credits", used: 100, display: "0 credits left", amount: 1, limit: 1, unit: "credits" })
  }

  const withAvail = (out) => {
    // 非枚举：供 usage() 判断余额是否恢复（清 billing hold），不会随 {...result} 进宿主卡片
    Object.defineProperty(out, "available", { value: avail, enumerable: false, configurable: true })
    return out
  }
  if (windows.length === 0) {
    return withAvail({
      ...(plan ? { plan } : {}),
      ...(untilIso ? { until: untilIso } : {}),
      balance: `${avail} credits`,
      windows,
    })
  }
  return withAvail({
    ...(plan ? { plan } : {}),
    ...(untilIso ? { until: untilIso } : {}),
    windows,
  })
}

// S1：全插件唯一的账号键。loader / usage / checkin / 自动领取 / 冷却桶必须用同一把键，
// 否则 billing/restricted hold 在「usage 写、loader 读」两条路之间对不上。
// 字段顺序定死 accountId 优先；都没有时退回 token 哈希（绝不落到共享常量桶）。
// 令牌 → 账号键的记忆表：同一枚令牌反复问时不重复解 JWT。
const accountKeyByToken = (globalThis.__magpieRaccoonAccountKeys ??= new Map())

function accountKeyOf(a) {
  const id = String(a?.accountId || a?.uid || a?.phone || a?.name || "")
  if (id) return id
  const tok = String(a?.access || "")
  if (!tok) return "raccoon"
  const memo = accountKeyByToken.get(tok)
  if (memo) return memo
  // 0.4.26：座位只存了令牌（没有 accountId/uid/phone）时，先从令牌自带
  // 的 uid 认账号，再退到令牌哈希。旧实现只按哈希算键——30 天轮换令牌后
  // 账号键跟着变，pacing 基线、熔断桶、余额暂停全部归零重新撞限。
  const uid = extractUserId(decodeJwtClaims(tok))
  const key = uid ? `Raccoon-${uid}` : "tok:" + createHash("sha256").update(tok).digest("hex").slice(0, 16)
  accountKeyByToken.set(tok, key)
  while (accountKeyByToken.size > 512) accountKeyByToken.delete(accountKeyByToken.keys().next().value)
  return key
}
function usageAccount(a) {
  return accountKeyOf(a)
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

// F10：把厂商的 created_at 统一折算成北京日期（YYYY-MM-DD）再与 today 比较。
// 旧代码 String(created_at).slice(0,10)：UTC ISO（如 2026-12-19T16:30:00Z =
// 北京 12-20 00:30）会落到前一天，数字时间戳更直接失配 → 今日 daily_grant 被漏掉。
function beijingDateOf(value) {
  if (value == null || value === "") return ""
  const s = typeof value === "string" ? value.trim() : value
  if (typeof s === "number" || (typeof s === "string" && /^\d{10,13}$/.test(s))) {
    let ms = Number(s)
    if (!Number.isFinite(ms)) return ""
    if (ms < 1e12) ms *= 1000
    return beijingTodayKey(ms)
  }
  if (typeof s !== "string") return ""
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s)
  // 不带时区的字符串是厂商本地（北京）墙上时间：日期部分就是北京日期
  if (m && !/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(s)) return m[1]
  const ms = Date.parse(s)
  if (Number.isFinite(ms)) return beijingTodayKey(ms)
  return m ? m[1] : ""
}

function isCheckinGrantBill(item, today) {
  const pts = Math.floor(Number(item?.points) || 0)
  if (pts <= 0) return false
  if (beijingDateOf(item?.created_at) !== today) return false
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
      // F14 复核：领取脚本在 POSIX 下以 detached 启动（自成进程组），Chrome 又
      // 由脚本以 detached 启动。直接 SIGKILL 脚本会让它的 SIGTERM/exit 清理钩子
      // 来不及杀掉 Chrome 进程组 → 孤儿浏览器锁住 profile。先给整个脚本组发
      // SIGTERM，让脚本的钩子 kill(-chromePid) 并删目录；2s 后仍活着才 SIGKILL。
      const signalGroup = (sig) => {
        try {
          process.kill(-pid, sig)
        } catch (e) {
          if (e?.code === "ESRCH") {
            try { process.kill(pid, sig) } catch {}
          }
        }
      }
      signalGroup("SIGTERM")
      const t = setTimeout(() => {
        try {
          process.kill(-pid, 0)
        } catch {
          return
        }
        signalGroup("SIGKILL")
      }, 2000)
      t.unref?.()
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
  // F26：单飞键优先用账号（token 刷新后仍是同一个账号，不会新旧 token 各起一个浏览器）
  const key = deps.accountKey ? "acct:" + acctTag(deps.accountKey) : String(token).slice(-24)
  const running = autoClaimState.inflight.get(key)
  if (running) return await running
  const p = runAutoClaim(token, timeoutMs, deps).finally(() => autoClaimState.inflight.delete(key))
  autoClaimState.inflight.set(key, p)
  // 不主动淘汰 inflight：条目在 finally 自删；淘汰运行中条目会让同账号再起一个浏览器（L2）
  return await p
}

// F26：令牌改走 stdin（JSON 一行），不再放进子进程环境变量（同用户进程可读 environ）。
// 同时把出网代理选择传给子进程：direct 时清掉代理变量，显式代理时覆盖。
function childEnvForClaim() {
  const env = { ...process.env }
  delete env.RC_ACCESS_TOKEN
  env.RC_CLAIM_TOKEN_STDIN = "1"
  const p = outbound.proxy
  // M3：领取脚本是独立 Node 子进程：脚本内厂商请求用 vendor undici dispatcher，
  // Chrome 按 RACCOON_CLAIM_PROXY 加 --proxy-server/--no-proxy-server；这里同步环境
  // 代理只是 Node 24 的兜底，CDP 本机回环必须始终直连（NO_PROXY）。
  env.RACCOON_CLAIM_PROXY = p === "" ? "direct" : p || ""
  if (p === "") {
    for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"]) delete env[k]
    env.NO_PROXY = "*"
    env.NODE_USE_ENV_PROXY = "0"
  } else if (p) {
    for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) env[k] = p
    delete env.ALL_PROXY
    delete env.all_proxy
    env.NO_PROXY = "localhost,127.0.0.1,::1"
    env.no_proxy = env.NO_PROXY
    env.NODE_USE_ENV_PROXY = "1"
  }
  return env
}

async function runAutoClaim(token, timeoutMs, deps) {
  const spawnImpl = deps.spawn || spawn
  const killImpl = deps.killTree || killProcessTree
  return await new Promise((resolve) => {
    let child
    try {
      child = spawnImpl(claimRuntimeNode(), [CLAIM_SCRIPT], {
        env: childEnvForClaim(),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        ...(process.platform !== "win32" ? { detached: true } : {}),
      })
    } catch (e) {
      resolve({ ok: false, reason: String(e?.message || e) })
      return
    }
    try {
      child.stdin?.on?.("error", () => {})
      child.stdin?.end?.(JSON.stringify({ access_token: token }))
    } catch {}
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

// F26：进程内小缓存统一封顶，长期运行的宿主不会因账号数量增长而无限膨胀。
function mapSetCapped(map, key, value, cap = 512) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > cap) map.delete(map.keys().next().value)
}
function setAddCapped(set, value, cap = 512) {
  if (set.has(value)) set.delete(value)
  set.add(value)
  while (set.size > cap) set.delete(set.values().next().value)
}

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
  mapSetCapped(claimWaiting, account, day)
  return day === beijingTodayKey()
}

function setClaimWait(account, day) {
  if (!account) return
  mapSetCapped(claimWaiting, account, day)
  try {
    const file = claimWaitFile()
    withFileLock(file, () => {
      const all = readClaimWaits()
      if ((all[account] ?? "") === day) return
      if (day) all[account] = day
      else delete all[account]
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
      writeFileSync(tmp, JSON.stringify(all))
      renameSync(tmp, file)
    })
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
  const hasDailyBill = list.some((item) => String(item?.biz_type ?? "") === "daily_grant")
  if (onboardingPts > 0 && !hasRewardBill) {
    newlyGranted += onboardingPts
    if (!names.includes("桌面端首次登录奖励")) names.push("桌面端首次登录奖励")
  }
  // F9：hasDaily 供「签到前快照失败（beforeKeys=null）」时兜底判定「今日已入账」，
  // 此时增量未知，newlyGranted 仍为 0（不虚报 +N），但不再把已入账说成未入账。
  return { newlyGranted, names, hasDaily: hasDailyBill }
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
      autoClaim = await autoClaimDaily(token, Number(process.env.RACCOON_CLAIM_TIMEOUT_MS) || 240000, { accountKey: usageAccount(a) })
    } catch (e) {
      autoClaim = { ok: false, reason: String(e?.message || e) }
    }
    if (autoClaim?.ok) {
      try {
        const after = dailyClaimInfo(
          await apiGetJson("/api/web/office/v3/setting_info", token, {
            ...desktopHeaders(),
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
  const accountKey = accountKeyOf(a)
  const alreadySettled = a?.onboardingSettled || (a?.source === "desktop" && desktopOnboardingSettled.has(accountKey))
  if (!alreadySettled) {
    const grant = await claimDesktopOnboardingGrant(token)
    onboardingPts = grant.points
    if (grant.settled) {
      if (a?.source === "desktop") setAddCapped(desktopOnboardingSettled, accountKey, 512)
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

  const { newlyGranted, names, hasDaily } = settleNewGrants(beforeKeys, after, onboardingPts)

  if (newlyGranted > 0) {
    return {
      outcome: "claimed",
      credit: newlyGranted,
      message: `${names.join(" + ") || "今日积分"} +${newlyGranted}` + (claim === "claimable" ? `；${hint}` : ""),
    }
  }
  // F9：签到前账单快照没读到，但签到后的账单里已有今日 daily_grant → 如实报已入账
  //（增量未知，不宣称 +N）。旧代码只看 beforeKeys 非空时的增量，会误报「待领取/未入账」。
  if (beforeKeys === null && hasDaily) {
    return { outcome: "done", message: "今日每日积分已入账（今日发放账单已存在）" }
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
  const res = await hostFetch(`${authBase()}/login_with_authorization_code`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ authorization_code: code }),
    signal: AbortSignal.timeout(30_000),
  })
  const payload = (await readJsonLimited(res, SMALL_JSON_MAX, "授权码换取响应").catch(() => null)) ?? {}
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
  // 存下来的 refresh 必须是真刷新令牌：宿主在 refresh 为空串时会把 access 补进这个
  // 槽（见 refreshUsable 的实测），补出来的值拿去刷新必得 401 —— 与其存一枚注定
  // 换不回令牌的值，不如留空，让读的时候按「access-only」走（access 有效期内照常用，
  // 过期就明确报需要重新登录，而不是每轮 401 一轮）。
  const rt = stripBearer(refresh)
  const keepRefresh = refreshUsable(rt, access)
  if (rt && !keepRefresh) dbg("signin_refresh_equals_access", { dropped: true })
  return {
    access,
    refresh: keepRefresh ? rt : "",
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

const SESSION_HEADER_NAME = "x-magpie-raccoon-session"
const INBOUND_SESSION_HEADERS = [
  SESSION_HEADER_NAME,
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

// MITM 2027-01-01：官方 X-RACCOON-Session-ID 为 UUIDv7（毫秒时间戳前缀），
// X-RACCOON-Turn-ID 为纯 UUID，无 -turn-N 后缀（seq 309/310/320/335）。
function uuidv7(now = Date.now()) {
  const b = Buffer.alloc(16)
  let t = BigInt(now)
  for (let i = 5; i >= 0; i--) { b[i] = Number(t & 0xffn); t >>= 8n }
  randomBytes(10).copy(b, 6)
  b[6] = (b[6] & 0x0f) | 0x70
  b[8] = (b[8] & 0x3f) | 0x80
  const h = b.toString("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}
const sessionIdCache = new Map()
const turnIdCache = new Map()
function stableUuid(cache, key) {
  if (!key) return ""
  const hit = cache.get(key)
  if (hit) return hit
  const v = uuidv7()
  if (cache.size > 512) cache.clear()
  cache.set(key, v)
  return v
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

// safeTitle keeps X-RACCOON-Title inside the upstream gateway's printable-ASCII
// header contract. Raw user text can contain CJK, CR/LF, control chars or long
// strings, which the gateway rejects with 502 "Header 'X-RACCOON-Title' has
// invalid value" (seen on both codex and dsh routes). The official client uses
// "Box-Agent" whenever a title is not yet available, so fall back to it for
// non-ASCII-only input; empty input still emits no title header.
function safeTitle(text) {
  const raw = String(text ?? "")
  if (!raw.trim()) return ""
  const cleaned = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 32)
  return cleaned || "Box-Agent"
}

// sessionFor is the conversation id one request goes out under: the session the
// host names, or, when it names none, one derived from the account and the
// conversation's first user message so every turn of that conversation reuses
// the same id.
function sessionFor(headers, body, account) {
  const host = sessionFromHeaders(headers)
  if (host) return stableUuid(sessionIdCache, `host|${host}`)
  const stamp = conversationStamp(body, account)
  return stamp ? derivedSessionOf(stamp) : ""
}

// derivedSessionOf names a conversation the host gave no session for, in the
// UUIDv7 shape seen in MITM seq 309/310/320/335.
function derivedSessionOf(stamp) {
  return stableUuid(sessionIdCache, `derived|${stamp}`)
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
// gets a new one. MITM seq 309/310/320 confirms a plain UUID shared by the turn.
function turnOf(session, body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const users = messages.filter((message) => message?.role === "user")
  if (!users.length || !session) return ""
  return stableUuid(turnIdCache, `${session}|${users.length}`)
}

// ---- Plugin export ----------------------------------------------------------

export const RaccoonAuthPlugin = async ({ client, magpie } = {}, options = {}) => {
  // F5：出网统一走可注入的 fetch（options.fetch / magpie.fetch），并解析代理选择：
  // 插件选项 proxy / 环境变量 RACCOON_PROXY：留空跟随宿主，direct 直连，或显式代理 URL。
  outbound.impl = typeof options?.fetch === "function" ? options.fetch : typeof magpie?.fetch === "function" ? magpie.fetch : null
  outbound.proxy = resolveProxy(magpie, options)
  // M3：Node 路不再改宿主环境变量/全局 dispatcher；每个请求由 hostFetch 指定
  // 自己的 undici dispatcher（ProxyAgent 或 direct Agent），见文件上方 dispatcherFor。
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
      output.headers[SESSION_HEADER_NAME] = session.slice(0, 128)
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
      // F22：给 OpenCode 2.x 兼容层的 provider.warming() 用——目录预热还在途时返回 promise
      warming() {
        return catalogState.inflight || catalogState.warm?.pending || null
      },
    },
    auth: {
      provider: PROVIDER_ID,
      refreshLead: LEAD_MS,
      options: [
        {
          key: "body_dedupe",
          label: "请求体无损去重",
          description: "（默认开）只折叠逐字节完全相同的重复消息：相邻的全等消息（任意角色，含用户连发两条完全一样的内容）与重复出现的相同 system/developer 消息。已不再做「整段砍半」；删的是纯重复、不丢信息。小浣熊按输入 token 计积分，重复部分不再重复扣费。",
          default: true,
        },
        {
          key: "proxy",
          label: "出网代理",
          description: "留空 = 跟随宿主环境变量（HTTPS_PROXY）；填 direct 绕过本地代理直连；也可填 http://127.0.0.1:7897 这样的代理 URL。本地代理连接被拒（ECONNREFUSED）时会自动改直连重试一次。",
          default: "",
        },
      ],
      async refresh(auth) {
        if (auth?.type !== "oauth" || !auth.access || auth.source === "desktop") return undefined
        // 槽里的 refresh 与 access 同一枚时换不回令牌（见 refreshUsable）：上游不给
        // 真 refresh，但可以在到期前用「滑块 + 授权码」自动续 30 天（见
        // renewByAuthorizationCode）。没有进入续期窗口或续期失败才交回 undefined。
        if (!refreshUsable(auth.refresh, auth.access)) {
          if (!shouldCodeRenew(auth)) return undefined
          // 宿主主动续期：允许阻塞等滑块，但有上限，别把维护任务挂死。
          const limitMs = Number(process.env.RACCOON_RENEW_TIMEOUT_MS) || 180_000
          const next = await Promise.race([
            renewByAuthorizationCode(auth).catch(() => null),
            new Promise((r) => {
              // unref：宿主维护任务不该因为这条超时计时器吊住事件循环（测试里尤其明显）
              const t = setTimeout(() => r(null), limitMs)
              t.unref?.()
            }),
          ])
          if (!next) return undefined
          const phone = await accountPhoneOf(next.access).catch(() => "")
          return {
            access: next.access,
            refresh: next.refresh,
            expires: next.expires,
            ...(next.uid ? { uid: next.uid } : {}),
            ...(next.name ? { name: next.name } : {}),
            ...(phone ? { phone, cardName: phone } : {}),
          }
        }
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
              // body 已被读过的 Request 再 clone() 会抛 TypeError。
              // F7：旧代码把这种情况当「没有 body」继续发 —— 上游收到的是无 body
              // 的 POST（静默丢请求体）。现在明确返回 400，绝不发空 body 的 chat 请求。
              try {
                bodyText = await req.clone().text()
              } catch {
                dbg("request_body_unreadable", { method: init?.method ?? req.method ?? "" })
                return new Response(
                  JSON.stringify({
                    error: {
                      message: "商汤小浣熊插件：入参 Request 的 body 已被读取或不可读，无法转发本次请求（请传入未消费的 Request，或通过 init.body 提供请求体）",
                      type: "invalid_request_error",
                      code: "raccoon_request_body_unreadable",
                    },
                  }),
                  { status: 400, headers: { "Content-Type": "application/json", "X-Magpie-Sign-In": "kept" } },
                )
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
            // F23：思考档位改写 + 无损去重合并为一次 parse/stringify（大请求体省一遍全量
            // JSON 往返）。去重默认开，只折叠逐字节相同的重复消息，不截断历史。
            const shaped = shapeChatBody(bodyText, thinking, dedupeOn())
            if (shaped !== null) bodyText = shaped

            const sendOnce = (cred, attempt = 0) => {
              // 会话 id 从入站头读（宿主/agent 可能给了），但出网头只发桌面客户端
              // 自己那组：入站的 User-Agent / X-Forwarded-For / X-Magpie-* 一律不带。
              // 审计 BUG-G：非官方客户端头正是 200109 限制的触发条件之一。
              const inbound = new Headers(init?.headers ?? req?.headers)
              const session = sessionFor(inbound, parsedBody, cred?.uid || cred?.accountId || "")
              const headObj = orderedChatHeaders(clientChatHeaders(process.platform, process.arch), cred, session, parsedBody)
              const headers = new Headers(clientChatHeaders(process.platform, process.arch))
              // MITM 2027-01-01：官方 chat 即使返回 SSE 也发 Accept: application/json，
              // 且主对话不带 X-RACCOON-Call-Kind（仅辅助调用带 title_generate 等）。
              headers.set("Authorization", "Bearer " + cred.access)
              // 0.4.26：不发 X-RACCOON-Retry-Attempt；重试次数只进本地观测。
              if (session) {
                headers.set("X-RACCOON-Session-ID", session)
                const turn = turnOf(session, parsedBody)
                if (turn) headers.set("X-RACCOON-Turn-ID", turn)
                const title = safeTitle(firstUserText(parsedBody))
                if (title) headers.set("X-RACCOON-Title", title)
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
              const url = req ? req.url : String(input)
              const method = init?.method ?? req?.method ?? "POST"
              const mode = sidecarTransportMode()
              // 只有 chat 端点走 sidecar；目录/鉴权等非 chat 路径仍走 hostFetch。
              if (mode !== "undici" && /\/chat\/completions(?:\?|$)/.test(url)) {
                let bodyObj = null
                try {
                  bodyObj = typeof bodyText === "string" ? JSON.parse(bodyText) : null
                } catch {}
                if (!bodyObj || typeof bodyObj !== "object" || Array.isArray(bodyObj)) {
                  return new Response(
                    JSON.stringify({
                      error: { message: "商汤小浣熊sidecar 请求体不是 JSON 对象，已拒绝出网", type: "invalid_request_error", code: "raccoon_sidecar_bad_body" },
                    }),
                    { status: 400, headers: { "Content-Type": "application/json", "X-Magpie-Sign-In": "kept" } },
                  )
                }
                const timeoutS = timeoutMs > 0 ? timeoutMs / 1000 : Number(headObj["x-stainless-read-timeout"]) || 1200
                return sidecarChat(
                  { url, method, headers: headObj, body: bodyObj, timeout_s: timeoutS, signal: timed },
                  {
                    fallbackFetch: () =>
                      hostFetch(url, {
                        ...init,
                        method,
                        headers,
                        body: bodyText,
                        signal: timed,
                      }),
                  },
                )
              }
              return hostFetch(url, {
                ...init,
                method,
                headers,
                body: bodyText,
                signal: timed,
              })
            }

            // ---- 解限流链路（参考 cat-clash/1111 / magpie-marvis 0.9.0）----
            // pacing 节流 → 熔断闸 → 出网 → 401 刷新重试 → 429/5xx 退避重试
            // → 归一 429 Retry-After → 空 body 错误补文案。
            let accountKey = accountKeyOf(a)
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
            // F26：网层重试独立计数，不再与 HTTP 瞬态重试共用 attempt（网层抖动不挤占 HTTP 重试额度）
            let netAttempts = 0
            // F26：刷新成功后重发撞网层错误 → 合成 502 并跳过后续重试，避免再发一次
            let resendFailed = false
            const billingWaitMs = billingCooldownMs()
            // 0.4.26：一次请求最多换一次座位（换完再被限流就是真限流，不再来回跳）
            let seatSwitched = false

            // ---- 每日请求预算闸（RACCOON_DAILY_BUDGET，0 = 不限）----
            // 到量就本地 429 + Retry-After 指向北京时间次日零点，绝不继续盲打。
            const budgetState = budgetCheck()
            if (budgetState.blocked) {
              const secs = Math.max(1, Math.ceil(budgetState.retryAfterMs / 1000))
              dbg("daily_budget_hit", { used: budgetState.used, budget: budgetState.budget, retryAfterS: secs })
              noteOutcome("blocked")
              return busyResponse(
                429,
                `商汤小浣熊今天已用 ${budgetState.used} 个请求（RACCOON_DAILY_BUDGET=${budgetState.budget}），` +
                  `本地暂停到北京时间次日零点（还有 ${fmtRest(secs)}）。调大或设 0 可解除。`,
                { "Retry-After": String(secs), "X-Magpie-Rate-Limit-Local": "daily-budget" },
              )
            }

            // ---- 多凭据轮换：换到另一个仍可用的座位跑完这一次 ----
            // 只在 200109 限制 / 余额不足 / 短限流时触发；新座位按它自己的账号键
            // 单独记冷却，旧座位的暂停不动。令牌只在内存里用，不回写宿主。
            const rotateSeat = (reason) => {
              if (seatSwitched || !seatRotationOn()) return false
              let seat = null
              try {
                seat = pickRotationSeat(a, { accountKey })
              } catch {
                seat = null
              }
              if (!seat) return false
              markSeatRotated(seat.key)
              const from = acctTag(accountKey)
              a = {
                ...a,
                access: seat.access,
                expires: seat.expires || a.expires,
                accountId: seat.accountId || seat.key,
                phone: seat.phone || "",
                source: "seat",
              }
              accountKey = accountKeyOf(a)
              seatSwitched = true
              noteOutcome("rotated")
              dbg("seat_rotated", { from, reason, to: acctTag(accountKey) })
              return true
            }

            while (true) {
              const breaker = breakerCheck(accountKey)
              if (!breaker.allowed) {
                const secs = Math.max(1, Math.ceil(breaker.retryAfterMs / 1000))
                // F1/F8/F25：本地暂停分三类——积分余额不足 / 厂商临时限制 / 连续失败熔断
                const why =
                  breaker.reason === "billing"
                    ? `商汤小浣熊积分余额不足，本账号已暂停，请 ${secs}s 后重试`
                    : breaker.reason === "restricted"
                      ? `商汤小浣熊账号被厂商临时限制，本账号已暂停，请 ${secs}s 后重试`
                      : `商汤小浣熊请求过于频繁，已本地熔断，请 ${secs}s 后重试`
                res = busyResponse(429, why, {
                  "Retry-After": String(secs),
                  "X-Magpie-Rate-Limit-Local": breaker.reason || "breaker",
                })
                dbg("local_hold", { account: acctTag(accountKey), reason: breaker.reason || "breaker", retryAfterMs: breaker.retryAfterMs })
                break
              }

              await pacingGate(accountKey)

              // 预算按「出网次数」算：重试同样是上游看得到的请求，一起计数。
              const sent = noteOutbound(accountKey)
              if (sent.blocked) {
                const secs = Math.max(1, Math.ceil(sent.retryAfterMs / 1000))
                noteOutcome("blocked")
                dbg("daily_budget_hit", { used: sent.used, budget: sent.budget, retryAfterS: secs })
                res = busyResponse(
                  429,
                  `商汤小浣熊今天已用满 ${sent.budget} 个请求（RACCOON_DAILY_BUDGET），本地暂停到北京时间次日零点（还有 ${fmtRest(secs)}）。`,
                  { "Retry-After": String(secs), "X-Magpie-Rate-Limit-Local": "daily-budget" },
                )
                break
              }

              try {
                // 并发闸：同一账号同时在飞的请求不超过 RACCOON_CHAT_CONCURRENCY，
                // 超出的排队等槽位（pacing 只管间隔，管不了并行度）。
                res = await withAccountSlot(accountKey, () => sendOnce(a, attempt))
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
                //
                // [D1] 计费生成 POST 的连接层重发也必须过 postRetryMax() 闸门。
                // ECONNRESET / socket hang up 完全可能是「上游已收到、生成中途被断开」，
                // 再发一次就是双倍计费；同一分钟内同体连发两次又是「异常调用」风控特征。
                // 现在默认一次都不重发；显式 RACCOON_POST_RETRY_MAX>0 才恢复这条重试。
                if (postRetryMax() > 0 && netAttempts < netRetryMax()) {
                  netAttempts += 1
                  const waitMs = backoffMs(netAttempts)
                  dbg("net_retry", { account: acctTag(accountKey), netAttempts, waitMs })
                  await sleep(waitMs)
                  continue
                }
                throw e
              }

              // [sidecar] 本地 fail-closed 429：预算闸/pacing/并发闸都已在 sendOnce 前
              // 生效，但这是本地传输不可用（未触达上游），不喂给 paceFeedback /
              // breakerRecord / seatRotation，也不做任何重试。
              if (res?.headers?.get?.("X-Magpie-Rate-Limit-Local") === "sidecar-unavailable") {
                dbg("sidecar_fail_closed", { account: acctTag(accountKey), retryAfterS: res.headers.get("Retry-After") })
                break
              }

              // 200 + JSON 业务信封归一（code!==0 → 真实错误状态码）
              res = await normalizeEnvelope(res, { textPlain: !wantsStream })
              // [D6] SSE 帧内错误在治理层之前归一，使 200109 等触发既有全局停发。
              res = await sseErrorGate(res)

              if (res.status === 401 && refreshUsable(a.refresh, a.access) && a.source !== "desktop" && !didRenew) {
                let refreshed = false
                try {
                  const retryAuth = await currentAuth(client, a, true)
                  a = retryAuth.a
                  didRenew = true
                  refreshed = true
                } catch (e) {
                  if (e?.signIn !== "expired") refreshTransient = true
                }
                if (refreshed) {
                  let again = null
                  try {
                    again = await sendOnce(a, attempt)
                  } catch (e) {
                    // F26：旧代码把这里抛的网层错误吞进上面同一个 catch → 返回旧 401。
                    // 现在合成 502 + kept，并标记 resendFailed 不再重试（防双计费）。
                    if (init?.signal?.aborted || req?.signal?.aborted) throw e
                    dbg("resend_failed", { account: acctTag(accountKey), reason: String(e?.message || e).slice(0, 100) })
                    res.body?.cancel().catch(() => {})
                    resendFailed = true
                    res = busyResponse(502, `商汤小浣熊刷新登录态后重试失败：${e?.message ?? String(e)}`, { "X-Magpie-Sign-In": "kept" })
                  }
                  if (again) {
                    res.body?.cancel().catch(() => {})
                    res = await normalizeEnvelope(again, { textPlain: !wantsStream })
                  }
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
                // F8/F25：账号级 3h 暂停写进本地冷却（落盘），即使宿主不认 Retry-After，
                // 插件自身在冷却期内也不再出网。
                holdAccount(accountKey, restrictedRestS() * 1000, "restricted")
                paceFeedback(accountKey, "limited")
                noteOutcome("restricted", accountKey)
                dbg("restricted", { account: acctTag(accountKey), retryAfterS: restrictedRestS() })
                // 0.4.26：这个座位被限制了，但别的座位可能还好——换过去把本次跑完，
                // 宿主看到的是成功响应，冷却是按座位各记各的。
                if (rotateSeat("restricted")) continue
                return restricted
              }

              // F1：积分余额不足是账号级确定性错误——不重试、不按模型级 400 透传，
              // 转成 402 + Retry-After 并写本地冷却（充值或次日发放恢复后由 usage 清除）。
              if (!resendFailed && (res.status === 400 || res.status === 402 || res.status === 429)) {
                let peek = ""
                try {
                  peek = (await readTextLimited(res.clone(), 64 * 1024)).text
                } catch {}
                let peekPayload = null
                try {
                  peekPayload = JSON.parse(peek)
                } catch {}
                if (billingExhaustedSaid(peekPayload, peek)) {
                  res.body?.cancel().catch(() => {})
                  holdAccount(accountKey, billingWaitMs, "billing")
                  noteOutcome("billing", accountKey)
                  dbg("billing_exhausted", { account: acctTag(accountKey), status: res.status })
                  if (rotateSeat("billing")) continue
                  res = new Response(
                    JSON.stringify({
                      error: {
                        message: `商汤小浣熊积分余额不足（本账号已本地暂停 ${Math.round(billingWaitMs / 1000)}s，充值或次日发放恢复后自动解除）`,
                        type: "raccoon_insufficient_credits",
                        code: 402,
                      },
                    }),
                    {
                      status: 402,
                      headers: {
                        "Content-Type": "application/json",
                        "Retry-After": String(Math.max(1, Math.ceil(billingWaitMs / 1000))),
                        "X-Magpie-Sign-In": signInNow,
                        "X-Magpie-Rate-Limit-Local": "billing",
                      },
                    },
                  )
                  break
                }
              }

              // 厂商内容安全闸（400/403，无业务码）：换一个座位把这次对话跑完。
              // 换不到（或已经换过座位）就原样交给宿主——状态码、文案、错误分类
              // 都不改；也绝不写冷却、绝不进熔断：内容问题不是账号问题，写 3h
              // 冷却会把一个完全正常的账号静默停掉（本机 2026-12-30 的形态）。
              if (!resendFailed && !res.ok) {
                const guard = await safetyRejectedAnswer(res)
                if (guard) {
                  noteOutcome("rejected", accountKey)
                  dbg("safety_rejected", {
                    account: acctTag(accountKey),
                    status: res.status,
                    said: String(guard.said || "").slice(0, 80),
                  })
                  if (rotateSeat("safety")) continue
                }
              }

              // 429 / 200113 短限流：先把「你太快了」喂回 pacing（该账号基线抬升），
              // 再试换座位；换不到才走下面的本地退避重试。
              if (res.status === 429) {
                const paceBaseMs = paceFeedback(accountKey, "limited")
                noteOutcome("limited", accountKey)
                dbg("rate_limited", { account: acctTag(accountKey), paceBaseMs })
                if (rotateSeat("rate_limited")) continue
              }

              // [RA-26/D1] 计费生成 POST **绝不自动重发**。
              // 旧实现：非流式路径对 5xx/429 重发最多 retryMax()（默认 3）次。
              // 危害有两层：
              //   1) 计费生成 POST 一经发出就可能已开始扣费，重发＝双倍计费；
              //   2) 同一请求体短时间内连发 4 次，正是「异常调用」最典型的形态，
              //      直接喂给 200109 封号检测器（厂商侧看得一清二楚）。
              // 现在 chat POST 的 5xx/429 一律不重发：原样返回真实状态码 +
              // Retry-After，把重试决策交回宿主。连接层重试仍由 netRetryMax
              // 负责（那一路是「响应头都没拿到」，发送前失败的概率高得多）。
              // RACCOON_POST_RETRY_MAX 可显式放宽（默认 0）。
              const tr = classifyTransient(res.status)
              if (tr.transient && !wantsStream && attempt < postRetryMax() && !resendFailed) {
                attempt += 1
                if (res.status === 429) retried429 += 1
                noteOutcome("retries")
                const waitMs = retryAfterMsOf(res) || backoffMs(attempt)
                dbg("http_retry", { account: acctTag(accountKey), status: res.status, attempt, waitMs })
                // 丢弃的响应 body 要显式取消，否则重试风暴下连接一直挂着
                res.body?.cancel().catch(() => {})
                await sleep(waitMs)
                continue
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
              if (res.ok) {
                breakerReset(accountKey)
                paceFeedback(accountKey, "ok")
                noteOutcome("ok", accountKey)
              }
              else if (!resendFailed && (classifyTransient(res.status).transient || res.status >= 500)) breakerRecord(accountKey)

              res = await clarifyError(res, attempt)
              break
            }

            // 同 signInNow：新 token 仍 401 → kept（上游/代理问题）；刷新瞬态失败 → kept
            const signInState = authDead ? "expired" : didRenew && res.ok ? "renewed" : "kept"
            dbg("chat_done", { account: acctTag(accountKey), status: res?.status, retries: attempt, netAttempts, renewed: didRenew })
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
          // 复核：有活跃 billing hold 时必须强制新鲜查询。60s usage 成功缓存可能
          // 是余额耗尽前读到的（available>0），直接拿来会立刻 holdClear 掉刚写的
          // 暂停，让后续请求继续撞厂商。清掉该账号缓存，让下面的 available 来自
          // 本次真实响应；余额确实恢复（>0）才允许解除。
          if (holdReasonOf(usageAccount(a)) === "billing") dropUsageCache(a)
          let result
          try {
            result = await cachedQueryUsage(a.access, usageAccount(a))
          } catch (e) {
            if (isExpiredError(e) && refreshUsable(a.refresh, a.access) && a.source !== "desktop") {
              const retryAuth = await currentAuth(client, a, true)
              a = retryAuth.a
              didRenew = true
              result = await cachedQueryUsage(a.access, usageAccount(a))
            } else {
              throw e
            }
          }
          // F1/F25：余额恢复（>0）→ 清掉 billing 冷却；余额为 0 → 记 billing 冷却。
          // result.available 是非枚举字段，不会随下面的 {...result} 进宿主卡片。
          const acctKeyU = usageAccount(a)
          if (typeof result.available === "number") {
            if (result.available > 0) {
              if (holdReasonOf(acctKeyU) === "billing") holdClear(acctKeyU)
            } else {
              holdAccount(acctKeyU, billingCooldownMs(), "billing")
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
            if (isExpiredError(e) && refreshUsable(a.refresh, a.access) && a.source !== "desktop") {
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
  PROVIDER_NAME,
  FALLBACK_MODELS,
  accountKeyOf,
  usageAccount,
  setAddCapped,
  shapeChatBody,
  beijingDateOf,
  isCheckinGrantBill,
  hostFetch,
  outbound,
  resolveProxy,
  holdAccount,
  holdClear,
  holdReasonOf,
  billingExhaustedSaid,
  billingCooldownMs,
  readTextLimited,
  clientAppVersion,
  restrictedRestS,
  rateLimitRestS,
  mapSetCapped,
  withFileLock,
  withAccountSlot,
  chatConcurrencyLimit,
  slotStateOf,
  noteOutbound,
  noteOutcome,
  budgetCheck,
  usageSummary,
  dailyBudget,
  usageFile,
  readSeats,
  seatsFile,
  pickRotationSeat,
  markSeatRotated,
  seatRotationOn,
  paceFeedback,
  paceBaseOf,
  accountKeyByToken,
  childEnvForClaim,
  topBalance,
  savedTop,
  saveTop,
  topBalanceFile,
  browserSignIn,
  desktopAuthPath,
  desktopAuthCandidates,
  sameAccount,
  refreshUsable,
  codeRenewLeadMs,
  shouldCodeRenew,
  renewByAuthorizationCode,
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
  safetyRejectedSaid,
  safetyRejectedAnswer,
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
  postRetryMax,
  chatTimeoutMs,
  nonStreamTimeoutMs,
  CLAIM_OPENED,
  DAILY_CLAIM_HINT,
  CLAIM_PAGE,
  sidecarChat,
  sidecarTransportMode,
  sidecarFailClosedResponse,
  closeSidecar,
  resetSidecar,
  sidecarState,
  redactSensitive,
  encodeNdjson,
  decodeNdjsonLine,
  responseFromFrames,
  SidecarUnavailableError,
  envelopeFailureOf,
  vendorErrorOf,
  sseErrorGate,
  safeTitle,
  firstUserText,
  orderedChatHeaders,
}

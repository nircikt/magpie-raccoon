// sidecar.mjs —— chat 出网的 Python sidecar 传输层（0.4.28）。
//
// Node 侧只做 NDJSON 编解码、串行队列与生命周期管理；真正的 HTTP/TLS 指纹由
// 随插件发布的 python/box_agent_bridge.py（openai-python / httpx 同栈）产生。
// 治理层（预算闸、pacing、熔断、seatRotation、计费 POST 不重发）仍留在 index.mjs，
// 本模块不改变任何治理决策。
//
// 协议（与 py-bridge 智能体逐字段对齐）：
//   Node → Python stdin NDJSON:
//     {"id":"...","url":"...","method":"POST","headers":{...},"body":{...},"timeout_s":1200.0}
//   Python → Node stdout NDJSON:
//     {"id":"...","type":"headers","status":200,"headers":[[k,v],...]}
//     {"id":"...","type":"chunk","data":"<utf-8 原始 SSE/响应文本块>"}
//     {"id":"...","type":"end"}
//     {"id":"...","type":"error","code":"...","message":"..."}
//
// 关键不变量（skill Y 章）：
//   · Y4：busy 只归 pump/finishTask，重建进程绝不清 busy；串行队列保证一条 stdin/stdout
//     上永远只有一个在途请求，且响应按 id 严格匹配。
//   · Y5：缺 end 标记/异常退出不把残余数据当完整 200；首块到达前失败可 fail-closed 429，
//     首块到达后失败以 controller.error 中断流，绝不静默截断。
//   · Y6：stdin/stderr 挂空监听防 uncaughtException，detach 后再 kill，close() 不 respawn。
//   · Y7：spawn 注入 PYTHONUTF8=1 / PYTHONIOENCODING=utf-8 强制 UTF-8 管道。
//   · Y8：下游 cancel 杀掉当前子进程防止孤儿上游请求；迟到 cancel 有 done 守卫。
//   · 计费 POST 不重发：sidecar 不可用/协议错一律本地 429 fail-closed，不因网层错误重发。

import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { busyResponse } from "./resilience.mjs"

const DEFAULT_TIMEOUT_S = 1200.0
const MAX_QUEUE = 64
const MAX_NDJSON_LINE = 32 * 1024 * 1024
const WATCHDOG_GRACE_MS = 10_000

export class SidecarUnavailableError extends Error {
  constructor(message, { reason = "unavailable", retryAfter = 60, detail = "" } = {}) {
    super(message)
    this.name = "SidecarUnavailableError"
    this.code = "MAGPIE_SIDECAR_UNAVAILABLE"
    this.sidecarUnavailable = true
    this.reason = reason
    this.retryAfter = retryAfter
    this.detail = redactSensitive(detail)
  }
}

// ---- 脱敏：Authorization / Bearer / JWT / Cookie / 混排长串一律打码 ------------

const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g
const BEARER_RE = /(Bearer\s+)[^\s,;"'\\]+/gi
const KV_RE =
  /\b(authorization|set-cookie|cookie|access[_-]?token|refresh[_-]?token|token|secret|password|msessionid|session[_-]?id)\s*[:=]\s*"?([^\s,;"'\\}]+)/gi
const LONG_BLOB_RE = /\b[A-Za-z0-9_\-+/=]{40,}\b/g

export function redactSensitive(value) {
  let s = String(value ?? "")
  s = s.replace(JWT_RE, "[redacted]")
  s = s.replace(BEARER_RE, "$1[redacted]")
  s = s.replace(KV_RE, "$1=[redacted]")
  s = s.replace(LONG_BLOB_RE, (m) =>
    /^[0-9a-f]{32,}$/i.test(m) || /[+/=]/.test(m) || (/[A-Z]/.test(m) && /[a-z]/.test(m) && /\d/.test(m))
      ? "[redacted]"
      : m,
  )
  return s
}

function debugOn() {
  const v = String(process.env.RACCOON_DEBUG ?? "").trim().toLowerCase()
  return v === "1" || v === "true" || v === "yes" || v === "on"
}

function dbg(event, fields = {}) {
  if (!debugOn()) return
  try {
    const safe = {}
    for (const [k, v] of Object.entries(fields)) {
      if (/token|access|refresh|auth|cookie|secret|phone|password/i.test(k)) continue
      safe[k] = typeof v === "string" ? redactSensitive(v).slice(0, 300) : v
    }
    console.error("[raccoon] " + JSON.stringify({ t: new Date().toISOString(), event, ...safe }))
  } catch {}
}

// ---- 开关与共享状态 -----------------------------------------------------------
// 状态挂 globalThis：magpie 的网关/GUI 会分别加载插件，模块级状态会让两个加载副本
// 各自起一条子进程、各自排队（与 resilience.mjs / governance.mjs 同一坑）。

export function isTestRuntime() {
  return Boolean(process.env.NODE_TEST_CONTEXT) ||
    process.execArgv.some((a) => a === "--test" || a.startsWith("--test-"))
}

export function transportMode() {
  const raw = String(process.env.RACCOON_TRANSPORT ?? "").trim().toLowerCase()
  if (raw === "python-sidecar" || raw === "stub" || raw === "undici") return raw
  // 生产默认 python-sidecar；离线测试默认 stub（走既有 mock fetch，不打真 Python）。
  return isTestRuntime() ? "stub" : "python-sidecar"
}
export const sidecarTransportMode = transportMode

export const bridgeScript = () =>
  String(process.env.RACCOON_BRIDGE_SCRIPT ?? "").trim() ||
  join(dirname(fileURLToPath(import.meta.url)), "python", "box_agent_bridge.py")

// 同栈 Python 运行时（openai 2.8.0 / httpx 0.28.1 / CPython 3.12.13）解析顺序：
//   显式环境变量 → 插件目录/cwd 向上发现 → 本机已部署的同栈运行时 → "python"。
// PYTHONPATH 同理自动注入，避免子进程落到系统 3.13 或缺失依赖。
const LOCAL_RUNTIME = {
  python: ["D:\\DSH NEXT", "Harness", "workspace", "default-workspace", "magpie-raccoon", "runtime", "python", "cpython-3.12.13-windows-x86_64-none", "python.exe"].join("\\"),
  pythonpath: ["D:\\DSH NEXT", "Harness", "workspace", "default-workspace", "magpie-raccoon", "runtime", "py312", "Lib", "site-packages"].join("\\"),
}
const pyExe = () => (process.platform === "win32" ? "python.exe" : join("bin", "python3.12"))
let discovered = null
function discoverRuntime() {
  if (discovered !== null) return discovered
  const probe = (base) => {
    const py = join(base, "runtime", "python", `cpython-3.12.13-${process.platform}-${process.arch}`, pyExe())
    const sp = join(base, "runtime", "py312", "Lib", "site-packages")
    return existsSync(py) && existsSync(sp) ? { python: py, pythonpath: sp } : null
  }
  const found = [process.cwd(), dirname(fileURLToPath(import.meta.url))].reduce((acc, start) => {
    if (acc) return acc
    let dir = start
    for (let i = 0; i < 8; i++) {
      for (const base of [dir, join(dir, "magpie-raccoon")]) {
        const hit = probe(base)
        if (hit) return hit
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    return null
  }, null)
  if (found) discovered = found
  else if (existsSync(LOCAL_RUNTIME.python) && existsSync(LOCAL_RUNTIME.pythonpath)) discovered = LOCAL_RUNTIME
  else discovered = {}
  return discovered
}
export const bridgePython = () =>
  String(process.env.RACCOON_BRIDGE_PYTHON ?? "").trim() || discoverRuntime().python || "python"
export const bridgePythonPath = () =>
  String(process.env.RACCOON_BRIDGE_PYTHONPATH ?? "").trim() || discoverRuntime().pythonpath || ""

const shared = (globalThis.__magpieRaccoonSidecar ??= {
  proc: null,
  active: null,
  tail: Promise.resolve(),
  busy: false,
  queue: 0,
  generation: 0,
  seq: 0,
  closed: false,
  exitHook: false,
})
if (!(shared.tail instanceof Promise)) shared.tail = Promise.resolve()

function nextId() {
  // 串行队列里最多 1 个在途请求；按 generation + 循环序号复用 id，避免无限增长。
  shared.seq = (shared.seq + 1) % 1_000_000
  return `${shared.generation}-${shared.seq}`
}

export function sidecarFailClosedResponse(err) {
  const retryAfter = Math.max(1, Math.ceil(Number(err?.retryAfter) || 60))
  const reason = redactSensitive(err?.message || "sidecar unavailable").slice(0, 200)
  return busyResponse(
    429,
    `商汤小浣熊Python sidecar 不可用，已本地 fail-closed（${reason}）；` +
      `请检查 RACCOON_BRIDGE_PYTHON / RACCOON_BRIDGE_SCRIPT，或显式设置 RACCOON_TRANSPORT=undici 回退。`,
    {
      "Retry-After": String(retryAfter),
      "X-Magpie-Rate-Limit-Local": "sidecar-unavailable",
      "X-Magpie-Sign-In": "kept",
    },
  )
}

const timeoutError = (message = "商汤小浣熊Python sidecar 请求超时") => {
  const e = new Error(redactSensitive(message))
  e.name = "TimeoutError"
  return e
}
const abortError = () => {
  const e = new Error("aborted")
  e.name = "AbortError"
  return e
}

// ---- NDJSON 编解码 ------------------------------------------------------------

export const encodeNdjson = (obj) => JSON.stringify(obj) + "\n"
export const decodeNdjsonLine = (line) => {
  const s = String(line ?? "").replace(/\r$/, "")
  if (!s) return null
  return JSON.parse(s)
}

/** 把协议帧数组还原成 Response（stub 注入与单测复用同一套构造逻辑）。 */
export function responseFromFrames(frames) {
  let status = 200
  let headers = []
  let body = ""
  for (const frame of Array.isArray(frames) ? frames : []) {
    if (!frame || typeof frame !== "object") continue
    if (frame.type === "headers") {
      status = Number(frame.status) || 200
      headers = Array.isArray(frame.headers) ? frame.headers : []
    } else if (frame.type === "chunk") {
      body += String(frame.data ?? "")
    } else if (frame.type === "error" && String(frame.code || "") === "http_error") {
      body += String(frame.message ?? "")
    }
  }
  const h = new Headers()
  for (const pair of headers) {
    if (Array.isArray(pair) && pair.length >= 2) {
      try { h.append(String(pair[0]), String(pair[1])) } catch {}
    }
  }
  h.delete("content-encoding")
  h.delete("content-length")
  return new Response(body, { status, headers: h })
}

// ---- 子进程生命周期 -----------------------------------------------------------

function installExitHook() {
  if (shared.exitHook) return
  shared.exitHook = true
  process.once("exit", () => {
    const proc = shared.proc
    if (proc && !proc.closed) {
      proc.closed = true
      try { proc.child.kill?.() } catch {}
    }
  })
}

function detachAndKill(proc, reason) {
  if (!proc || proc.closed) return
  proc.closed = true
  if (shared.proc === proc) shared.proc = null
  const child = proc.child
  // Y6：先摘引用、给所有管道挂空错误监听，再 kill，避免 ECONNRESET 冒泡成 uncaughtException。
  try { child.stdin?.on?.("error", () => {}) } catch {}
  try { child.stdout?.on?.("error", () => {}) } catch {}
  try { child.stderr?.on?.("error", () => {}) } catch {}
  try { child.stdin?.end?.() } catch {}
  for (const [emitter, event, handler] of proc.handlers?.listeners ?? []) {
    try { emitter.removeListener?.(event, handler) } catch {}
  }
  try { child.kill?.() } catch {}
  dbg("sidecar_kill", { generation: proc.generation, reason: redactSensitive(reason) })
}

function finishActive(active, outcome) {
  if (!active || active.done) return
  active.done = true
  if (active.timeoutTimer) clearTimeout(active.timeoutTimer)
  if (active.signal && active.abortHandler) {
    try { active.signal.removeEventListener("abort", active.abortHandler) } catch {}
  }
  if (shared.active === active) shared.active = null
  if (active.proc?.active === active) active.proc.active = null
  if (outcome.kind === "unavailable" || outcome.kind === "protocol") {
    const err = outcome.error || new SidecarUnavailableError("sidecar 协议异常", { reason: "protocol" })
    dbg("sidecar_fail_closed", { id: active.id, reason: err.reason || outcome.kind })
    active.resolve(sidecarFailClosedResponse(err))
  } else if (outcome.kind === "timeout" || outcome.kind === "abort") {
    active.reject(outcome.error)
  }
  // "ok"：Response 已在 openBody 时 resolve，这里只清状态。
}

function failStream(active, error) {
  if (!active || active.done) return
  try { active.bodyController?.error(error) } catch {}
  finishActive(active, { kind: "ok" })
}

function openBody(active) {
  if (active.bodyOpened) return
  active.bodyOpened = true
  const { status, headers: pairs } = active.headersEvent
  const headers = new Headers()
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length < 2) continue
    try { headers.append(String(pair[0]), String(pair[1])) } catch {}
  }
  // 重建 body：原压缩头与长度头一律删除（skill U2）。
  headers.delete("content-encoding")
  headers.delete("content-length")
  const noBody = status === 204 || status === 205 || status === 304
  const enc = new TextEncoder()
  const stream = noBody
    ? null
    : new ReadableStream({
        start(controller) {
          active.bodyController = controller
        },
        cancel() {
          // Y8：下游主动取消，杀掉当前进程防止孤儿上游请求；迟到 cancel 由 done 守卫。
          if (!active.done) {
            finishActive(active, { kind: "abort", error: abortError() })
            detachAndKill(active.proc, "body-cancel")
          }
        },
      })
  active.resolve(new Response(stream, { status, headers }))
}

function enqueueText(active, text) {
  if (!active.bodyController || active.done) return
  try { active.bodyController.enqueue(new TextEncoder().encode(String(text))) } catch {}
}

function closeBody(active) {
  if (active.done) return
  finishActive(active, { kind: "ok" })
  try { active.bodyController?.close() } catch {}
}

function handleLine(proc, active, line) {
  let msg
  try {
    msg = decodeNdjsonLine(line)
  } catch {
    dbg("sidecar_bad_ndjson", { id: active.id })
    finishActive(active, {
      kind: "protocol",
      error: new SidecarUnavailableError("sidecar 输出不是合法 NDJSON", { reason: "protocol" }),
    })
    detachAndKill(proc, "bad-ndjson")
    return
  }
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    finishActive(active, {
      kind: "protocol",
      error: new SidecarUnavailableError("sidecar 帧形状非法", { reason: "protocol" }),
    })
    detachAndKill(proc, "bad-frame")
    return
  }
  // id 不匹配：忽略残留/串包帧，不误把它当本请求结果（Y4）。
  if (String(msg.id ?? "") !== active.id) {
    dbg("sidecar_orphan_frame", { active: active.id, got: String(msg.id ?? "").slice(0, 40) })
    return
  }
  const protocolFail = (why) => {
    dbg("sidecar_protocol_error", { id: active.id, why })
    finishActive(active, {
      kind: "protocol",
      error: new SidecarUnavailableError(`sidecar 协议错误：${why}`, { reason: "protocol" }),
    })
    detachAndKill(proc, `protocol:${why}`)
  }
  switch (msg.type) {
    case "headers":
      if (active.headersEvent || active.bodyOpened) return protocolFail("duplicate-headers")
      if (!Number.isInteger(msg.status) || msg.status < 100 || msg.status > 599 || !Array.isArray(msg.headers)) {
        return protocolFail("bad-headers")
      }
      active.headersEvent = { status: msg.status, headers: msg.headers }
      return
    case "chunk":
      if (!active.headersEvent) return protocolFail("chunk-before-headers")
      if (typeof msg.data !== "string") return protocolFail("bad-chunk")
      openBody(active)
      enqueueText(active, msg.data)
      return
    case "end":
      if (!active.headersEvent) return protocolFail("end-before-headers")
      openBody(active)
      closeBody(active)
      return
    case "error": {
      const code = String(msg.code ?? "internal")
      const message = String(msg.message ?? "sidecar error")
      if (code === "http_error" && active.headersEvent) {
        // 4xx/5xx：Python 先发 headers 再发 http_error（message 为原始响应体文本），
        // 按真实状态码 + 原始 body 还原 Response，交回 index.mjs 的既有治理层。
        openBody(active)
        enqueueText(active, message)
        closeBody(active)
      } else if (code === "timeout") {
        finishActive(active, { kind: "timeout", error: timeoutError(message) })
        detachAndKill(proc, "timeout")
      } else {
        dbg("sidecar_error", { id: active.id, code, message })
        finishActive(active, {
          kind: "unavailable",
          error: new SidecarUnavailableError(`Python sidecar 请求失败：${code}`, { reason: code, detail: message }),
        })
        detachAndKill(proc, code)
      }
      return
    }
    default:
      return protocolFail(`unknown-type:${String(msg.type ?? "").slice(0, 40)}`)
  }
}

function ensureProc(spawnImpl) {
  installExitHook()
  const python = bridgePython()
  const script = bridgeScript()
  // 真实 spawn 才校验脚本落盘；测试注入的 fake spawnImpl 走同一协议层但不需要磁盘脚本。
  if (spawnImpl === spawn && !existsSync(script)) {
    throw new SidecarUnavailableError("Python sidecar 脚本缺失，已 fail-closed", {
      reason: "script_missing",
      detail: script.split(/[\\/]/).pop() || "box_agent_bridge.py",
    })
  }
  const env = { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" }
  const pythonpath = bridgePythonPath()
  if (pythonpath) env.PYTHONPATH = pythonpath
  let child
  try {
    child = spawnImpl(python, [script], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env,
    })
  } catch (e) {
    throw new SidecarUnavailableError("Python sidecar 启动失败，已 fail-closed", {
      reason: "spawn_failed",
      detail: String(e?.code || e?.message || e),
    })
  }
  const generation = ++shared.generation
  const proc = {
    child,
    generation,
    closed: false,
    active: null,
    stdoutBuf: "",
    stderrBuf: "",
    handlers: { listeners: [], onLine: null },
  }
  shared.proc = proc
  const add = (emitter, event, handler) => {
    emitter.on(event, handler)
    proc.handlers.listeners.push([emitter, event, handler])
  }
  const onSpawnError = (e) => {
    dbg("sidecar_spawn_error", { generation, reason: String(e?.code || e?.message || "error") })
    const active = proc.active
    if (active && !active.done) {
      finishActive(active, {
        kind: "unavailable",
        error: new SidecarUnavailableError("Python sidecar 启动失败（解释器不可用）", {
          reason: "python_missing",
          detail: String(e?.code || e?.message || e),
        }),
      })
    }
    detachAndKill(proc, "spawn-error")
  }
  const onClose = (code, signal) => {
    if (proc.closed) return
    dbg("sidecar_exit", { generation, code, signal })
    const active = proc.active
    proc.closed = true
    if (shared.proc === proc) shared.proc = null
    for (const [emitter, event, handler] of proc.handlers.listeners) {
      try { emitter.removeListener?.(event, handler) } catch {}
    }
    if (active && !active.done) {
      // Y5：缺 end 标记的退出绝不当完整 200；首块前 fail-closed 429，首块后中断流。
      if (active.bodyOpened) {
        failStream(active, new Error("Python sidecar 进程退出，响应体被截断"))
      } else {
        finishActive(active, {
          kind: "unavailable",
          error: new SidecarUnavailableError("Python sidecar 进程异常退出，响应未完成", {
            reason: "process_exit",
            detail: `code=${code} signal=${signal}`,
          }),
        })
      }
    }
  }
  add(child, "error", onSpawnError)
  add(child, "close", onClose)
  add(child, "exit", () => {}) // 保留引用，防止 kill 时无监听
  add(child.stdout, "error", () => {})
  add(child.stderr, "error", () => {})
  proc.handlers.onLine = (line) => {
    const active = proc.active
    if (active && !active.done) handleLine(proc, active, line)
  }
  add(child.stdout, "data", (buf) => {
    proc.stdoutBuf += buf.toString("utf8")
    let nl
    while ((nl = proc.stdoutBuf.indexOf("\n")) >= 0) {
      let line = proc.stdoutBuf.slice(0, nl)
      proc.stdoutBuf = proc.stdoutBuf.slice(nl + 1)
      if (line.endsWith("\r")) line = line.slice(0, -1)
      if (!line) continue
      if (line.length > MAX_NDJSON_LINE) {
        dbg("sidecar_oversize_line", { generation })
        onClose("ndjson-overflow", null)
        return
      }
      proc.handlers.onLine?.(line)
      if (proc.closed) return
    }
    if (proc.stdoutBuf.length > MAX_NDJSON_LINE) onClose("ndjson-overflow", null)
  })
  // stderr 全程脱敏：即便 RACCOON_DEBUG 关闭也消费掉，绝不把原始 stderr 透到宿主日志。
  add(child.stderr, "data", (buf) => {
    const clean = redactSensitive(buf.toString("utf8")).replace(/[\r\n]+$/g, "").slice(0, 400)
    if (clean) dbg("sidecar_stderr", { generation, text: clean })
  })
  dbg("sidecar_spawn", { generation })
  return proc
}

/** 串行队列：busy 只归 pump，重建进程绝不清 busy（skill Y4）。 */
function enqueue(fn) {
  if (shared.closed) {
    return Promise.resolve(sidecarFailClosedResponse(new SidecarUnavailableError("sidecar 已停用")))
  }
  if (shared.queue >= MAX_QUEUE) {
    return Promise.resolve(sidecarFailClosedResponse(new SidecarUnavailableError("sidecar 排队已满", { retryAfter: 5 })))
  }
  shared.queue += 1
  const run = shared.tail.then(async () => {
    shared.queue -= 1
    if (shared.closed) {
      return sidecarFailClosedResponse(new SidecarUnavailableError("sidecar 已停用"))
    }
    shared.busy = true
    try {
      return await fn()
    } finally {
      shared.busy = false
    }
  })
  shared.tail = run.catch(() => {})
  return run
}

function runSidecarRequest(request, options) {
  if (!request || typeof request !== "object" || typeof request.url !== "string" || !request.url) {
    return Promise.resolve(sidecarFailClosedResponse(new SidecarUnavailableError("sidecar 请求形状非法")))
  }
  const spawnImpl = options?.spawnImpl ?? globalThis.__MAGPIE_BRIDGE_SPAWN__ ?? spawn
  let proc = shared.proc
  if (!proc || proc.closed) {
    try {
      proc = ensureProc(spawnImpl)
    } catch (e) {
      if (e instanceof SidecarUnavailableError) {
        dbg("sidecar_unavailable", { reason: e.reason })
        return Promise.resolve(sidecarFailClosedResponse(e))
      }
      dbg("sidecar_unavailable", { reason: "spawn_exception" })
      dbg("sidecar_spawn_exception", { reason: String(e?.code || e?.message || e) })
      return Promise.resolve(sidecarFailClosedResponse(new SidecarUnavailableError("sidecar 启动异常", { detail: String(e?.message || e) })))
    }
  }
  const id = nextId()
  const timeoutS = Number(request.timeout_s) > 0 ? Number(request.timeout_s) : DEFAULT_TIMEOUT_S
  const graceMs = Number.isFinite(options?.watchdogGraceMs) ? Math.max(0, options.watchdogGraceMs) : WATCHDOG_GRACE_MS
  return new Promise((resolve, reject) => {
    const active = {
      id,
      proc,
      resolve,
      reject,
      done: false,
      headersEvent: null,
      bodyOpened: false,
      bodyController: null,
      timeoutTimer: null,
      abortHandler: null,
      signal: request.signal,
    }
    shared.active = active
    proc.active = active
    const onAbort = () => {
      if (active.done) return
      dbg("sidecar_abort", { id })
      finishActive(active, { kind: "abort", error: abortError() })
      detachAndKill(proc, "abort")
    }
    if (request.signal) {
      if (request.signal.aborted) {
        onAbort()
        return
      }
      active.abortHandler = onAbort
      request.signal.addEventListener("abort", onAbort, { once: true })
    }
    active.timeoutTimer = setTimeout(() => {
      if (active.done) return
      dbg("sidecar_timeout", { id, timeoutS })
      finishActive(active, { kind: "timeout", error: timeoutError() })
      detachAndKill(proc, "timeout")
    }, Math.ceil(timeoutS * 1000) + graceMs)
    active.timeoutTimer.unref?.()
    const line = encodeNdjson({
      id,
      url: request.url,
      method: request.method || "POST",
      headers: request.headers || {},
      body: request.body,
      timeout_s: timeoutS,
    })
    try {
      proc.child.stdin.write(line, "utf8", (err) => {
        if (err && !active.done) {
          dbg("sidecar_write_failed", { id, reason: String(err?.code || "error") })
          finishActive(active, {
            kind: "unavailable",
            error: new SidecarUnavailableError("sidecar stdin 写入失败", { reason: "stdin_error" }),
          })
          detachAndKill(proc, "stdin-error")
        }
      })
    } catch (e) {
      finishActive(active, {
        kind: "unavailable",
        error: new SidecarUnavailableError("sidecar stdin 不可用", { reason: "stdin_error", detail: String(e) }),
      })
      detachAndKill(proc, "stdin-exception")
    }
  })
}

async function callStub(request, options) {
  const hook = globalThis.__MAGPIE_BRIDGE_STUB__
  if (typeof hook === "function") {
    const out = await hook(request, options)
    if (out instanceof Response) return out
    if (Array.isArray(out)) return responseFromFrames(out)
    return out
  }
  if (typeof options?.fallbackFetch === "function") return options.fallbackFetch(request)
  throw new SidecarUnavailableError("stub 模式未注入 __MAGPIE_BRIDGE_STUB__ 且无 fallbackFetch")
}

/**
 * chat 出网统一入口。
 *   · python-sidecar：常驻 Python 子进程 NDJSON 协议；
 *   · stub：全局钩子 __MAGPIE_BRIDGE_STUB__，未注入时走 fallbackFetch（离线回归）；
 *   · undici：调用方不应到达这里，保留 fallbackFetch 兜底。
 */
export function sidecarChat(request, options = {}) {
  const mode = transportMode()
  if (mode === "stub") return callStub(request, options)
  if (mode === "undici") {
    return typeof options.fallbackFetch === "function"
      ? options.fallbackFetch(request)
      : Promise.reject(new Error("undici 模式未提供 fallbackFetch"))
  }
  return enqueue(() => runSidecarRequest(request, options))
}

export function closeSidecar({ disable = false } = {}) {
  if (disable) shared.closed = true
  const active = shared.active
  if (active && !active.done) {
    finishActive(active, {
      kind: "unavailable",
      error: new SidecarUnavailableError("sidecar 已关闭", { reason: "closed" }),
    })
  }
  detachAndKill(shared.proc, "close")
}

/** 测试用：关停并恢复默认可启动状态。 */
export function resetSidecar() {
  closeSidecar()
  shared.closed = false
  shared.tail = Promise.resolve()
  shared.queue = 0
  shared.active = null
}

export function sidecarState() {
  return {
    mode: transportMode(),
    alive: Boolean(shared.proc && !shared.proc.closed),
    busy: shared.busy,
    generation: shared.generation,
    queue: shared.queue,
    activeId: shared.active?.id ?? null,
    closed: shared.closed,
    python: bridgePython(),
    script: bridgeScript(),
  }
}

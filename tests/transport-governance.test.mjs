// tests/transport-governance.test.mjs —— D1/D5/D6 + sidecar 与治理层集成回归（全离线）。
import { test } from "node:test"
import assert from "node:assert/strict"
import { PassThrough } from "node:stream"
import { EventEmitter } from "node:events"
import { fileURLToPath } from "node:url"
import { RaccoonAuthPlugin, _internal as I } from "../index.mjs"
import { __resetResilienceState, holdReasonOf, breakerCheck } from "../resilience.mjs"
import { __resetGovernanceState, readUsage } from "../governance.mjs"

const S = await import(new URL("../sidecar.mjs", import.meta.url).href)
const CHAT_URL = "https://xiaohuanxiong.com/api/web/llm/v2/chat/completions"
const CATALOG = { data: { categories: [{ models: [{ name: "sn-x", display_name: "sn-x", tags: [] }] }] } }
const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } })
const sseRes = (text) => new Response(text, { status: 200, headers: { "Content-Type": "text/event-stream" } })
let tokenSeq = 0

function cleanEnv(extra = {}) {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  process.env.RACCOON_RETRY_BASE_MS = "10"
  process.env.RACCOON_RETRY_CAP_MS = "20"
  process.env.RACCOON_AUTO_CLAIM = "0"
  Object.assign(process.env, extra)
}

function resetState() {
  __resetResilienceState()
  __resetGovernanceState()
  S.resetSidecar()
}

function chatReq(stream = false, model = "sn-x") {
  return new Request(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model, stream, messages: [{ role: "user", content: "hi" }] }),
    headers: { "Content-Type": "application/json" },
  })
}

async function loaderFor(chatFetch) {
  // 离线：绝不真起浏览器过滑块（非 JWT 假 token 会触发 shouldCodeRenew）。
  globalThis.__magpieRaccoonCaptchaSolver = async () => ""
  const plugin = await RaccoonAuthPlugin({ client: { auth: { set: async () => {} } }, magpie: { option: () => undefined } })
  const access = "tok-tg-" + ++tokenSeq
  const auth = { type: "oauth", access, refresh: "", expires: Date.now() + 3600_000, uid: "u-tg-" + tokenSeq, accountId: "acct-tg-" + tokenSeq }
  const loaded = await plugin.auth.loader(async () => auth)
  const real = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input, init) => {
    const u = String(input?.url ?? input)
    calls.push({ u, init })
    if (u.includes("/model_catalog")) return jsonRes(CATALOG)
    return chatFetch(input, init, u)
  }
  return { loaded, auth, access, calls, restore() { globalThis.fetch = real; delete globalThis.__magpieRaccoonCaptchaSolver } }
}

async function send(loaded, req) {
  return loaded.fetch(req, { body: await req.clone().text() })
}

function makeFakeBridge(onRequest) {
  const children = []
  const requests = []
  const spawnImpl = (python, args, opts) => {
    const child = Object.assign(new EventEmitter(), {
      python, args, opts,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      killed: false,
      kill() { this.killed = true; return true },
    })
    children.push(child)
    let buf = ""
    child.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8")
      let nl
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (!line) continue
        const req = JSON.parse(line)
        requests.push(req)
        const emit = (frame) => {
          if (!child.closed) child.stdout.write(JSON.stringify(frame) + "\n")
        }
        Promise.resolve(onRequest?.(req, emit, child)).catch((e) => emit({ id: req.id, type: "error", code: "internal", message: String(e) }))
      }
    })
    return child
  }
  return { spawnImpl, children, requests }
}

async function readAll(res) {
  const reader = res.body?.getReader?.()
  if (!reader) return { status: res.status, headers: res.headers, text: await res.text() }
  const dec = new TextDecoder()
  let text = ""
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    text += dec.decode(value, { stream: true })
  }
  return { status: res.status, headers: res.headers, text: text + dec.decode() }
}

test("G1 D5：HTTP 200 的六类假成功信封全部归一为真实错误状态码", async () => {
  cleanEnv()
  resetState()
  const cases = [
    [{ success: false, message: "denied" }, 400],
    [{ code: "AUTH_UNAUTHORIZED", message: "login expired" }, 401],
    [{ error_code: "BAD_MODEL", error_msg: "unknown model" }, 400],
    [{ error: { message: "session expired" } }, 401],
    [{ error: "boom" }, 400],
    [{ code: 200109, message: "检测到异常调用" }, 429],
    [{ code: 200113, message: "短时间内使用量较高" }, 429],
    [{ code: "ok", model: "sn-x", choices: [] }, 200],
  ]
  for (const [payload, want] of cases) {
    const fail = I.envelopeFailureOf(payload)
    if (want === 200) assert.equal(fail, null, JSON.stringify(payload))
    else assert.equal(fail?.status, want, JSON.stringify(payload))
  }
  const h = await loaderFor(async () => jsonRes({ success: false, code: "AUTH_UNAUTHORIZED", message: "token expired" }, 200))
  try {
    const req = chatReq()
    const res = await send(h.loaded, req)
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  } finally {
    h.restore()
    resetState()
  }
})

test("G2 D6：SSE 内错误帧在治理层归一，200109 触发全局停发；正常 SSE 仍流式并改写 model", async () => {
  cleanEnv({ RACCOON_RESTRICTED_REST_S: "10800", RACCOON_RISK_SCOPE: "global" })
  resetState()
  const badFrames = [
    ['data: {"code":200109,"message":"异常调用"}\n\n', 429],
    ['data: {"error_code":"BAD_MODEL","error_msg":"boom"}\n\n', 400],
    ['data: {"success":false,"message":"denied"}\n\n', 400],
    ['data: {"error_msg":"only text"}\n\n', 400],
    ['data: {"error":{"message":"bad"}}\n\n', 400],
  ]
  for (const [frame, want] of badFrames) {
    resetState()
    const h = await loaderFor(async () => sseRes(frame))
    try {
      const req = chatReq(true)
      const res = await send(h.loaded, req)
      assert.equal(res.status, want, frame)
      if (want === 429) {
        assert.equal(res.headers.get("retry-after"), "10800")
        assert.equal(holdReasonOf("*"), "restricted", "200109 必须写全局停发冷却")
      }
    } finally {
      h.restore()
    }
  }
  resetState()
  const h = await loaderFor(async () => sseRes('data: {"model":"internal-model","choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n'))
  try {
    const req = chatReq(true)
    const res = await send(h.loaded, req)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("content-type").includes("text/event-stream"), true)
    const out = await res.text()
    assert.match(out, /"model":"sn-x"/, "SSE 模型名仍经 rewriteSseModel 改写")
    assert.match(out, /你好/)
    assert.match(out, /\[DONE\]/)
  } finally {
    h.restore()
    resetState()
  }
})

test("G3 D1：sidecar/stub 路径的计费 POST 网层错误默认零重发", async () => {
  cleanEnv({ RACCOON_TRANSPORT: "stub" })
  resetState()
  let calls = 0
  globalThis.__MAGPIE_BRIDGE_STUB__ = async () => {
    calls += 1
    throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" })
  }
  try {
    const h = await loaderFor(async () => { throw new Error("chat should not reach hostFetch") })
    await assert.rejects(() => send(h.loaded, chatReq()))
    assert.equal(calls, 1, "D1：网层错误不因 netRetryMax=1 再发一次计费 POST")
    h.restore()
  } finally {
    delete globalThis.__MAGPIE_BRIDGE_STUB__
    resetState()
  }
})

test("G4 sidecar 集成：治理层保留、官方有序头/体下传、原始 SSE 经 rewriteSseModel 回宿主", async () => {
  cleanEnv({ RACCOON_TRANSPORT: "python-sidecar", RACCOON_DAILY_BUDGET: "10" })
  resetState()
  const fake = makeFakeBridge((req, emit) => {
    emit({ id: req.id, type: "headers", status: 200, headers: [["Content-Type", "text/event-stream"]] })
    emit({ id: req.id, type: "chunk", data: 'data: {"model":"internal-id","choices":[{"delta":{"content":"OK"}}]}\n\n' })
    emit({ id: req.id, type: "chunk", data: "data: [DONE]\n\n" })
    emit({ id: req.id, type: "end" })
  })
  globalThis.__MAGPIE_BRIDGE_SPAWN__ = fake.spawnImpl
  const h = await loaderFor(async () => { throw new Error("chat must not go through undici") })
  try {
    const before = readUsage().requests
    const req = chatReq(true)
    const res = await send(h.loaded, req)
    assert.equal(res.status, 200)
    const out = await res.text()
    assert.match(out, /"model":"sn-x"/)
    assert.match(out, /\[DONE\]/)
    assert.equal(readUsage().requests, before + 1, "预算闸/出网计数仍在治理层生效")

    assert.equal(fake.requests.length, 1)
    const sent = fake.requests[0]
    const keys = Object.keys(sent.headers)
    assert.equal(keys[0], "Accept", "出网头按官方附录 A 有序下发")
    assert.equal(sent.headers["X-Stainless-Lang"], "python", "混合大小写保留")
    assert.equal(sent.headers["X-Stainless-Raw-Response"], "true")
    assert.ok(sent.headers.Authorization.startsWith("Bearer "))
    assert.equal(sent.headers["X-RACCOON-Call-Kind"], undefined)
    assert.equal(sent.body.stream, undefined, "stream 已剥离")
    assert.equal(sent.body.stream_options, undefined)
    assert.equal(h.calls.filter((c) => c.u.includes("/chat/completions")).length, 0, "chat 没走 Node undici")
  } finally {
    h.restore()
    delete globalThis.__MAGPIE_BRIDGE_SPAWN__
    resetState()
  }
})

test("G5 sidecar fail-closed：进程不可用返回 429 + Retry-After，绝不静默降级 undici", async () => {
  cleanEnv({ RACCOON_TRANSPORT: "python-sidecar" })
  resetState()
  process.env.RACCOON_BRIDGE_SCRIPT = "__missing_bridge_script__.py"
  const h = await loaderFor(async () => jsonRes({ choices: [{ message: { content: "should not happen" } }] }, 200))
  try {
    const res = await send(h.loaded, chatReq())
    assert.equal(res.status, 429)
    assert.equal(res.headers.get("x-magpie-rate-limit-local"), "sidecar-unavailable")
    assert.ok(Number(res.headers.get("retry-after")) >= 1)
    assert.equal(h.calls.filter((c) => c.u.includes("/chat/completions")).length, 0)
    assert.equal(breakerCheck("*").fails, 0, "本地传输不可用不计入上游熔断")
    assert.equal(I.sidecarFailClosedResponse(new I.SidecarUnavailableError("x")).status, 429)
  } finally {
    delete process.env.RACCOON_BRIDGE_SCRIPT
    h.restore()
    resetState()
  }
})

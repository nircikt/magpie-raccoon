// tests/audit-round4.test.mjs —— 2026-12-11 第四轮全面自检发现的缺陷回归。
// 全部离线：只 stub 全局 fetch，不打真网、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

const CATALOG = { data: { categories: [{ models: [{ name: "sn-x", display_name: "sn-x", tags: [] }] }] } }

function cleanEnv(extra = {}) {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  process.env.RACCOON_RETRY_BASE_MS = "10"
  process.env.RACCOON_RETRY_CAP_MS = "20"
  process.env.RACCOON_RISK_THRESHOLD = "5"
  Object.assign(process.env, extra)
}

async function loaderOf(chat, uid = "u") {
  const { RaccoonAuthPlugin } = await import(url("index.mjs"))
  const client = { auth: { set: async () => {} } }
  const plugin = await RaccoonAuthPlugin({ client, magpie: { cardActions: true, option: () => "" } })
  const auth = { type: "oauth", access: "fake.jwt.token", refresh: "", expires: Date.now() + 3600_000, uid, accountId: "acct-" + uid }
  const opts = await plugin.auth.loader(async () => auth)
  const real = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input, init) => {
    const u = String(typeof input === "string" ? input : input?.url ?? input)
    if (u.includes("/model_catalog")) {
      return new Response(JSON.stringify(CATALOG), { status: 200, headers: { "Content-Type": "application/json" } })
    }
    calls.push({ url: u, body: init?.body })
    return chat(calls.length, init)
  }
  return { plugin, send: opts.fetch, calls, restore: () => (globalThis.fetch = real) }
}

function chatReq(stream) {
  return new Request("https://xiaohuanxiong.com/api/web/llm/v2/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "sn-x", stream: !!stream, messages: [{ role: "user", content: "hi" }] }),
    headers: { "Content-Type": "application/json" },
  })
}

async function send(h, req) {
  return h.send(req, { body: await req.clone().text() })
}

const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } })

test("Z1：free 只认厂商 billing_status 声明，不是 rate===0", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  const cat = (entries) => ({ data: { categories: [{ models: entries }] } })
  const mk = (name, extra) => ({ name, display_name: name, tags: [], billing_multiplier: 0.5, billing_effective_multiplier: 0, ...extra })
  const out = _internal.parseCatalog(cat([
    mk("a-limited", { billing_status: "limited_free" }),
    mk("b-normal-zero", { billing_status: "normal" }), // 倍率 0 但厂商说 normal → 不算 free
    mk("c-discount", { billing_status: "discount", billing_effective_multiplier: 0.25 }),
    mk("d-no-status", {}), // 老 catalog 无声明 → 退回倍率判据
    mk("e-free", { billing_status: "free", billing_effective_multiplier: 0.5 }),
  ]))
  const byId = Object.fromEntries(out.map((m) => [m.id, m]))
  assert.equal(byId["a-limited"].free, true)
  assert.equal(byId["b-normal-zero"].free, false, "billing_status=normal 时倍率 0 也不算 free")
  assert.equal(byId["c-discount"].free, false)
  assert.equal(byId["d-no-status"].free, true, "无声明字段才退回 rate===0")
  assert.equal(byId["e-free"].free, true)
  assert.match(byId["a-limited"].name, /限免/)
})

test("Z2：未知业务码归一为 400，确定性失败不白重试 3 次", async () => {
  cleanEnv()
  const h = await loaderOf(async () => jsonRes({ code: 3000100, message: "确定性业务失败" }), "u-z2")
  try {
    const res = await send(h, chatReq(false))
    assert.equal(res.status, 400)
    assert.equal(h.calls.length, 1, "业务错误只发一次，不进瞬态重试")
    const body = JSON.parse(await res.text())
    assert.match(body.error.message, /确定性业务失败/)
  } finally {
    h.restore()
  }
})

test("Z3：无名账号的 usage 缓存按 token 指纹分键，不互相串", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  _internal.usageCache.clear()
  const real = globalThis.fetch
  let balance = 100
  globalThis.fetch = async (input) => {
    const u = String(input)
    if (u.includes("/points/v1/balance")) return jsonRes({ code: 0, data: { available_points: balance, daily_points: 0 } })
    if (u.includes("/points/v2/bills")) return jsonRes({ code: 0, data: { items: [] } })
    return jsonRes({ code: 0, data: {} })
  }
  try {
    const r1 = await _internal.cachedQueryUsage("token-AAAA", "")
    balance = 200
    const r2 = await _internal.cachedQueryUsage("token-BBBB", "")
    assert.notDeepEqual(r2, r1, "两个无名账号不能共用缓存")
    assert.match(String(r1.balance), /100/)
    assert.match(String(r2.balance), /200/)
  } finally {
    globalThis.fetch = real
    _internal.usageCache.clear()
  }
})

test("Z4：toSuccessAuth 的 type 最后写，extra 带 type 也覆盖不掉 success（陷阱 #89）", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  const real = globalThis.fetch
  globalThis.fetch = async () => jsonRes({ code: 0, data: {} })
  try {
    const out = await _internal.toSuccessAuth("access-x", "refresh-x", { type: "oauth", phone: "13800000000" })
    assert.equal(out.type, "success")
    assert.equal(out.phone, "13800000000")
    assert.equal(out.access, "access-x")
  } finally {
    globalThis.fetch = real
  }
})

test("Z5：SSE 业务拒绝帧转 error 帧，不当空 chunk 静默吞", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  const sse = [
    'data: {"id":"1","model":"sn-x","choices":[{"delta":{"content":"好"}}]}',
    'data: {"code":200109,"message":"账号已临时限制"}',
    "data: [DONE]",
    "",
  ].join("\n\n")
  const res = new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } })
  const wrapped = await _internal.rewriteSseModel(res, "raccoon/sn-x", "kept", true)
  const out = await wrapped.text()
  const frames = out.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim())
  const errFrame = frames.map((f) => { try { return JSON.parse(f) } catch { return null } }).find((o) => o?.error)
  assert.ok(errFrame, "业务拒绝帧必须转成 error 帧")
  assert.equal(errFrame.error.code, 200109)
  assert.match(errFrame.error.message, /临时限制/)
  // 正常 chunk 不受影响，model 仍被改写
  const good = frames.map((f) => { try { return JSON.parse(f) } catch { return null } }).find((o) => o?.choices)
  assert.equal(good.model, "raccoon/sn-x")
  assert.ok(out.includes("[DONE]"))
})

test("Z6：领取状态挂 globalThis，两份模块共享", async () => {
  cleanEnv()
  const a = await import(url("index.mjs") + "?copy=z6a")
  const b = await import(url("index.mjs") + "?copy=z6b")
  assert.equal(a._internal.claimWaiting, b._internal.claimWaiting)
  assert.equal(a._internal.desktopOnboardingSettled, b._internal.desktopOnboardingSettled)
})

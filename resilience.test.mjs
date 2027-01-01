// resilience.mjs 的离线测试：不依赖真机 / 网络（node --test）。
import { test } from "node:test"
import assert from "node:assert/strict"

const env = {}
for (const [k, v] of Object.entries(process.env)) if (k.startsWith("RACCOON_")) env[k] = v

function cleanEnv() {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
}

function restoreEnv() {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
  for (const [k, v] of Object.entries(env)) process.env[k] = v
}

test("classifyTransient：429 与 5xx busy 瞬态、524 与其他不重试", async () => {
  const { classifyTransient } = await import("./resilience.mjs")
  assert.deepEqual(classifyTransient(429), { transient: true, reason: "rate_limited" })
  assert.equal(classifyTransient(500).transient, true)
  assert.equal(classifyTransient(502).transient, true)
  assert.equal(classifyTransient(503).transient, true)
  assert.equal(classifyTransient(504).transient, true)
  assert.equal(classifyTransient(524).transient, false, "524 防双倍计费不重试")
  assert.equal(classifyTransient(400).transient, false)
  assert.equal(classifyTransient(401).transient, false)
  assert.equal(classifyTransient(200).transient, false)
})

test("retryAfterMsOf：秒数 / HTTP-date / 缺省 / 封顶", async () => {
  cleanEnv()
  const { retryAfterMsOf } = await import("./resilience.mjs")
  const mk = (ra) => new Response("", { status: 429, headers: ra ? { "Retry-After": ra } : {} })
  assert.equal(retryAfterMsOf(mk("5")), 5000)
  assert.equal(retryAfterMsOf(mk("0")), 0)
  assert.equal(retryAfterMsOf(mk("")), 0)
  assert.equal(retryAfterMsOf(new Response("", { status: 429 })), 0)
  const future = new Date(Date.now() + 8000).toUTCString()
  const ms = retryAfterMsOf(mk(future))
  assert.ok(ms >= 5000 && ms <= 8000, `HTTP-date → ~8s，得到 ${ms}`)
  // 封顶：默认 60s
  assert.equal(retryAfterMsOf(mk("9999")), 60000)
})

test("backoffMs：指数退避且封顶", async () => {
  cleanEnv()
  const { backoffMs } = await import("./resilience.mjs")
  const b1 = backoffMs(1)
  assert.ok(b1 >= 1800 && b1 <= 2200, `attempt1 ≈2s（±10%），得到 ${b1}`)
  const b4 = backoffMs(4)
  assert.ok(b4 >= 13500 && b4 <= 15000, `attempt4 封顶 15s，得到 ${b4}`)
})

test("retryMax / chatTimeoutMs 读环境变量", async () => {
  cleanEnv()
  const { retryMax, chatTimeoutMs } = await import("./resilience.mjs")
  assert.equal(retryMax(), 3)
  assert.equal(chatTimeoutMs(), 0)
  process.env.RACCOON_RETRY_MAX = "5"
  process.env.RACCOON_CHAT_TIMEOUT_MS = "120000"
  assert.equal(retryMax(), 5)
  assert.equal(chatTimeoutMs(), 120000)
  restoreEnv()
})

test("breaker：连续失败熔断 → 指数退避 → 成功清零", async () => {
  cleanEnv()
  process.env.RACCOON_RISK_THRESHOLD = "3"
  process.env.RACCOON_RISK_COOLDOWN_MS = "1000"
  const { breakerCheck, breakerRecord, breakerReset } = await import("./resilience.mjs")
  const acct = "test-breaker"
  assert.equal(breakerCheck(acct).allowed, true)
  breakerRecord(acct)
  breakerRecord(acct)
  assert.equal(breakerCheck(acct).allowed, true, "未达阈值不熔断")
  breakerRecord(acct)
  const blocked = breakerCheck(acct)
  assert.equal(blocked.allowed, false, "达阈值熔断")
  assert.ok(blocked.retryAfterMs > 0)
  breakerReset(acct)
  assert.equal(breakerCheck(acct).allowed, true, "reset 后放行")
  // 阈值 0 = 关闭熔断
  process.env.RACCOON_RISK_THRESHOLD = "0"
  for (let i = 0; i < 10; i++) breakerRecord("x")
  assert.equal(breakerCheck("x").allowed, true, "threshold 0 关闭熔断")
  restoreEnv()
})

test("breaker：半开探测失败立即重开", async () => {
  cleanEnv()
  process.env.RACCOON_RISK_THRESHOLD = "2"
  process.env.RACCOON_RISK_COOLDOWN_MS = "50"
  const { breakerCheck, breakerRecord } = await import("./resilience.mjs")
  const acct = "half-open"
  breakerRecord(acct)
  breakerRecord(acct)
  assert.equal(breakerCheck(acct).allowed, false)
  await new Promise((r) => setTimeout(r, 80)) // 冷却结束（半开）
  assert.equal(breakerCheck(acct).allowed, true)
  breakerRecord(acct) // 探测失败：fails 不清零，仍 ≥ 阈值 → 立即重开且退避翻倍
  const again = breakerCheck(acct)
  assert.equal(again.allowed, false, "半开失败立即重开")
  assert.ok(again.retryAfterMs > 0)
  restoreEnv()
})

test("pacingGate：同账号并发被串行化并保持最小间隔", async () => {
  cleanEnv()
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "120"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  const { pacingGate } = await import("./resilience.mjs")
  const t0 = Date.now()
  await Promise.all([pacingGate("p"), pacingGate("p"), pacingGate("p")])
  const dt = Date.now() - t0
  assert.ok(dt >= 240, `3 个并发至少间隔 2×120ms，实际 ${dt}ms`)
  // 不同账号互不等待
  const t1 = Date.now()
  await Promise.all([pacingGate("a"), pacingGate("b")])
  const dt2 = Date.now() - t1
  assert.ok(dt2 < 120, `不同账号不等：${dt2}ms`)
  restoreEnv()
})

test("busyResponse / withHeader / clarifyError", async () => {
  cleanEnv()
  const { busyResponse, withHeader, clarifyError } = await import("./resilience.mjs")
  const busy = busyResponse(429, "本地熔断", { "Retry-After": "5" })
  assert.equal(busy.status, 429)
  assert.equal(busy.headers.get("Retry-After"), "5")
  const j = await busy.json()
  assert.equal(j.error.message, "本地熔断")
  const r2 = withHeader(new Response("x", { status: 429 }), "Retry-After", "7")
  assert.equal(r2.headers.get("Retry-After"), "7")
  assert.equal(await r2.text(), "x")
  // 空 body 的 502 被补上说明文案
  const c1 = await clarifyError(new Response("", { status: 502 }), 2)
  const b1 = await c1.json()
  assert.match(b1.error.message, /HTTP 502/)
  assert.match(b1.error.message, /已重试 2 次/)
  // 有错误文案的保持原样
  const orig = JSON.stringify({ error: { message: "上游真话" } })
  const c2 = await clarifyError(new Response(orig, { status: 502, headers: { "Content-Type": "application/json" } }), 0)
  assert.equal(await c2.text(), orig)
  // "{}" 视为空
  const c3 = await clarifyError(new Response("{}", { status: 503 }), 0)
  const b3 = await c3.json()
  assert.match(b3.error.message, /HTTP 503/)
})

// loader 的 sendOnce 调用全局 fetch，端到端用例统一 stub 掉，绝不打真网。
async function withFakeFetch(fake, run) {
  const real = globalThis.fetch
  globalThis.fetch = fake
  try {
    return await run()
  } finally {
    globalThis.fetch = real
  }
}

function fakeAuth(uid, accountId) {
  return {
    type: "oauth",
    access: "fake.jwt.token",
    refresh: "",
    expires: Date.now() + 3600_000,
    uid,
    accountId,
  }
}

async function loaderOf(plugin, auth) {
  const opts = await plugin.auth.loader(async () => auth)
  assert.equal(typeof opts.fetch, "function")
  return opts.fetch
}

const CHAT_URL = "https://xiaohuanxiong.com/api/web/llm/v2/chat/completions"

function chatReq(stream) {
  return new Request(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "sn-x", stream: !!stream, messages: [{ role: "user", content: "hi" }] }),
    headers: { "Content-Type": "application/json" },
  })
}

test("loader.fetch 重试链：502 两次后成功（端到端，注入假 fetch）", async () => {
  cleanEnv()
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  process.env.RACCOON_RETRY_BASE_MS = "10"
  process.env.RACCOON_RETRY_CAP_MS = "20"
  process.env.RACCOON_POST_RETRY_MAX = "2" // 非流式计费 POST 的重发上限（默认 0，用例显式放宽）
  const mod = await import("./index.mjs")
  const { RaccoonAuthPlugin } = mod
  let calls = 0
  const fakeFetch = async () => {
    calls++
    if (calls < 3) return new Response("", { status: 502 })
    return new Response(JSON.stringify({ id: "ok", model: "m", choices: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  }
  const client = { auth: { set: async () => {} } }
  const plugin = await RaccoonAuthPlugin({ client })
  const send = await loaderOf(plugin, fakeAuth("u-e2e", "acct-e2e"))
  await withFakeFetch(fakeFetch, async () => {
    const req = chatReq(false)
    const t0 = Date.now()
    const res = await send(req, { body: await req.clone().text() })
    const dt = Date.now() - t0
    assert.equal(res.status, 200, `第 3 次成功，实际 ${res.status}`)
    assert.equal(calls, 3, `出网 3 次（2 次 502 + 1 次 200），实际 ${calls}`)
    assert.ok(dt >= 20, "中间带退避等待")
  })
  restoreEnv()
})

test("loader.fetch：429 透传时补 Retry-After", async () => {
  cleanEnv()
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  process.env.RACCOON_RETRY_BASE_MS = "10"
  process.env.RACCOON_RETRY_CAP_MS = "20"
  process.env.RACCOON_POST_RETRY_MAX = "2"
  const mod = await import("./index.mjs")
  const { RaccoonAuthPlugin } = mod
  const fakeFetch = async () => new Response("", { status: 429 })
  const client = { auth: { set: async () => {} } }
  const plugin = await RaccoonAuthPlugin({ client })
  const send = await loaderOf(plugin, fakeAuth("u-ra", "acct-ra"))
  await withFakeFetch(fakeFetch, async () => {
    const req = chatReq(false)
    const t0 = Date.now()
    const res = await send(req, { body: await req.clone().text() })
    const dt = Date.now() - t0
    assert.equal(res.status, 429)
    const ra = res.headers.get("Retry-After")
    assert.ok(ra && Number(ra) >= 1, `429 必须带 Retry-After，实际 ${ra}`)
    assert.ok(dt >= 100, "耗尽 3 次重试带退避")
    const body = await res.json()
    assert.match(body.error.message, /商汤小浣熊/)
  })
  restoreEnv()
})

test("loader.fetch：流式 502 不重试（防双倍计费），错误补文案", async () => {
  cleanEnv()
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  const mod = await import("./index.mjs")
  const { RaccoonAuthPlugin } = mod
  let calls = 0
  const fakeFetch = async () => {
    calls++
    return new Response("", { status: 502 })
  }
  const client = { auth: { set: async () => {} } }
  const plugin = await RaccoonAuthPlugin({ client })
  const send = await loaderOf(plugin, fakeAuth("u-stream", "acct-stream"))
  await withFakeFetch(fakeFetch, async () => {
    const req = chatReq(true)
    const res = await send(req, { body: await req.clone().text() })
    assert.equal(res.status, 502)
    assert.equal(calls, 1, "流式失败绝不重试")
    const j = await res.json()
    assert.match(j.error.message, /HTTP 502/)
  })
  restoreEnv()
})

test("loader.fetch：熔断器在连败后本地拒绝并给 Retry-After", async () => {
  cleanEnv()
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  process.env.RACCOON_RETRY_MAX = "1" // 连接层：每请求 1 次重试
  process.env.RACCOON_POST_RETRY_MAX = "1" // 非流式计费 POST：1 次重发 = 2 次出网，缩短用例时长
  process.env.RACCOON_RETRY_BASE_MS = "10"
  process.env.RACCOON_RETRY_CAP_MS = "20"
  process.env.RACCOON_RISK_THRESHOLD = "2"
  process.env.RACCOON_RISK_COOLDOWN_MS = "60000"
  const mod = await import("./index.mjs")
  const { RaccoonAuthPlugin } = mod
  let calls = 0
  const fakeFetch = async () => {
    calls++
    return new Response("", { status: 502 })
  }
  const client = { auth: { set: async () => {} } }
  const plugin = await RaccoonAuthPlugin({ client })
  const send = await loaderOf(plugin, fakeAuth("u-brk", "acct-brk"))
  await withFakeFetch(fakeFetch, async () => {
    const mk = () => chatReq(false)
    const r1 = await send(mk(), { body: await mk().clone().text() })
    assert.equal(r1.status, 502) // 第 1 个请求：1 重试耗尽 → 502，记 1 败
    const r2 = await send(mk(), { body: await mk().clone().text() })
    assert.equal(r2.status, 502) // 记 2 败 → 达阈值熔断
    const r3 = await send(mk(), { body: await mk().clone().text() })
    assert.equal(r3.status, 429, "第 3 个请求被本地熔断拒绝")
    assert.equal(calls, 4, "前两个请求各 2 次出网（4 次），第 3 个 0 次出网")
    assert.ok(r3.headers.get("Retry-After"))
    const j = await r3.json()
    assert.match(j.error.message, /熔断/)
  })
  restoreEnv()
})

test("loader.fetch：401 刷新后重试一次", async () => {
  cleanEnv()
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  const mod = await import("./index.mjs")
  const { RaccoonAuthPlugin } = mod
  const statuses = [401, 200]
  const seenAuth = []
  const fakeFetch = async (input, init) => {
    seenAuth.push(new Headers(init?.headers).get("Authorization"))
    return new Response(JSON.stringify({ id: "ok", choices: [] }), {
      status: statuses.shift() ?? 200,
      headers: { "Content-Type": "application/json" },
    })
  }
  const saved = []
  const client = { auth: { set: async ({ body }) => saved.push(body) } }
  const plugin = await RaccoonAuthPlugin({ client })
  const newToken = "fresh.jwt.token"
  const auth = {
    type: "oauth",
    access: "old.jwt.token",
    refresh: "refresh-token",
    expires: Date.now() + 3600_000, // 未过期：第一次出网带旧 token，401 后强制刷新
    uid: "u-401",
    accountId: "acct-401",
  }
  const send = await loaderOf(plugin, auth)
  await withFakeFetch(async (input, init) => {
    const url = typeof input === "string" ? input : input?.url ?? String(input)
    if (String(url).includes("/refresh")) {
      return new Response(
        JSON.stringify({ data: { access_token: newToken, refresh_token: "refresh-token" } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }
    return fakeFetch(input, init)
  }, async () => {
    const req = chatReq(false)
    const res = await send(req, { body: await req.clone().text() })
    assert.equal(res.status, 200)
    assert.equal(seenAuth[0], "Bearer old.jwt.token")
    assert.equal(seenAuth[1], `Bearer ${newToken}`, "刷新后的新 token 出现在第二次出网")
    assert.ok(saved.some((b) => b?.access === newToken), "新 token 落库")
  })
  restoreEnv()
})

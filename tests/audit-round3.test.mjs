// tests/audit-round3.test.mjs —— 2026-12-11 第三轮全面自检发现的缺陷回归。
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

async function loaderOf(chat, uid = "u", authExtra = {}) {
  const { RaccoonAuthPlugin } = await import(url("index.mjs"))
  const client = { auth: { set: async () => {} } }
  const plugin = await RaccoonAuthPlugin({ client, magpie: { cardActions: true, option: () => "" } })
  const auth = { type: "oauth", access: "fake.jwt.token", refresh: "", expires: Date.now() + 3600_000, uid, accountId: "acct-" + uid, ...authExtra }
  const opts = await plugin.auth.loader(async () => auth)
  const real = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input, init) => {
    const u = String(typeof input === "string" ? input : input?.url ?? input)
    if (u.includes("/model_catalog")) {
      return new Response(JSON.stringify(CATALOG), { status: 200, headers: { "Content-Type": "application/json" } })
    }
    calls.push({ url: u, headers: new Headers(init?.headers), body: init?.body })
    return chat(calls.length, init)
  }
  return { plugin, send: opts.fetch, calls, restore: () => (globalThis.fetch = real) }
}

function chatReq(stream, model = "sn-x") {
  return new Request("https://xiaohuanxiong.com/api/web/llm/v2/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model, stream: !!stream, messages: [{ role: "user", content: "hi" }] }),
    headers: { "Content-Type": "application/json" },
  })
}

async function send(h, req) {
  return h.send(req, { body: await req.clone().text() })
}

const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } })

test("P：normalizeEnvelope 把 200+业务码归一成真实错误状态（原样透传 = 假 ✓/空回复）", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  const cases = [
    [{ code: 200001, message: "登录已过期" }, 401, "expired"],
    [{ code: 200003, message: "token 失效" }, 401, "expired"],
    [{ code: 200109, message: "账号已临时限制" }, 429, undefined],
    [{ code: 100004, message: "param model unsupport" }, 400, undefined],
    [{ code: 3000100, message: "别的业务错" }, 502, undefined],
  ]
  for (const [payload, status, signIn] of cases) {
    const out = await _internal.normalizeEnvelope(jsonRes(payload))
    assert.equal(out.status, status, `code ${payload.code} 应归一为 ${status}`)
    assert.equal(out.headers.get("x-magpie-sign-in"), signIn ?? null)
    const body = JSON.parse(await out.text())
    assert.match(body.error.message, new RegExp(payload.message))
  }
  // 成功体不受影响
  for (const ok of [{ id: "x", choices: [] }, { code: 0, data: {} }, { code: "200" }, { code: "ok" }]) {
    const out = await _internal.normalizeEnvelope(jsonRes(ok))
    assert.equal(out.status, 200, `成功体 ${JSON.stringify(ok)} 必须原样`)
  }
  // 非 JSON / SSE 不动
  const sse = new Response("data: [DONE]\n\n", { status: 200, headers: { "Content-Type": "text/event-stream" } })
  assert.equal((await _internal.normalizeEnvelope(sse)).status, 200)
})

test("Q：chat 200+code 200001 端到端 → 401 expired（不再假成功）", async () => {
  cleanEnv()
  const h = await loaderOf(async () => jsonRes({ code: 200001, message: "登录已过期" }), "u-q")
  try {
    const res = await send(h, chatReq(false))
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  } finally {
    h.restore()
  }
})

test("Q2：stream:true 收 200+code 200109 → 429 + Retry-After 10800（不折成 SSE 空回复）", async () => {
  cleanEnv()
  const h = await loaderOf(async () => jsonRes({ code: 200109, message: "检测到异常调用，账号已临时限制使用" }), "u-q2")
  try {
    const res = await send(h, chatReq(true))
    assert.equal(res.status, 429)
    assert.equal(res.headers.get("retry-after"), "10800")
    const body = await res.text()
    assert.match(body, /200109/)
    assert.doesNotMatch(body, /^data:/, "错误信封不能被折成 SSE 帧")
  } finally {
    h.restore()
  }
})

test("R：同一进程两份模块实例共享刷新 single-flight（refresh_token 不被双花）", async () => {
  cleanEnv()
  const a = await import(url("index.mjs") + "?copy=r1")
  const b = await import(url("index.mjs") + "?copy=r2")
  assert.equal(a._internal.renewing, b._internal.renewing, "两份模块必须共享 renewing Map")
  assert.equal(a._internal.renewed, b._internal.renewed, "两份模块必须共享 renewed Map")
  const real = globalThis.fetch
  let hits = 0
  globalThis.fetch = async () => {
    hits++
    await new Promise((r) => setTimeout(r, 30))
    return jsonRes({ code: 0, data: { access_token: "new-access", refresh_token: "rt-next", expires_in: 7200 } })
  }
  try {
    const token = "rt-shared-" + Math.random()
    const [r1, r2] = await Promise.all([
      a._internal.renewToken({ refresh: token, access: "old", expires: Date.now() - 1000 }),
      b._internal.renewToken({ refresh: token, access: "old", expires: Date.now() - 1000 }),
    ])
    assert.equal(hits, 1, "并发刷新只允许出网一次")
    assert.equal(r1.access, "new-access")
    assert.equal(r2.access, "new-access")
  } finally {
    globalThis.fetch = real
  }
})

test("S：宿主提供 auth.lock 时刷新走跨进程锁", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  const real = globalThis.fetch
  globalThis.fetch = async () => jsonRes({ code: 0, data: { access_token: "locked-access", refresh_token: "rt-l", expires_in: 7200 } })
  const lockCalls = []
  const client = {
    auth: {
      async lock(arg, fn) {
        lockCalls.push(arg)
        return await fn()
      },
    },
  }
  try {
    const out = await _internal.renewToken({ refresh: "rt-lock-" + Math.random(), access: "old", expires: Date.now() - 1000 }, undefined, client)
    assert.equal(lockCalls.length, 1, "必须经过 auth.lock")
    assert.equal(lockCalls[0].path.id, "raccoon")
    assert.equal(out.access, "locked-access")
  } finally {
    globalThis.fetch = real
  }
})

test("T：pacing/熔断状态挂 globalThis，两份 resilience 模块共享一条时间轴", async () => {
  cleanEnv({ RACCOON_MIN_REQUEST_INTERVAL_MS: "150", RACCOON_REQUEST_JITTER_MS: "0" })
  const a = await import(url("resilience.mjs") + "?copy=t1")
  const b = await import(url("resilience.mjs") + "?copy=t2")
  const t0 = Date.now()
  await a.pacingGate("acct-t")
  await b.pacingGate("acct-t")
  const elapsed = Date.now() - t0
  assert.ok(elapsed >= 140, `第二份模块的闸门必须等第一份的时间轴（实际 ${elapsed}ms）`)
  // 熔断计数也共享
  cleanEnv({ RACCOON_RISK_THRESHOLD: "2", RACCOON_RISK_COOLDOWN_MS: "60000" })
  a.breakerRecord("acct-t2")
  b.breakerRecord("acct-t2")
  assert.equal(b.breakerCheck("acct-t2").allowed, false, "两份模块共用熔断计数")
  a.breakerReset("acct-t2")
})

test("U：usage 成功缓存 60s 内不再打厂商 API；expired 错误不缓存", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  _internal.usageCache.clear()
  const real = globalThis.fetch
  let hits = 0
  globalThis.fetch = async (input) => {
    hits++
    const u = String(input)
    if (u.includes("/points/v1/balance")) return jsonRes({ code: 0, data: { available_points: 100, daily_points: 0 } })
    if (u.includes("/entitlement_info")) return jsonRes({ code: 0, data: {} })
    if (u.includes("/points/v2/bills")) return jsonRes({ code: 0, data: { items: [] } })
    return jsonRes({ code: 0, data: {} })
  }
  try {
    const r1 = await _internal.cachedQueryUsage("tok", "acct-u")
    const after1 = hits
    const r2 = await _internal.cachedQueryUsage("tok", "acct-u")
    assert.equal(hits, after1, "60s 内第二次 usage 必须命中缓存")
    assert.deepEqual(r2, r1)
    // expired 不缓存
    _internal.usageCache.clear()
    globalThis.fetch = async () => {
      const e = jsonRes({ code: 200001, message: "过期" }, 401)
      return e
    }
    await assert.rejects(() => _internal.cachedQueryUsage("tok", "acct-u2"))
    assert.equal(_internal.usageCache.has("acct-u2"), false, "expired 错误不能被钉住")
  } finally {
    globalThis.fetch = real
    _internal.usageCache.clear()
  }
})

test("V：刷新 200 信封无 token 时只有精确失效码才标 expired", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  const real = globalThis.fetch
  const cases = [
    [{ code: 200001, message: "登录已过期" }, "expired"],
    [{ code: 200003, message: "失效" }, "expired"],
    [{ code: 429001, message: "刷新太频繁" }, undefined],
    [{ message: "奇��的空响应" }, undefined],
  ]
  try {
    for (const [payload, want] of cases) {
      globalThis.fetch = async () => jsonRes(payload)
      let seen
      try {
        await _internal.renewToken({ refresh: "rt-v-" + Math.random(), access: "old", expires: Date.now() - 1000 })
        seen = "no-throw"
      } catch (e) {
        seen = e.signIn
      }
      assert.equal(seen, want, `payload ${JSON.stringify(payload)} 的 signIn 应为 ${want}`)
    }
  } finally {
    globalThis.fetch = real
  }
})

test("W：刷新成功拿到新 token 仍被 401 → kept（上游/代理问题，不踢登录）", async () => {
  cleanEnv()
  const h = await loaderOf(async (n, init) => {
    const body = typeof init?.body === "string" ? init.body : ""
    if (body.includes("refresh_token")) {
      return jsonRes({ code: 0, data: { access_token: "fresh-token", refresh_token: "rt-w-new", expires_in: 7200 } })
    }
    return jsonRes({ code: 200001, message: "登录已过期" }, 401)
  }, "u-w", { refresh: "rt-w-" + Math.random() })
  try {
    const res = await send(h, chatReq(false))
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept", "新 token 仍 401 不能标 expired")
    const refreshes = h.calls.filter((c) => String(c.body ?? "").includes("refresh_token")).length
    assert.equal(refreshes, 1, "只允许刷新一次")
    assert.equal(h.calls.length, 3, "chat → refresh → chat 重试")
  } finally {
    h.restore()
  }
})

test("W2：无 refresh 的 401 仍标 expired（真登录失效要能触发重新登录）", async () => {
  cleanEnv()
  const h = await loaderOf(async () => jsonRes({ code: 200001, message: "登录已过期" }, 401), "u-w2")
  try {
    const res = await send(h, chatReq(false))
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  } finally {
    h.restore()
  }
})

test("X：总时长上限兜底——上游一直发心跳注释也能被掐断", async () => {
  cleanEnv({ RACCOON_STREAM_IDLE_MS: "0", RACCOON_STREAM_TOTAL_MS: "200" })
  const { _internal } = await import(url("index.mjs"))
  let tick = null
  const body = new ReadableStream({
    start(controller) {
      const enc = new TextEncoder()
      tick = setInterval(() => {
        try {
          controller.enqueue(enc.encode(": keepalive\n\n"))
        } catch {}
      }, 20)
      tick.unref?.()
    },
    cancel() {
      if (tick) clearInterval(tick)
    },
  })
  const res = new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } })
  const wrapped = await _internal.rewriteSseModel(res, "raccoon/sn-x", "kept", true)
  const reader = wrapped.body.getReader()
  let err = null
  const t0 = Date.now()
  try {
    while (true) await reader.read()
  } catch (e) {
    err = e
  } finally {
    if (tick) clearInterval(tick)
    reader.cancel().catch(() => {})
  }
  assert.ok(err, "必须在总时长上限处报错")
  assert.match(String(err.message), /总时长/)
  assert.ok(Date.now() - t0 < 5000, "不能挂到永远")
})

test("Y：不同 refresh token 各自分桶，互不共享 in-flight", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  const real = globalThis.fetch
  let hits = 0
  globalThis.fetch = async (input, init) => {
    hits++
    const sent = JSON.parse(String(init?.body ?? "{}")).refresh_token
    await new Promise((r) => setTimeout(r, 20))
    return jsonRes({ code: 0, data: { access_token: "acc-for-" + sent, refresh_token: sent + "-next", expires_in: 7200 } })
  }
  try {
    const t1 = "rt-y1-" + Math.random()
    const t2 = "rt-y2-" + Math.random()
    const [r1, r2] = await Promise.all([
      _internal.renewToken({ refresh: t1, access: "old", expires: Date.now() - 1000 }),
      _internal.renewToken({ refresh: t2, access: "old", expires: Date.now() - 1000 }),
    ])
    assert.equal(hits, 2, "两个不同 token 必须各刷各的")
    assert.equal(r1.access, "acc-for-" + t1)
    assert.equal(r2.access, "acc-for-" + t2)
  } finally {
    globalThis.fetch = real
  }
})

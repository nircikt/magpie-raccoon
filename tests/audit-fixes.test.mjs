// tests/audit-fixes.test.mjs —— 2026-12-10 全面自检发现的 bug 回归测试。
// 全部离线：只 stub 全局 fetch，不打真网、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

const CATALOG = { data: { categories: [{ models: [{ name: "sn-x", display_name: "sn-x", tags: [] }] }] } }
const DEAD_IDS = ["raccoon-8c4485", "sn-kimi-k3", "sn-deepseek-v4-1-flash", "raccoon-chat-ml-5-5"]

function cleanEnv(extra = {}) {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  process.env.RACCOON_RETRY_BASE_MS = "10"
  process.env.RACCOON_RETRY_CAP_MS = "20"
  process.env.RACCOON_RISK_THRESHOLD = "5"
  process.env.RACCOON_RISK_COOLDOWN_MS = "60000"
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
    calls.push({ url: u, headers: new Headers(init?.headers), body: init?.body })
    return chat(calls.length, init)
  }
  return { plugin, send: opts.fetch, calls, restore: () => (globalThis.fetch = real) }
}

function chatReq(stream, headers = {}, model = "sn-x") {
  return new Request("https://xiaohuanxiong.com/api/web/llm/v2/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model, stream: !!stream, messages: [{ role: "user", content: "hi" }] }),
    headers: { "Content-Type": "application/json", ...headers },
  })
}

async function send(h, req) {
  return h.send(req, { body: await req.clone().text() })
}

test("A：400/403/404 用户级错误不再触发熔断（原 5 连败后正常请求被 429 拒绝）", async () => {
  cleanEnv()
  const h = await loaderOf(async () => new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400, headers: { "Content-Type": "application/json" } }), "u-a")
  try {
    for (let i = 0; i < 6; i++) {
      const res = await send(h, chatReq(false))
      assert.equal(res.status, 400, `第 ${i + 1} 个 400 原样返回，不被本地熔断`)
    }
    assert.equal(h.calls.length, 6, "6 个都真的出网")
  } finally {
    h.restore()
  }
})

test("A2：429/5xx 仍按原设计进熔断（回归保护）", async () => {
  cleanEnv({ RACCOON_RISK_THRESHOLD: "2", RACCOON_RETRY_MAX: "0" })
  const h = await loaderOf(async () => new Response("", { status: 502 }), "u-a2")
  try {
    await send(h, chatReq(false))
    await send(h, chatReq(false))
    const res = await send(h, chatReq(false))
    assert.equal(res.status, 429)
    assert.match(await res.text(), /熔断/)
  } finally {
    h.restore()
  }
})

test("B：200 JSON 改写 model 后删除 content-encoding / content-length", async () => {
  cleanEnv()
  const h = await loaderOf(
    async () =>
      new Response(JSON.stringify({ id: "ok", model: "internal-name", choices: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json", "Content-Encoding": "gzip", "Content-Length": "999" },
      }),
    "u-b",
  )
  try {
    const res = await send(h, chatReq(false))
    assert.equal(JSON.parse(await res.text()).model, "sn-x")
    assert.equal(res.headers.get("content-length"), null)
    assert.equal(res.headers.get("content-encoding"), null, "明文 body 不能留 gzip 标记")
  } finally {
    h.restore()
  }
})

test("C：200109 账号限制 → Retry-After 10800 + 厂商文案，不本地重试", async () => {
  cleanEnv()
  const h = await loaderOf(
    async () =>
      new Response(JSON.stringify({ error: { code: 200109, message: "检测到异常调用或非官方客户端访问，账号已临时限制使用" } }), {
        status: 429,
        headers: { "Content-Type": "application/json" },
      }),
    "u-c",
  )
  try {
    const res = await send(h, chatReq(false))
    assert.equal(res.status, 429)
    assert.equal(res.headers.get("retry-after"), "10800")
    assert.equal(h.calls.length, 1, "限制码绝不本地重试 3 次")
    const j = await res.json()
    assert.equal(j.error.code, 200109)
    assert.ok(j.error.resets_at > Date.now() / 1000)
    assert.match(j.error.message, /检测到异常调用/)
  } finally {
    h.restore()
  }
})

test("D：入站的 agent/宿主请求头不转发到上游，出网头是桌面客户端的", async () => {
  cleanEnv()
  const h = await loaderOf(async () => new Response(JSON.stringify({ id: "ok", model: "sn-x", choices: [] }), { status: 200, headers: { "Content-Type": "application/json" } }), "u-d")
  try {
    await send(h, chatReq(false, { "User-Agent": "dsh-agent/1.0 python-httpx", "X-Forwarded-For": "10.0.0.9", "X-Magpie-Session": "abc" }))
    const sent = h.calls[0].headers
    assert.equal(sent.get("user-agent"), "AsyncOpenAI/Python 2.8.0")
    assert.equal(sent.get("x-forwarded-for"), null)
    assert.equal(sent.get("x-magpie-session"), null)
    assert.equal(sent.get("x-client-channel"), "official")
    assert.ok(sent.get("x-client-platform").startsWith("desktop-"))
    assert.ok(sent.get("x-stainless-lang"))
    assert.equal(sent.get("x-api-key"), null)
  } finally {
    h.restore()
  }
})

test("E：流式 502 仍不重试（双倍计费防线，回归保护）", async () => {
  cleanEnv()
  const h = await loaderOf(async () => new Response("", { status: 502 }), "u-e")
  try {
    const res = await send(h, chatReq(true))
    assert.equal(res.status, 502)
    assert.equal(h.calls.length, 1)
  } finally {
    h.restore()
  }
})

test("F：静态兜底模型表不含实测 400 的死 id", async () => {
  const { RaccoonAuthPlugin } = await import(url("index.mjs"))
  const plugin = await RaccoonAuthPlugin({ client: {} })
  const cfg = { provider: {} }
  await plugin.config(cfg)
  const ids = Object.keys(cfg.provider.raccoon.models)
  for (const dead of DEAD_IDS) assert.ok(!ids.includes(dead), `静态兜底不应含 ${dead}`)
  assert.ok(ids.includes("sn-deepseek-v4-1-flash-1017"))
  assert.ok(ids.includes("sn-kimi-k3-1-pro"))
  assert.ok(ids.length >= 11)
})

test("G：daily_point_claim 解析：claimable / claimed / 关闭", async () => {
  const { _internal } = await import(url("index.mjs"))
  assert.equal(_internal.dailyClaimOf({ daily_point_claim: { enabled: true, status: "claimable" } }), "claimable")
  assert.equal(_internal.dailyClaimOf({ daily_point_claim: { enabled: true, status: "claimed" } }), "claimed")
  assert.equal(_internal.dailyClaimOf({ daily_point_claim: { enabled: false, status: "claimable" } }), "")
  assert.equal(_internal.dailyClaimOf({}), "")
})

test("H：clientChatHeaders 每组字段齐全且可自定义平台", async () => {
  const { _internal } = await import(url("index.mjs"))
  const h = _internal.clientChatHeaders("darwin", "arm64")
  // [MITM 2027-01-01] chat 路径与 web API 是两套独立身份命名空间：
  //   web : raccoon-work / desktop-windows / 1.3.9（裸）
  //   chat: @raccoon/office-desktop / desktop-windows-x64 / v1.3.9
  assert.equal(h["x-client-platform"], "desktop-macos-arm64")
  assert.equal(h["x-stainless-os"], "MacOS")
  assert.equal(h["User-Agent"], "AsyncOpenAI/Python 2.8.0")
  assert.equal(h["x-client-channel"], "official")
  assert.match(String(h["x-client-version"]), /^v\d+\.\d+\.\d+/)
  assert.equal(h["X-Stainless-Raw-Response"], "true")
  assert.equal(h["x-client-device-id"], undefined, "chat 不发 device-id")
  assert.equal(h["X-Raccoon-Runtime-Id"], undefined, "chat 不发 runtime-id")
  const w = _internal.clientChatHeaders("win32", "x64")
  assert.equal(w["x-client-name"], "@raccoon/office-desktop")
  assert.equal(w["x-client-platform"], "desktop-windows-x64")
  assert.equal(w["x-stainless-os"], "Windows")
  assert.equal(w["x-stainless-arch"], "other:amd64")
})

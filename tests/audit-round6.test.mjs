// tests/audit-round6.test.mjs —— 2026-12-11 第六轮全面自检发现的缺陷回归。
// 全部离线：只 stub 全局 fetch，不打真网、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

function cleanEnv(extra = {}) {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  process.env.RACCOON_RETRY_BASE_MS = "10"
  process.env.RACCOON_RETRY_CAP_MS = "20"
  Object.assign(process.env, extra)
}

const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } })

const CATALOG = { data: { categories: [{ models: [{ name: "sn-x", display_name: "sn-x", tags: [] }] }] } }
const AUTH = { type: "oauth", access: "tok", refresh: "", expires: Date.now() + 3600_000, accountId: "acct-r6" }

async function loaderOf() {
  const { RaccoonAuthPlugin } = await import(url("index.mjs"))
  const plugin = await RaccoonAuthPlugin({ client: { auth: { set: async () => {} } }, magpie: {} })
  return plugin.auth.loader(async () => AUTH)
}

// 挂死 fetch：永不 resolve，signal abort 时 reject（模拟上游吞请求）
function hangFetch(onCall) {
  return (input, init = {}) => {
    const u = String(input?.url ?? input)
    if (u.includes("/model_catalog")) return Promise.resolve(jsonRes(CATALOG))
    onCall?.(init)
    return new Promise((_, rej) => {
      const s = init?.signal
      if (!s) return
      if (s.aborted) return rej(s.reason ?? new DOMException("aborted", "AbortError"))
      s.addEventListener("abort", () => rej(s.reason ?? new DOMException("aborted", "AbortError")))
    })
  }
}

test("AB1：非流式兜底超时默认 600s，环境变量可调可关", async () => {
  cleanEnv()
  const { nonStreamTimeoutMs } = await import(url("resilience.mjs"))
  assert.equal(nonStreamTimeoutMs(), 600_000)
  process.env.RACCOON_NONSTREAM_TIMEOUT_MS = "1234"
  assert.equal(nonStreamTimeoutMs(), 1234)
  process.env.RACCOON_NONSTREAM_TIMEOUT_MS = "0"
  assert.equal(nonStreamTimeoutMs(), 0)
})

test("AB2：非流式上游挂死 → 兜底超时合成可读 504，不重发不裸抛", async () => {
  cleanEnv({ RACCOON_NONSTREAM_TIMEOUT_MS: "80" })
  const loaded = await loaderOf()
  const real = globalThis.fetch
  let calls = 0
  globalThis.fetch = hangFetch(() => { calls += 1 })
  try {
    const res = await loaded.fetch("https://xiaohuanxiong.com/api/web/llm/v2/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "sn-x", messages: [{ role: "user", content: "hi" }], stream: false }),
    })
    assert.equal(res.status, 504)
    const j = await res.json()
    assert.match(j.error.message, /未在时限内返回/)
    assert.equal(calls, 1, "超时不重发：上游可能已在生成计费（524 同规则）")
  } finally {
    globalThis.fetch = real
  }
})

test("AB3：用户/宿主取消仍原样抛 abort，不被兜底吞成 504", async () => {
  cleanEnv({ RACCOON_NONSTREAM_TIMEOUT_MS: "5000" })
  const loaded = await loaderOf()
  const real = globalThis.fetch
  globalThis.fetch = hangFetch()
  try {
    await assert.rejects(
      () => loaded.fetch("https://xiaohuanxiong.com/api/web/llm/v2/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "sn-x", messages: [], stream: false }),
        signal: AbortSignal.abort(),
      }),
      (e) => e?.name === "AbortError" || e?.name === "TimeoutError",
    )
  } finally {
    globalThis.fetch = real
  }
})

test("AB4：流式请求不吃非流式兜底计时器（看门狗负责）", async () => {
  cleanEnv({ RACCOON_NONSTREAM_TIMEOUT_MS: "80" })
  const loaded = await loaderOf()
  const real = globalThis.fetch
  let seenSignal = "unset"
  globalThis.fetch = hangFetch((init) => { seenSignal = init?.signal ?? null })
  try {
    const p = loaded.fetch("https://xiaohuanxiong.com/api/web/llm/v2/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "sn-x", messages: [], stream: true }),
    })
    p.catch(() => {})
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(seenSignal, null, "流式且无宿主 signal 时不应加请求级超时")
  } finally {
    globalThis.fetch = real
  }
})

test("AB5：wrapFetch 合并 method/signal——Request+init.body 不再丢 method", async () => {
  cleanEnv()
  const { wrapFetch } = await import(url("opencode2.mjs"))
  const seen = []
  const send = async (url, init) => { seen.push({ url, init }); return jsonRes({ ok: true }) }
  const wrapped = wrapFetch(send, "", async () => ({ key: "K", headers: {}, fetch: send }))
  const req = new Request("https://x.invalid/v1/chat/completions", {
    method: "POST",
    body: '{"orig":1}',
    headers: { "Content-Type": "application/json" },
  })
  // ① Request + init.body：method 必须从 req 继承，signal  likewise
  await wrapped(req, { body: '{"a":1}', headers: {} })
  assert.equal(seen[0].init.method, "POST")
  assert.equal(seen[0].init.body, '{"a":1}')
  assert.equal(seen[0].init.signal, req.signal)
  // ② Request + 空 init：body 从 req 读，method/signal 继承
  const req2 = new Request("https://x.invalid/v1/chat/completions", { method: "POST", body: '{"orig":2}' })
  await wrapped(req2, {})
  assert.equal(seen[1].init.method, "POST")
  // 第十五轮改成 arrayBuffer：二进制上传逐字节透传，这里按字节比对（原来直接比字符串）
  const readBody = async (b) => (typeof b === "string" ? b : new TextDecoder().decode(b instanceof ArrayBuffer ? new Uint8Array(b) : b))
  assert.equal(await readBody(seen[1].init.body), '{"orig":2}')
  assert.equal(seen[1].init.signal, req2.signal)
  // ③ init.method 显式覆盖优先
  const req3 = new Request("https://x.invalid/v1/chat/completions", { method: "POST", body: "{}" })
  await wrapped(req3, { method: "PUT", body: "{}" })
  assert.equal(seen[2].init.method, "PUT")
  // ④ 纯 URL + init：原样透传
  await wrapped("https://x.invalid/v1/models", { method: "GET" })
  assert.equal(seen[3].init.method, "GET")
})

// tests/audit-round5.test.mjs —— 2026-12-11 第五轮全面自检发现的缺陷回归。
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

const b64url = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const mkJwt = (expSec) => `${b64url({ alg: "none" })}.${b64url({ exp: expSec, uid: "u-test" })}.sig`

test("AA1：apiGetJson 字符串业务码也归一，数字 200 成功码不误抛", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  const real = globalThis.fetch
  let payload = null
  globalThis.fetch = async () => jsonRes(payload)
  try {
    payload = { code: "200001", message: "登录态已过期" }
    await assert.rejects(() => _internal.apiGetJson("/x", "tok"), (e) => e.status === 401 && e.signIn === "expired")
    payload = { code: "200109", message: "账号已临时限制" }
    await assert.rejects(() => _internal.apiGetJson("/x", "tok"), (e) => /临时限制/.test(e.message) && e.signIn !== "expired")
    payload = { code: 200, data: { x: 1 } }
    assert.deepEqual(await _internal.apiGetJson("/x", "tok"), { x: 1 }, "数字 200 是成功码")
    payload = { code: "0", data: { x: 2 } }
    assert.deepEqual(await _internal.apiGetJson("/x", "tok"), { x: 2 })
    payload = { code: 0, data: { x: 3 } }
    assert.deepEqual(await _internal.apiGetJson("/x", "tok"), { x: 3 })
  } finally {
    globalThis.fetch = real
  }
})

test("AA2：usage 刷新成功后新 token 仍 401 → kept，不踢登录（与 loader 同规则）", async () => {
  cleanEnv()
  const { RaccoonAuthPlugin, _internal } = await import(url("index.mjs"))
  _internal.renewing.clear()
  _internal.renewed.clear()
  _internal.usageCache.clear()
  const plugin = await RaccoonAuthPlugin({ client: { auth: { set: async () => {} } }, magpie: {} })
  const future = Math.floor(Date.now() / 1000) + 3600
  const auth = { type: "oauth", access: mkJwt(future), refresh: "r1", expires: Date.now() + 3600_000, accountId: "acct-aa2" }
  const real = globalThis.fetch
  let refreshes = 0
  globalThis.fetch = async (input) => {
    const u = String(input)
    if (u.includes("/refresh")) {
      refreshes += 1
      return jsonRes({ code: 0, data: { access_token: mkJwt(future), refresh_token: "r2" } })
    }
    return jsonRes({ code: 200001, message: "登录态已过期" }, 401)
  }
  try {
    const out = await plugin.auth.usage(async () => auth)
    assert.equal(refreshes, 1, "应发生一次刷新")
    assert.equal(out.signIn, "kept", "新 token 仍被拒 = 上游问题，不是登录失效")
    assert.ok(out.error)
  } finally {
    globalThis.fetch = real
    _internal.renewing.clear()
    _internal.renewed.clear()
    _internal.usageCache.clear()
  }
})

test("AA3：catalog 并发去重 + 失败 30s 退避 + 跨模块共享", async () => {
  cleanEnv()
  const a = await import(url("index.mjs") + "?copy=r5a")
  const b = await import(url("index.mjs") + "?copy=r5b")
  assert.equal(a._internal.catalogState, b._internal.catalogState, "目录状态必须跨模块共享")
  const st = a._internal.catalogState
  Object.assign(st.cache, { origin: "", models: null, at: 0 })
  Object.assign(st, { inflight: null, inflightOrigin: "", failAt: 0, failOrigin: "" })
  const real = globalThis.fetch
  let calls = 0
  const catalog = { data: { categories: [{ models: [{ name: "sn-x", display_name: "sn-x", tags: [] }] }] } }
  globalThis.fetch = async () => {
    calls += 1
    await new Promise((r) => setTimeout(r, 40))
    return jsonRes(catalog)
  }
  try {
    const [m1, m2] = await Promise.all([a._internal.fetchLiveModels("tok"), b._internal.fetchLiveModels("tok")])
    assert.equal(calls, 1, "并发两路只发一次 catalog 请求")
    assert.equal(m1, m2)
    // 失败退避：清缓存后第一次失败，30s 内第二次不再打上游
    Object.assign(st.cache, { origin: "", models: null, at: 0 })
    globalThis.fetch = async () => { calls += 1; return jsonRes({}, 500) }
    await assert.rejects(() => a._internal.fetchLiveModels("tok"))
    const after = calls
    await assert.rejects(() => b._internal.fetchLiveModels("tok"), /退避/)
    assert.equal(calls, after, "退避期内不再发请求")
  } finally {
    globalThis.fetch = real
    Object.assign(st.cache, { origin: "", models: null, at: 0 })
    Object.assign(st, { inflight: null, inflightOrigin: "", failAt: 0, failOrigin: "" })
  }
})

test("AA4：slimChatBody 全字段判等——未枚举字段不同不误删，键序不同仍折叠", async () => {
  cleanEnv()
  const { slimChatBody, dedupeMessages } = await import(url("src/body-slim.mjs"))
  const pad = "x".repeat(1200)
  // ① 8 个已知字段相同但 audio 不同 → 两条都留（旧实现会误删）
  const m1 = { role: "assistant", content: pad, audio: { id: "a1" } }
  const m2 = { role: "assistant", content: pad, audio: { id: "a2" } }
  const out1 = dedupeMessages([m1, m2])
  assert.equal(out1.length, 2, "audio 不同不是可证重复")
  // ② 语义全等但键序不同 → 折叠
  const out2 = dedupeMessages([{ role: "user", content: pad }, { content: pad, role: "user" }])
  assert.equal(out2.length, 1)
  // ③ tool_call_id 不同 → 保留（第二轮回归不复发）
  const out3 = dedupeMessages([
    { role: "tool", content: pad, tool_call_id: "t1" },
    { role: "tool", content: pad, tool_call_id: "t2" },
  ])
  assert.equal(out3.length, 2)
  // ④ 整条链路：slimChatBody 对 ① 不改写
  const body = JSON.stringify({ model: "sn-x", messages: [m1, m2] })
  assert.equal(slimChatBody(body), null)
  // ⑤ annotations 等扩展字段同样参与判等
  const out5 = dedupeMessages([
    { role: "assistant", content: pad, annotations: [{ url: "u1" }] },
    { role: "assistant", content: pad, annotations: [{ url: "u2" }] },
  ])
  assert.equal(out5.length, 2)
})

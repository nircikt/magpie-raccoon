// tests/audit-round25.test.mjs —— 2026-12-11 第二十五轮全面自检发现的缺陷回归。
// 全部离线：mock fetch，不打真网、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const VALID_JWT = `${b64({ alg: "HS256" })}.${b64({ sub: "u1", exp: 9999999999 })}.sig`

test("AR25-1 warmCatalog 尊重 TTL：陈旧缓存触发刷新，不再永久早退", async () => {
  const { _internal } = await import(url("index.mjs"))
  const base = "https://r25.test/api/web/llm/v2"
  process.env.RACCOON_LLM_BASE_URL = base
  const st = _internal.catalogState
  const TTL = 10 * 60 * 1000
  const now = Date.now()
  // 模块捕获的是原对象引用，必须原地改（Object.assign），不能重新赋值 st.cache
  Object.assign(st.cache, { origin: base, models: [{ id: "m" }], at: now })
  assert.equal(_internal.catalogCacheFresh(base, now), true)
  assert.equal(_internal.catalogCacheFresh(base, now + TTL + 1), false) // 过期
  assert.equal(_internal.catalogCacheFresh("other", now), false)
  // 陈旧缓存 + mock fetch：warmCatalog 必须真的去刷新
  Object.assign(st.cache, { origin: base, models: [{ id: "m" }], at: now - TTL - 1000 })
  Object.assign(st.warm, { origin: "", retryAt: 0, pending: null })
  st.inflight = null; st.inflightOrigin = ""; st.failAt = 0; st.failOrigin = ""
  let calls = 0
  const origFetch = globalThis.fetch
  globalThis.fetch = async () => {
    calls++
    return { ok: true, status: 200, json: async () => ({ data: { categories: [{ models: [{ name: "m", params: { raccoon_thinking: { supported: true, display_levels: [{ value: "level_1" }] } } }] }] } }) }
  }
  try {
    const t0 = Date.now()
    await _internal.warmCatalog("tok")
    assert.ok(calls >= 1, "陈旧缓存应触发 catalog 拉取") // 旧代码早退 → calls 0 → 红
    assert.ok(st.cache.at >= t0, "缓存时间戳应被刷新") // 旧代码 at 仍是陈旧值 → 红
  } finally {
    globalThis.fetch = origFetch
    delete process.env.RACCOON_LLM_BASE_URL
    Object.assign(st.cache, { origin: "", models: null, at: 0 })
    Object.assign(st.warm, { origin: "", retryAt: 0, pending: null })
    st.inflight = null; st.inflightOrigin = ""; st.failAt = 0; st.failOrigin = ""
  }
})

test("AR25-2 parseCallbackInput：直接令牌必须是真 JWT，垃圾串不造僵尸座位", async () => {
  const { _internal } = await import(url("index.mjs"))
  const p = _internal.parseCallbackInput
  assert.throws(() => p("a.b.c", "st"), /JWT/) // 旧代码收下 a.b.c → 不抛 → 红
  assert.throws(() => p('{"access_token":"a.b.c"}', "st"), /JWT/)
  assert.equal(p(VALID_JWT, "st").direct.access, VALID_JWT)
  assert.equal(p(`{"access_token":"${VALID_JWT}"}`, "st").direct.access, VALID_JWT)
})
// tests/audit-round31.test.mjs —— 0.4.23：refresh 槽被 access 填满导致的反复掉线修复。
// 全部离线：mock fetch，不打真网、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { _internal, RaccoonAuthPlugin } from "../index.mjs"
import { credentialOf } from "../opencode2.mjs"

const I = _internal
const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } })
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
function jwt(claims, tag = "sig") {
  return "eyJhbGciOiJI." + b64(claims) + "." + tag
}
function cleanEnv() {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  process.env.RACCOON_RETRY_BASE_MS = "10"
  process.env.RACCOON_RETRY_CAP_MS = "20"
}
function cleanState() {
  const st = globalThis.__magpieRaccoonRenew
  if (st) {
    st.renewing.clear()
    st.renewed.clear()
  }
  I.catalogState.cache = { origin: "", models: null, at: 0 }
  I.catalogState.warm = { origin: "", retryAt: 0, pending: null }
}
async function withFetch(mock, fn) {
  const real = globalThis.fetch
  globalThis.fetch = mock
  try {
    return await fn()
  } finally {
    globalThis.fetch = real
  }
}
async function pluginFor(writes = []) {
  return await RaccoonAuthPlugin({
    client: {
      auth: {
        set: async ({ body }) => writes.push(body),
        lock: async (_p, run) => run(),
      },
    },
    magpie: { option: () => undefined },
  })
}
const CHAT_URL = "https://xiaohuanxiong.com/api/web/llm/v2/chat/completions"
function chatReq() {
  return new Request(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "sn-x", stream: false, messages: [{ role: "user", content: "hi" }] }),
    headers: { "Content-Type": "application/json" },
  })
}
const CATALOG = { data: { categories: [{ models: [{ name: "sn-x", display_name: "sn-x", tags: [] }] }] } }

function mockFetch({ refreshCalls, chat, onRefresh } = {}) {
  return async (input, init) => {
    const u = String(input?.url ?? input)
    if (u.includes("/model_catalog")) return jsonRes(CATALOG)
    if (u.includes("/refresh")) {
      if (refreshCalls) refreshCalls.push(String(JSON.parse(String(init?.body ?? "{}")).refresh_token ?? ""))
      if (onRefresh) return onRefresh(input, init)
      return jsonRes({ code: 200003, message: "authorization_verify_error", details: "authorization verify failed" }, 401)
    }
    if (u.includes("/user_info")) return jsonRes({ code: 0, data: {} })
    return chat ? chat(input, init, u) : jsonRes({ id: "r31", choices: [] })
  }
}

// ---- 1. 本地判定：只拒确定性坏槽位，不误杀真 refresh_token ----
test("R31-1 refreshUsable 只拒空值与 access 全等，Bearer 前缀与不同令牌均放行", () => {
  const access = jwt({ exp: 1798330789, iat: 1795738789, jti: "ak-6848-7341" })
  assert.equal(I.refreshUsable("", access), false)
  assert.equal(I.refreshUsable("   ", access), false)
  assert.equal(I.refreshUsable(undefined, access), false)
  assert.equal(I.refreshUsable(access, access), false, "宿主补的 access 槽不可用")
  assert.equal(I.refreshUsable("Bearer " + access, access), false, "带 Bearer 前缀仍是同一枚")
  assert.equal(I.refreshUsable("rt-opaque-123", access), true, "不透明真 refresh 放行")
  const otherJwt = jwt({ exp: 1798330789, jti: "rt-1234" })
  assert.equal(I.refreshUsable(otherJwt, access), true, "不同 JWT 放行")
  assert.equal(I.refreshUsable("rt-only", ""), true, "没有 access 可比时不猜")
})

// ---- 2. auth.refresh：坏槽位直接放弃，绝不花一次 /refresh ----
test("R31-2 auth.refresh 遇到 access===refresh 时返回 undefined，零次 /refresh 调用", async () => {
  cleanEnv()
  cleanState()
  const access = jwt({ exp: Math.floor(Date.now() / 1000) - 7200, jti: "ak-bad" })
  const auth = { type: "oauth", access, refresh: access, expires: Date.now() - 7200_000 }
  const refreshCalls = []
  const plugin = await pluginFor()
  await withFetch(mockFetch({ refreshCalls }), async () => {
    const out = await plugin.auth.refresh(auth)
    assert.equal(out, undefined)
  })
  assert.equal(refreshCalls.length, 0, "不再拿 access 去撞上游 401")
})

// ---- 3. 有效期内照常用：坏 refresh 槽不打断正常对话 ----
test("R31-3 access 仍有效时，access===refresh 不影响 chat（200、不刷新）", async () => {
  cleanEnv()
  cleanState()
  const access = jwt({ exp: Math.floor(Date.now() / 1000) + 7200, jti: "ak-fresh" })
  const auth = { type: "oauth", access, refresh: access, expires: Date.now() + 7200_000 }
  const refreshCalls = []
  const plugin = await pluginFor()
  await withFetch(mockFetch({ refreshCalls }), async () => {
    const loaded = await plugin.auth.loader(async () => auth)
    const req = chatReq()
    const res = await loaded.fetch(req, { body: await req.clone().text() })
    assert.equal(res.status, 200)
  })
  assert.equal(refreshCalls.length, 0)
})

// ---- 4. 过期后收敛为一次明确的「需要重新登录」，而不是 401 刷新失败 toast ----
test("R31-4 access 过期 + access===refresh → 401 expired 且文案指明不是真 refresh_token，零次 /refresh", async () => {
  cleanEnv()
  cleanState()
  const access = jwt({ exp: Math.floor(Date.now() / 1000) - 7200, jti: "ak-expired" })
  const auth = { type: "oauth", access, refresh: access, expires: Date.now() - 7200_000 }
  const refreshCalls = []
  const plugin = await pluginFor()
  await withFetch(mockFetch({ refreshCalls }), async () => {
    const loaded = await plugin.auth.loader(async () => auth)
    const req = chatReq()
    const res = await loaded.fetch(req, { body: await req.clone().text() })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("X-Magpie-Sign-In"), "expired")
    const body = await res.json()
    assert.match(body.error.message, /不是真的刷新令牌|请重新登录/)
    assert.doesNotMatch(body.error.message, /刷新 Token 失败/)
  })
  assert.equal(refreshCalls.length, 0)
})

// ---- 5. 真 refresh_token 不被误杀：正常刷新并回写 ----
test("R31-5 真 refresh_token 仍可续期，auth.set 收到新 access 与新 refresh", async () => {
  cleanEnv()
  cleanState()
  const access = jwt({ exp: Math.floor(Date.now() / 1000) - 7200, jti: "ak-old" })
  const auth = { type: "oauth", access, refresh: "rt-distinct-001", expires: Date.now() - 7200_000 }
  const refreshCalls = []
  const writes = []
  const plugin = await pluginFor(writes)
  await withFetch(
    mockFetch({
      refreshCalls,
      onRefresh: () =>
        jsonRes({
          code: 0,
          data: {
            access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 86400, jti: "ak-new" }),
            refresh_token: "rt-distinct-002",
          },
        }),
    }),
    async () => {
      const loaded = await plugin.auth.loader(async () => auth)
      const req = chatReq()
      const res = await loaded.fetch(req, { body: await req.clone().text() })
      assert.equal(res.status, 200)
      assert.equal(res.headers.get("X-Magpie-Sign-In"), "renewed")
    },
  )
  assert.deepEqual(refreshCalls, ["rt-distinct-001"])
  assert.ok(writes.length >= 1)
  assert.equal(writes.at(-1).refresh, "rt-distinct-002")
})

// ---- 6. 刷新响应若把 access 塞进 refresh_token，拒绝收下、保留旧值 ----
test("R31-6 上游返回 refresh_token === 新 access_token 时保留旧 refresh_token", async () => {
  cleanEnv()
  cleanState()
  const newAccess = jwt({ exp: Math.floor(Date.now() / 1000) + 86400, jti: "ak-rotated" })
  const auth = {
    type: "oauth",
    access: jwt({ exp: Math.floor(Date.now() / 1000) - 7200, jti: "ak-old" }),
    refresh: "rt-old-good",
    expires: Date.now() - 7200_000,
  }
  const plugin = await pluginFor()
  await withFetch(
    mockFetch({ onRefresh: () => jsonRes({ code: 0, data: { access_token: newAccess, refresh_token: newAccess } }) }),
    async () => {
      const out = await plugin.auth.refresh(auth)
      assert.equal(out.access, newAccess)
      assert.equal(out.refresh, "rt-old-good", "不把 access 当 refresh 落盘")
    },
  )
})

// ---- 7. 登录落盘：refresh===access 时只存空串，避免把假令牌留给宿主 ----
test("R31-7 toSuccessAuth 拒绝把与 access 相同的 refresh 存进凭证", async () => {
  cleanEnv()
  const access = jwt({ exp: 1798330789, iat: 1795738789, jti: "ak-6848-7341", sub: "pu-test", iss: "xiaohuanxiong.com/iam" })
  await withFetch(mockFetch(), async () => {
    const bad = await I.toSuccessAuth(access, access)
    assert.equal(bad.type, "success")
    assert.equal(bad.refresh, "")
    const good = await I.toSuccessAuth(access, "rt-real")
    assert.equal(good.refresh, "rt-real")
  })
})

// ---- 8. OpenCode 2.x 兼容层同样不把假 refresh 交出去 ----
test("R31-8 credentialOf 丢弃与 access 相同的 refresh，保留真 refresh", () => {
  const access = jwt({ exp: 1798330789, jti: "ak-oc2" })
  const c1 = credentialOf("raccoon", { type: "success", access, refresh: access, expires: 1798330789000 })
  assert.equal(c1.refresh, "")
  assert.equal(c1.access, access)
  const c2 = credentialOf("raccoon", { type: "success", access, refresh: "rt-real", expires: 1798330789000 })
  assert.equal(c2.refresh, "rt-real")
})

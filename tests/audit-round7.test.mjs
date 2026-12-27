// tests/audit-round7.test.mjs —— 2026-12-11 第七轮全面自检发现的缺陷回归。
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
  Object.assign(process.env, extra)
}

const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } })

const b64url = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const mkJwt = (expSec) => `${b64url({ alg: "none" })}.${b64url({ exp: expSec, uid: "u-test" })}.sig`

async function pluginOf() {
  const { RaccoonAuthPlugin, _internal } = await import(url("index.mjs"))
  _internal.renewing.clear()
  _internal.renewed.clear()
  const plugin = await RaccoonAuthPlugin({ client: { auth: { set: async () => {} } }, magpie: {} })
  return { plugin, _internal }
}

const AUTH = () => ({
  type: "oauth",
  access: mkJwt(Math.floor(Date.now() / 1000) + 3600),
  refresh: "r1",
  expires: Date.now() + 3600_000,
  accountId: "acct-r7",
})

test("AC1：refresh 钩子瞬态失败（5xx/429/网络）返 undefined 保留旧 token，不裸抛", async () => {
  cleanEnv()
  const { plugin, _internal } = await pluginOf()
  const real = globalThis.fetch
  try {
    for (const status of [500, 429, 503]) {
      _internal.renewing.clear()
      _internal.renewed.clear()
      globalThis.fetch = async () => jsonRes({ code: 1, message: "busy" }, status)
      const out = await plugin.auth.refresh(AUTH())
      assert.equal(out, undefined, `HTTP ${status} 应保留旧 token`)
    }
    // 网络层直接抛错同样保留
    _internal.renewing.clear()
    _internal.renewed.clear()
    globalThis.fetch = async () => { throw new Error("ECONNRESET") }
    assert.equal(await plugin.auth.refresh(AUTH()), undefined)
  } finally {
    globalThis.fetch = real
    _internal.renewing.clear()
    _internal.renewed.clear()
  }
})

test("AC2：refresh 钩子终局 401 仍抛 expired，宿主才知道要重登", async () => {
  cleanEnv()
  const { plugin, _internal } = await pluginOf()
  const real = globalThis.fetch
  globalThis.fetch = async () => jsonRes({ code: 200001, message: "登录态已过期" }, 401)
  try {
    await assert.rejects(() => plugin.auth.refresh(AUTH()), (e) => e.signIn === "expired")
  } finally {
    globalThis.fetch = real
    _internal.renewing.clear()
    _internal.renewed.clear()
  }
})

test("AC3：refresh 成功返回新凭据 + 手机号掩码上卡", async () => {
  cleanEnv()
  const { plugin, _internal } = await pluginOf()
  const real = globalThis.fetch
  const future = Math.floor(Date.now() / 1000) + 7200
  globalThis.fetch = async (input) => {
    const u = String(input)
    if (u.includes("/refresh")) return jsonRes({ code: 0, data: { access_token: mkJwt(future), refresh_token: "r2" } })
    if (u.includes("/user_info")) return jsonRes({ code: 0, data: { phone: "13812348000" } })
    return jsonRes({}, 404)
  }
  try {
    const out = await plugin.auth.refresh(AUTH())
    assert.ok(out && out.refresh === "r2")
    assert.equal(out.expires, future * 1000)
    assert.equal(out.phone, "138****8000")
    assert.equal(out.cardName, "138****8000")
  } finally {
    globalThis.fetch = real
    _internal.renewing.clear()
    _internal.renewed.clear()
    _internal.phoneByToken.clear()
  }
})

test("AC4：phoneByToken 跨模块共享（陷阱 #90），一次 user_info 两路复用", async () => {
  cleanEnv()
  const a = await import(url("index.mjs") + "?copy=r7a")
  const b = await import(url("index.mjs") + "?copy=r7b")
  assert.equal(a._internal.phoneByToken, b._internal.phoneByToken)
  const real = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => { calls += 1; return jsonRes({ code: 0, data: { phone: "13812348000" } }) }
  try {
    const p1 = await a._internal.accountPhoneOf("tok-share")
    const p2 = await b._internal.accountPhoneOf("tok-share")
    assert.equal(p1, "138****8000")
    assert.equal(p2, p1)
    assert.equal(calls, 1, "第二份模块命中共享缓存，不再打 user_info")
  } finally {
    globalThis.fetch = real
    a._internal.phoneByToken.clear()
  }
})

test("AC5：desktop / 无 refresh 的 refresh 钩子直接 undefined，不发请求", async () => {
  cleanEnv()
  const { plugin } = await pluginOf()
  const real = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => { calls += 1; return jsonRes({}) }
  try {
    assert.equal(await plugin.auth.refresh({ ...AUTH(), source: "desktop" }), undefined)
    // 0.4.25 起 refresh 为空/坏槽位会在「到期前 7 天窗口」内走授权码轮换（见 R32-*），
    // 所以这里用 8 天寿命的令牌表达「还不到续期窗口 → 什么都不做」。
    const far = Math.floor(Date.now() / 1000) + 8 * 86400
    assert.equal(
      await plugin.auth.refresh({ ...AUTH(), access: mkJwt(far), expires: Date.now() + 8 * 86400_000, refresh: "" }),
      undefined,
    )
    assert.equal(await plugin.auth.refresh({ type: "api", key: "k" }), undefined)
    assert.equal(calls, 0)
  } finally {
    globalThis.fetch = real
  }
})

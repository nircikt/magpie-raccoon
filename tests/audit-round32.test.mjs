// tests/audit-round32.test.mjs —— 0.4.25：授权码轮换自动续期（免每 30 天人工重登）。
// 全部离线：mock fetch + 注入 solve，不打真网、不起 Chrome、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { _internal, RaccoonAuthPlugin } from "../index.mjs"
import { solveCaptchaParam, acquireChromeSlot, releaseChromeSlot, chromeSlotLimit } from "../scripts/claim-captcha.mjs"

const I = _internal
const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } })
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
function jwt(exp, jti = "ak-" + Math.random().toString(36).slice(2)) {
  return "eyJhbGciOiJI." + b64({ exp, iat: exp - 2592000, jti, iss: "xiaohuanxiong.com/iam", sid: "sess-t" }) + ".sig"
}
function cleanEnv(extra = {}) {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  process.env.RACCOON_RETRY_BASE_MS = "10"
  process.env.RACCOON_RETRY_CAP_MS = "20"
  Object.assign(process.env, extra)
}
function cleanState() {
  const st = globalThis.__magpieRaccoonRenew
  if (st) {
    st.renewing?.clear()
    st.renewed?.clear()
    st.codeRenewAt?.clear()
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

function renewalFetch({ calls = [], mint = "ok", code = "ok" } = {}) {
  return async (input, init) => {
    const u = String(input?.url ?? input)
    const body = String(init?.body ?? "{}")
    if (u.includes("/model_catalog")) return jsonRes({ data: { categories: [] } })
    if (u.includes("/user_info")) return jsonRes({ code: 0, data: {} })
    if (u.includes("/authorization_code") && !u.includes("login_with")) {
      calls.push({ path: "mint", auth: init?.headers?.Authorization ?? "", body })
      if (mint === "fail") return jsonRes({ code: 100006, biz_code: "COMMON_CAPTCHA_VERIFY", message: "captcha_verify_error" })
      return jsonRes({ code: 0, data: { captcha_result: true, authorization_code: "ac_probe_123", expires_in: 300 } })
    }
    if (u.includes("/login_with_authorization_code")) {
      calls.push({ path: "exchange", body })
      if (code === "fail") return jsonRes({ code: 200035, biz_code: "COMMON_AUTHORIZATION_CODE_NOT_FOUND" })
      const newExp = Math.floor(Date.now() / 1000) + 30 * 86400
      return jsonRes({ code: 0, data: { access_token: jwt(newExp, "ak-fresh"), refresh_token: jwt(newExp, "ak-fresh") } })
    }
    return jsonRes({ id: "r32", choices: [] })
  }
}

// ---- 1. 续期窗口：只在「未过期且进入提前窗口」轮换 ----
test("R32-1 shouldCodeRenew 只在剩余寿命 ≤7 天且 >0 时为真，RACCOON_RENEW_LEAD_DAYS 可调", () => {
  cleanEnv()
  cleanState()
  const now = Date.now()
  assert.equal(I.shouldCodeRenew({ access: "a", expires: now + 20 * 86400_000 }), false, "20 天后不急着换")
  assert.equal(I.shouldCodeRenew({ access: "a", expires: now + 3 * 86400_000 }), true, "3 天内换码")
  assert.equal(I.shouldCodeRenew({ access: "a", expires: now - 1000 }), false, "已过期换不了码")
  assert.equal(I.shouldCodeRenew({ access: "", expires: now + 3 * 86400_000 }), false)
  cleanEnv({ RACCOON_RENEW_LEAD_DAYS: "2" })
  assert.equal(I.codeRenewLeadMs(), 2 * 86400_000)
  assert.equal(I.shouldCodeRenew({ access: "a", expires: now + 3 * 86400_000 }), false)
  cleanState()
})

// ---- 2. 完整换码链路：滑块 → authorization_code → 新 30 天令牌 ----
test("R32-2 renewByAuthorizationCode 走两步协议并返回新 access（refresh 仍等于 access 时留空）", async () => {
  cleanEnv()
  cleanState()
  const old = jwt(Math.floor(Date.now() / 1000) + 2 * 86400)
  const a = { type: "oauth", access: old, refresh: old, expires: Date.now() + 2 * 86400_000, accountId: "acct-r32-chain" }
  const calls = []
  let solved = 0
  await withFetch(renewalFetch({ calls }), async () => {
    const next = await I.renewByAuthorizationCode(a, { solve: async () => (solved++, "captcha_param_ok") })
    assert.ok(next)
    assert.notEqual(next.access, old)
    assert.equal(next.refresh, "", "上游把 access 放进 refresh_token 时不落盘")
    assert.ok(next.expires > Date.now() + 20 * 86400_000)
  })
  assert.equal(solved, 1)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].path, "mint")
  assert.equal(calls[0].auth, "Bearer " + old)
  assert.equal(JSON.parse(calls[0].body).captcha_param, "captcha_param_ok")
  assert.equal(calls[1].path, "exchange")
  assert.equal(JSON.parse(calls[1].body).authorization_code, "ac_probe_123")
})

// ---- 3. 节流：6 小时内不重复过滑块 ----
test("R32-3 同账号 6h 内只过一次滑块，避免反复起 Chrome", async () => {
  cleanEnv()
  cleanState()
  const old = jwt(Math.floor(Date.now() / 1000) + 2 * 86400)
  const a = { type: "oauth", access: old, refresh: old, expires: Date.now() + 2 * 86400_000, accountId: "acct-r32-throttle" }
  let solved = 0
  await withFetch(renewalFetch(), async () => {
    await I.renewByAuthorizationCode(a, { solve: async () => (solved++, "p") })
    const second = await I.renewByAuthorizationCode(a, { solve: async () => (solved++, "p") })
    assert.equal(second, null)
  })
  assert.equal(solved, 1)
})

// ---- 4. 滑块失败：不抛 401、不踢下线，保留旧凭据 ----
test("R32-4 滑块失败时 auth.refresh 返回 undefined 且不碰换码接口", async () => {
  cleanEnv()
  cleanState()
  const old = jwt(Math.floor(Date.now() / 1000) + 2 * 86400)
  const auth = { type: "oauth", access: old, refresh: old, expires: Date.now() + 2 * 86400_000, accountId: "acct-r32-fail" }
  const calls = []
  const plugin = await pluginFor()
  globalThis.__magpieRaccoonCaptchaSolver = async () => ""
  try {
    await withFetch(renewalFetch({ calls }), async () => {
      assert.equal(await plugin.auth.refresh(auth), undefined, "不抛 expired、不踢下线")
      assert.equal(await I.renewByAuthorizationCode(auth), null)
    })
  } finally {
    delete globalThis.__magpieRaccoonCaptchaSolver
  }
  assert.equal(calls.length, 0)
})

// ---- 4b. 集成：auth.refresh 通过换码拿新令牌 ----
test("R32-4b auth.refresh 在提前窗口内自动换码并返回新 30 天令牌", async () => {
  cleanEnv()
  cleanState()
  const old = jwt(Math.floor(Date.now() / 1000) + 2 * 86400)
  const auth = { type: "oauth", access: old, refresh: old, expires: Date.now() + 2 * 86400_000, accountId: "acct-r32-hostrefresh" }
  const calls = []
  const plugin = await pluginFor()
  globalThis.__magpieRaccoonCaptchaSolver = async () => "param-from-host"
  try {
    await withFetch(renewalFetch({ calls }), async () => {
      const out = await plugin.auth.refresh(auth)
      assert.ok(out)
      assert.notEqual(out.access, old)
      assert.equal(out.refresh, "")
      assert.ok(out.expires > Date.now() + 20 * 86400_000)
    })
  } finally {
    delete globalThis.__magpieRaccoonCaptchaSolver
  }
  assert.equal(calls.length, 2)
  assert.equal(JSON.parse(calls[0].body).captcha_param, "param-from-host")
})

// ---- 5. 上游换码失败（captcha_param 被拒）也不炸 ----
test("R32-5 /authorization_code 业务失败时 renewByAuthorizationCode 返回 null", async () => {
  cleanEnv()
  cleanState()
  const old = jwt(Math.floor(Date.now() / 1000) + 2 * 86400)
  const a = { type: "oauth", access: old, refresh: old, expires: Date.now() + 2 * 86400_000, accountId: "acct-r32-mintfail" }
  const calls = []
  await withFetch(renewalFetch({ calls, mint: "fail" }), async () => {
    const res = await I.renewByAuthorizationCode(a, { solve: async () => "bad_param" })
    assert.equal(res, null)
  })
  assert.equal(calls.length, 1, "mint 失败就不去兑换")
})

// ---- 6. claim-captcha 已导出无头滑块入口 ----
test("R32-6 claim-captcha.mjs 导出 solveCaptchaParam 供续期复用", () => {
  assert.equal(typeof solveCaptchaParam, "function")
})

// ---- 7. Chrome 并发闸：默认 1 个窗口，最多 2 个 ----
test("R32-7 Chrome 并发闸默认 1、硬上限 2，且第二次 acquire 会排队", async () => {
  delete process.env.RACCOON_CHROME_MAX
  assert.equal(chromeSlotLimit(), 1)
  process.env.RACCOON_CHROME_MAX = "9"
  assert.equal(chromeSlotLimit(), 2, "硬上限 2")
  process.env.RACCOON_CHROME_MAX = "1"
  await acquireChromeSlot()
  let second = false
  const p = acquireChromeSlot().then(() => {
    second = true
  })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(second, false, "第一个没释放时第二个必须排队")
  releaseChromeSlot()
  await p
  assert.equal(second, true)
  releaseChromeSlot()
  delete process.env.RACCOON_CHROME_MAX
})

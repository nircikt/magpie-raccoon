// tests/claim-captcha.test.mjs —— 每日积分自动领取（阿里云滑块）脚本的离线回归
//
// 这些断言不联网、不开浏览器：只锁住「轨迹形状」「服务端返回码语义」「发布清单」三件
// 容易被后续改动悄悄弄坏的事。真机验证见 docs/claim-captcha.md 的实测矩阵。

import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, existsSync, mkdtempSync, rmSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

import { trajectory, claim, sweepStaleProfiles, normalizeToken, assertRuntime, precheck } from "../scripts/claim-captcha.mjs"
import { leaksOf, LOCAL_PATH } from "../scripts/check.mjs"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")

// 确定性伪随机，形状断言要可复现
function seeded(seed) {
  let s = seed >>> 0
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296)
}

test("AK1 轨迹：单调不回退、终点精确到 dist", () => {
  const pts = trajectory(280, seeded(7))
  assert.ok(pts.length >= 25 && pts.length <= 70, `步数应在 25~70，实际 ${pts.length}`)
  for (let i = 1; i < pts.length; i++) {
    assert.ok(pts[i].p >= pts[i - 1].p, `第 ${i} 步回退了：${pts[i - 1].p} → ${pts[i].p}`)
  }
  assert.equal(pts.at(-1).p, 1)
  assert.equal(pts.at(-1).x, 280)
  assert.equal(pts[0].p > 0 && pts[0].p < 0.03, true, "第一步必须是小位移（慢逼近）")
})

test("AK2 轨迹：静止帧 + 加速段比犹豫段快 + 犹豫后甩鞭", () => {
  const pts = trajectory(280, seeded(11))
  const holdPairs = pts.filter((o, i) => i > 0 && o.p === pts[i - 1].p).length
  assert.ok(holdPairs >= 2, `至少 2 个静止帧，实际 ${holdPairs}`)

  const stepsIn = (lo, hi) => pts
    .map((o, i) => (i === 0 ? null : { at: o.p, d: o.p - pts[i - 1].p }))
    .filter((s) => s && s.d > 0 && s.at > lo && s.at <= hi)
    .map((s) => s.d)
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length

  const accel = stepsIn(0.22, 0.7)
  const hesitate = stepsIn(0.7, 0.92)
  assert.ok(accel.length > 3 && hesitate.length > 1, "两个阶段都要有足够步数")
  assert.ok(mean(accel) > mean(hesitate), `加速段均步应大于犹豫段（${mean(accel).toFixed(4)} vs ${mean(hesitate).toFixed(4)}）`)

  // 甩鞭：静止帧结束后的第一记位移必须比犹豫期任何一步都大
  const whip = pts.find((o) => o.p > 0.92 && o.p <= 0.955)
  assert.ok(whip, "静止帧之后要有甩鞭步")
  const whipStep = whip.p - 0.92
  assert.ok(whipStep > Math.max(...hesitate), `甩鞭步应大于犹豫段最大步（${whipStep.toFixed(4)} vs ${Math.max(...hesitate).toFixed(4)}）`)
})

test("AK3 轨迹：不同种子形状不同（不是写死的常数表）", () => {
  const a = trajectory(280, seeded(1)).map((o) => +o.p.toFixed(5))
  const b = trajectory(280, seeded(999)).map((o) => +o.p.toFixed(5))
  assert.notDeepEqual(a, b)
})

// ---- claim() 的返回码语义：用假 fetch，不碰网络 ----
function stubFetch(responses) {
  const calls = []
  const saved = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const path = String(url).replace(/^https:\/\/[^/]+/, "")
    calls.push({ path, body: init?.body ? JSON.parse(init.body) : null })
    const r = responses(path, init)
    return { status: r.status, json: async () => r.body }
  }
  return { calls, restore: () => { globalThis.fetch = saved } }
}

const PREPARE_OK = { status: 200, body: { code: 0, biz_code: "OK", data: { claim_token: "tok-1", points: 300, business_date: "2026-12-11" } } }
const SETTING_CLAIMED = { status: 200, body: { code: 0, data: { daily_point_claim: { enabled: true, status: "claimed", points: 300 } } } }

test("AK4 claim：1000204（今日已领）算成功，且 captchaAccepted 为真", async () => {
  const s = stubFetch((path) => {
    if (path.endsWith("/prepare")) return PREPARE_OK
    if (path.endsWith("/setting_info")) return SETTING_CLAIMED
    return { status: 409, body: { code: 1000204, biz_code: "POINTS_DAILY_CLAIM_ALREADY_CLAIMED", message: "already_claimed" } }
  })
  try {
    const out = await claim("tkn", "real-param")
    assert.equal(out.ok, true)
    assert.equal(out.claimed, true)
    assert.equal(out.captchaAccepted, true)
    assert.equal(out.prepare.points, 300)
    const sent = s.calls.find((c) => c.path.endsWith("/daily-claim"))
    assert.equal(sent.body.captcha_param, "real-param")
    assert.equal(sent.body.claim_token, "tok-1")
  } finally { s.restore() }
})

test("AK5 claim：1000201（验证码无效）必须判失败且 captchaAccepted 为假", async () => {
  const s = stubFetch((path) => {
    if (path.endsWith("/prepare")) return PREPARE_OK
    if (path.endsWith("/setting_info")) return SETTING_CLAIMED
    return { status: 400, body: { code: 1000201, biz_code: "POINTS_DAILY_CLAIM_CAPTCHA_INVALID", message: "captcha_invalid" } }
  })
  try {
    const out = await claim("tkn", "dummy")
    assert.equal(out.ok, false)
    assert.equal(out.captchaAccepted, false)
  } finally { s.restore() }
})

test("AK6 claim：200 + code 0 才是真到账", async () => {
  const s = stubFetch((path) => {
    if (path.endsWith("/prepare")) return PREPARE_OK
    if (path.endsWith("/setting_info")) return SETTING_CLAIMED
    return { status: 200, body: { code: 0, biz_code: "OK", data: { available_points: 3300 } } }
  })
  try {
    const out = await claim("tkn", "real-param")
    assert.equal(out.ok, true)
    assert.equal(out.claim.available, 3300)
  } finally { s.restore() }
})

test("AK7 claim：厂商不发 claim_token 时不提交领取（已领/不可领）", async () => {
  const s = stubFetch((path) => {
    if (path.endsWith("/prepare")) return { status: 200, body: { code: 0, data: { points: 300 } } }
    return SETTING_CLAIMED
  })
  try {
    const out = await claim("tkn", "p")
    assert.equal(out.claimed, true)
    assert.equal(s.calls.some((c) => c.path.endsWith("/daily-claim")), false, "没有 token 就不许发领取请求")
  } finally { s.restore() }
})

test("AK8 claim：--dry 只过滑块不提交", async () => {
  const s = stubFetch((path) => {
    if (path.endsWith("/prepare")) return PREPARE_OK
    return SETTING_CLAIMED
  })
  try {
    const out = await claim("tkn", "p", { dry: true })
    assert.equal(out.dryRun, true)
    assert.equal(s.calls.some((c) => c.path.endsWith("/daily-claim")), false)
  } finally { s.restore() }
})

test("AK11 残留 profile 自动清扫（超时被 kill 时 finally 不跑，别越攒越多）", () => {
  const base = tmpdir()
  const oldDir = mkdtempSync(join(base, "rc-claim-profile-"))
  const freshDir = mkdtempSync(join(base, "rc-claim-profile-"))
  try {
    // 把 one 的 mtime 推到两小时前
    const past = new Date(Date.now() - 2 * 3600_000)
    utimesSync(oldDir, past, past)
    const n = sweepStaleProfiles(3600_000)
    assert.ok(n >= 1, `应至少清掉 1 个旧 profile，实际 ${n}`)
    assert.equal(existsSync(oldDir), false, "两小时前的 profile 必须被删")
    assert.equal(existsSync(freshDir), true, "刚建的 profile 绝不能被删")
  } finally {
    for (const d of [oldDir, freshDir]) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
  }
})

test("AK12 normalizeToken：手填成 Bearer/带引号/带换行也能用", () => {
  assert.equal(normalizeToken("  Bearer eyJhbGciOi  "), "eyJhbGciOi")
  assert.equal(normalizeToken('"eyJhbGciOi"'), "eyJhbGciOi")
  assert.equal(normalizeToken("'eyJhbGciOi'"), "eyJhbGciOi")
  assert.equal(normalizeToken("eyJhbGciOi\r\n"), "eyJhbGciOi")
  assert.equal(normalizeToken("ey\tJhb Gci"), "eyJhb Gci", "只去控制字符，空格原样保留")
  assert.equal(normalizeToken(null), "")
})

test("AK13 claim：prepare 失败（429）不许假报「今日已领取」", async () => {
  const s = stubFetch((path) => {
    if (path.endsWith("/prepare")) return { status: 429, body: { code: 1000030, message: "too many requests" } }
    return SETTING_CLAIMED
  })
  try {
    const out = await claim("tkn", "p")
    assert.equal(out.ok, false, "限流不是成功")
    assert.equal(out.claimed, false, "限流更不能说成已领取")
    assert.equal(out.error?.at, "prepare")
    assert.equal(out.error.status, 429)
    assert.equal(s.calls.some((c) => c.path.endsWith("/daily-claim")), false)
  } finally { s.restore() }
})

test("AK14 claim：拿不到响应体时 captchaAccepted 是 null（不知道 ≠ 通过）", async () => {
  const s = stubFetch((path) => {
    if (path.endsWith("/prepare")) return PREPARE_OK
    return { status: 502, body: null }
  })
  try {
    const out = await claim("tkn", "p")
    assert.equal(out.captchaAccepted, null)
    assert.equal(out.ok, false)
  } finally { s.restore() }
})

test("AK15 assertRuntime：没有内置 WebSocket 时报「需要 Node 22+」而不是 TypeError", () => {
  assert.doesNotThrow(() => assertRuntime())
  const saved = globalThis.WebSocket
  try {
    delete globalThis.WebSocket
    assert.throws(() => assertRuntime(), /Node 22\+/)
  } finally { globalThis.WebSocket = saved }
})

test("AK16 sweepStaleProfiles：默认阈值清四十分钟前的，十分钟前的绝不动（防互删正在跑的实例）", () => {
  const base = tmpdir()
  const forty = mkdtempSync(join(base, "rc-claim-profile-"))
  const tenMin = mkdtempSync(join(base, "rc-claim-profile-"))
  try {
    const old = new Date(Date.now() - 40 * 60_000)
    const recent = new Date(Date.now() - 10 * 60_000)
    utimesSync(forty, old, old)
    utimesSync(tenMin, recent, recent)
    sweepStaleProfiles()
    assert.equal(existsSync(forty), false, "四十分钟前的陈尸应清掉")
    // 第十四轮实测有一次页面加载挂起 >5 分钟；阈值太短会把**另一个正在跑**的实例目录删掉
    assert.equal(existsSync(tenMin), true, "十分钟前的目录可能是另一个正在跑的实例，不能删")
  } finally {
    for (const d of [forty, tenMin]) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
  }
})

test("AK17 claim：setting_info 网络抖动不许让已过滑块的这次提交白扔", async () => {
  const s = stubFetch((path) => {
    if (path.endsWith("/prepare")) return PREPARE_OK
    if (path.endsWith("/setting_info")) throw new Error("socket hang up")
    return { status: 200, body: { code: 0, biz_code: "OK", data: { available_points: 3300 } } }
  })
  try {
    const out = await claim("tkn", "real-param")
    assert.equal(out.ok, true, "旁证接口抖动不该把正事搞砸")
    assert.equal(out.dailyClaim, null)
  } finally { s.restore() }
})

test("AK18 precheck：401 立刻判定令牌不可用（不白起浏览器）", async () => {
  const s = stubFetch(() => ({ status: 401, body: { code: 401, message: "unauthenticated" } }))
  try {
    const pc = await precheck("bad-token")
    assert.equal(pc.status, 401)
    assert.equal(pc.daily, null)
  } finally { s.restore() }
})

test("AK19 precheck：读得到 setting 时带出 daily_point_claim", async () => {
  const s = stubFetch(() => SETTING_CLAIMED)
  try {
    const pc = await precheck("ok")
    assert.equal(pc.status, 200)
    assert.equal(pc.daily.status, "claimed")
    assert.equal(pc.daily.enabled, true)
  } finally { s.restore() }
})

test("AK20 precheck：网关空体（502）不假装读到了状态", async () => {
  const s = stubFetch(() => ({ status: 502, body: null }))
  try {
    const pc = await precheck("ok")
    assert.equal(pc.status, 502)
    assert.equal(pc.daily, null)
  } finally { s.restore() }
})

// ---- 发布清单 & 泄漏门 ----
test("AK9 领取脚本随包发布（files 里有它，否则装上就是个死指针）", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
  assert.ok(pkg.files.includes("scripts/claim-captcha.mjs"), "package.json.files 必须包含 scripts/claim-captcha.mjs")
  assert.ok(pkg.scripts["claim:captcha"], "package.json 要有 claim:captcha 脚本入口")
})

test("AK10 泄漏门：程序安装路径不算泄漏，用户名路径才算", () => {
  const prog = "C:" + "/Program Files/Google/Chrome/Application/chrome.exe"
  assert.deepEqual(leaksOf(`const cands = ["${prog}"]`), [], "系统程序路径是代码常量，不该被判泄漏")

  const home = "C:" + "\\" + "Us" + "ers" + "\\" + "someone" + "\\" + ".config/magpie/plugin-auth.json"
  assert.ok(LOCAL_PATH.test(home), "带用户名的盘符路径必须被拦")
  assert.deepEqual(leaksOf(`const f = "${home}"`), ["本机路径"])
})

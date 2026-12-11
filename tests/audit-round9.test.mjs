// tests/audit-round9.test.mjs —— 2026-12-11 厂商领取形式改版（两步+滑块验证码）兼容性回归。
// 全部离线：只 stub 全局 fetch，不打真网、不碰真实凭据。
// 厂商新形式（官网前端实测）：POST /api/web/points/v2/daily-claim/prepare → claim_token，
// 阿里云滑块 captcha_param，POST /api/web/points/v2/daily-claim {claim_token, captcha_param}。
// 验证码必经 → 插件不代领，只判定状态 + 提示 + 开页按钮（skill G3/captcha 铁律）。
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { rmSync } from "node:fs"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

// 领取状态文件改道临时目录，不污染真实 magpie 配置目录
const STATE_DIR = join(tmpdir(), `rc-r9-state-${process.pid}`)
after(() => rmSync(STATE_DIR, { recursive: true, force: true }))

function cleanEnv() {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  process.env.RACCOON_TOP_BALANCE_FILE = join(STATE_DIR, "top-balance.json")
}

const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } })

const today = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
const grantBill = (day) => ({ bill_id: "g-" + day, points: 300, biz_type: "daily_grant", event_name: "每日积分发放", created_at: `${day}T15:20:56+08:00` })

// 新形态 setting_info：带 points / business_date_timestamp 新字段
const claim = (status, enabled = true) => ({
  enabled,
  status,
  points: 300,
  business_date_timestamp: Date.parse(today() + "T00:00:00+08:00"),
})

function stubFetch({ claimObj, bills }) {
  return async (input) => {
    const u = String(input)
    if (u.includes("/office/v3/setting_info")) return jsonRes({ code: 0, data: { daily_point_claim: claimObj, available_points: 1026 } })
    if (u.includes("/points/v2/bills")) return jsonRes({ code: 0, data: { items: bills, next_cursor: "" } })
    if (u.includes("/login/points/grant")) return jsonRes({ code: 0, data: { granted: false } })
    return jsonRes({}, 404)
  }
}

async function checkinWith(stub) {
  const { RaccoonAuthPlugin } = await import(url("index.mjs"))
  const plugin = await RaccoonAuthPlugin({ client: { auth: { set: async () => {} } }, magpie: {} })
  const auth = { type: "oauth", access: "tok-r9", refresh: "", expires: Date.now() + 3600_000, accountId: "acct-r9", onboardingSettled: true }
  const real = globalThis.fetch
  globalThis.fetch = stub
  try {
    return await plugin.auth.checkin(async () => auth)
  } finally {
    globalThis.fetch = real
  }
}

test("AE1：新形态 claimable → 报待领取+滑块验证提示+官网 /work/home，不假报已签到", async () => {
  cleanEnv()
  const out = await checkinWith(stubFetch({ claimObj: claim("claimable"), bills: [] }))
  assert.equal(out.outcome, "captcha")
  // 第十二轮把文案改成给出今日分数与真实原因（服务端强制 1000201），
  // 这里只约束「必须提到滑块 + 官网 + 时限」，不锁死整句。
  assert.match(out.message, /滑块/)
  assert.match(out.message, /xiaohuanxiong\.com\/work\/home/)
  assert.match(out.message, /24:00/)
})

test("AE2：新形态 claimed（带 points/business_date_timestamp）→ 今日已领取", async () => {
  cleanEnv()
  const out = await checkinWith(stubFetch({ claimObj: claim("claimed"), bills: [grantBill(today())] }))
  assert.equal(out.outcome, "done")
  assert.match(out.message, /已领取/)
})

test("AE3：厂商关闭领取开关但今日流水已发放 → 认流水报已签到", async () => {
  cleanEnv()
  const out = await checkinWith(stubFetch({ claimObj: claim("claimable", false), bills: [grantBill(today())] }))
  assert.equal(out.outcome, "done")
  assert.match(out.message, /今日已签到/)
})

test("AE4：dailyClaimOf 对新字段稳定：只认 enabled+status，未知状态不假报", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  assert.equal(_internal.dailyClaimOf({ daily_point_claim: claim("claimable") }), "claimable")
  assert.equal(_internal.dailyClaimOf({ daily_point_claim: claim("claimed") }), "claimed")
  assert.equal(_internal.dailyClaimOf({ daily_point_claim: claim("processing") }), "")
  assert.equal(_internal.dailyClaimOf({ daily_point_claim: { enabled: false, status: "claimable", points: 300 } }), "")
  assert.equal(_internal.dailyClaimOf({}), "")
})

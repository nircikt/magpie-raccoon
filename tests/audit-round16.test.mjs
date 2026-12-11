// tests/audit-round16.test.mjs —— 2026-12-11 第十六轮全面自检发现的缺陷回归。
// 全部离线：不打真网、不碰真实凭据、不起浏览器。
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

test("AR16-1 precheckVerdict：429/5xx 必须停手，不许再起浏览器白过滑块", async () => {
  const { precheckVerdict } = await import(url("scripts/claim-captcha.mjs"))

  // 429：注释承诺「被限流时先停手」，旧代码只认 401/403，429 照样起浏览器
  const r429 = precheckVerdict({ status: 429, daily: null })
  assert.equal(r429.stop, true)
  assert.equal(r429.ok, false)
  assert.match(r429.reason, /429/)

  // 5xx 同样停手
  for (const status of [500, 502, 503]) {
    const r = precheckVerdict({ status, daily: null })
    assert.equal(r.stop, true, `HTTP ${status} 应停手`)
    assert.equal(r.ok, false)
  }

  // 401/403 保持原行为
  for (const status of [401, 403]) {
    const r = precheckVerdict({ status, daily: null })
    assert.equal(r.stop, true)
    assert.equal(r.ok, false)
    assert.match(r.reason, /令牌不可用/)
  }

  // 活动关闭：停手且不算成功
  const off = precheckVerdict({ status: 200, daily: { enabled: false } })
  assert.equal(off.stop, true)
  assert.equal(off.ok, false)

  // 今日已领：停手但 ok:true（0.4.5 的预检短路行为不变）
  const done = precheckVerdict({ status: 200, daily: { enabled: true, status: "claimed" } })
  assert.equal(done.stop, true)
  assert.equal(done.ok, true)
  assert.equal(done.claim.claimed, true)

  // 可领取：放行（才允许起浏览器）
  const go = precheckVerdict({ status: 200, daily: { enabled: true, status: "claimable" } })
  assert.equal(go.stop, false)
})

test("AR16-2 claimVerdict：业务码 number/string 双形态都要判对", async () => {
  const { claimVerdict } = await import(url("scripts/claim-captcha.mjs"))

  // 数字形态（2026-12-11 实测 prepare code=0、claim code=1000201 都是 number）
  assert.deepEqual(claimVerdict(200, { code: 0, biz_code: "OK" }), { claimed: false, ok: true, captchaAccepted: true })
  assert.deepEqual(claimVerdict(409, { code: 1000204, biz_code: "POINTS_DAILY_CLAIM_ALREADY_CLAIMED" }), { claimed: true, ok: true, captchaAccepted: true })
  assert.deepEqual(claimVerdict(400, { code: 1000201, biz_code: "POINTS_DAILY_CLAIM_CAPTCHA_INVALID" }), { claimed: false, ok: false, captchaAccepted: false })

  // 字符串形态（厂商其他端点混用字符串码，index 的 ENVELOPE_SUCCESS_CODES 同源问题）：
  // 旧代码 === 严格比较会把 "1000204" 当失败、把 "0" 当未成功
  assert.deepEqual(claimVerdict(200, { code: "0" }), { claimed: false, ok: true, captchaAccepted: true })
  assert.deepEqual(claimVerdict(409, { code: "1000204" }), { claimed: true, ok: true, captchaAccepted: true })
  assert.deepEqual(claimVerdict(400, { code: "1000201" }), { claimed: false, ok: false, captchaAccepted: false })

  // 空体（502/网关黑洞）：不知道就是不知道，captchaAccepted 必须是 null
  assert.deepEqual(claimVerdict(502, null), { claimed: false, ok: false, captchaAccepted: null })
})

test("AR16-3 Cdp.send：响应到达即清定时器，超时路径不留残骸", async (t) => {
  const { Cdp } = await import(url("scripts/claim-captcha.mjs"))
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const sent = []
  const c = new Cdp({ send: (s) => sent.push(JSON.parse(s)), close() {} })

  // 正常结算：定时器必须被清掉（旧实现每次 send 留一个 30s 活定时器）
  const p1 = c.send("Page.enable")
  assert.equal(c.timers.size, 1)
  assert.equal(c.waiters.size, 1)
  c._settle({ id: sent[0].id, result: { ok: 1 } })
  assert.deepEqual(await p1, { ok: 1 })
  assert.equal(c.timers.size, 0, "结算后定时器必须清零")
  assert.equal(c.waiters.size, 0)
  // 时间推进 30s：不许有任何迟到的 rejection/副作用
  t.mock.timers.tick(30_000)

  // 超时路径：reject 且两张表都清空
  const p2 = c.send("Runtime.evaluate")
  const id2 = sent[1].id
  const rej = assert.rejects(p2, /Runtime\.evaluate 超时/)
  t.mock.timers.tick(30_000)
  await rej
  assert.equal(c.timers.size, 0)
  assert.equal(c.waiters.size, 0)
  // 迟到的响应不许再结算（waiters 已空）
  c._settle({ id: id2, result: { late: true } })

  // 错误响应：reject 且清定时器
  const p3 = c.send("Page.navigate")
  const rej3 = assert.rejects(p3, /boom/)
  c._settle({ id: sent[2].id, error: { message: "boom" } })
  await rej3
  assert.equal(c.timers.size, 0)
  assert.equal(c.waiters.size, 0)
})

test("AR16-4 autoClaimNote：字符串码 \"0\" 也是真领取，不许降级成「完成」", async () => {
  const { _internal } = await import(url("index.mjs"))
  const note = (code) => _internal.autoClaimNote({ ok: true, detail: { claim: { claim: { code } } } }, "claimable")
  assert.equal(note(0), "自动领取成功")
  assert.equal(note("0"), "自动领取成功")
  // 已领取短路文案不受影响
  assert.equal(
    _internal.autoClaimNote({ ok: true, detail: { claim: { claimed: true } } }, "claimable"),
    "预检确认今日已领取（未重复提交）",
  )
})
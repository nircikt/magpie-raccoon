// tests/audit-round28.test.mjs —— 2026-12-11 第二十八轮全面自检发现的缺陷回归。
// AR28-1 纯函数离线；AR28-2 用 mock fetch 做行为级对照（不打真网、不碰真凭据）。
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

test("AR28-1 isoDateOrNull：非法/空/越界日期一律 null，合法 ms/ISO/数字串正确", async () => {
  const { _internal } = await import(url("index.mjs"))
  const f = _internal.isoDateOrNull
  assert.equal(f("not-a-date"), null) // 旧 until 裸 new Date(...).toISOString() 在此抛 → 红
  assert.equal(f(null), null)
  assert.equal(f(undefined), null)
  assert.equal(f(""), null)
  assert.equal(f("   "), null)
  assert.equal(f(NaN), null)
  assert.equal(f({}), null)
  assert.equal(f(8.64e15 + 1), null) // 越界 → toISOString 抛 → null
  assert.equal(f(0), "1970-01-01T00:00:00.000Z")
  assert.equal(f(1790000000000), new Date(1790000000000).toISOString())
  assert.equal(f("1790000000000"), new Date(1790000000000).toISOString())
  assert.equal(f("2026-12-11T00:00:00+08:00"), "2026-12-10T16:00:00.000Z")
})

test("AR28-2 queryUsage：Pro 账号 pro_expired_time 非法不再崩用量卡（行为级）", async () => {
  const { _internal } = await import(url("index.mjs"))
  const origFetch = globalThis.fetch
  const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } })
  globalThis.fetch = async (u) => {
    const s = String(u)
    if (s.includes("/points/v1/balance")) return json({ available_points: 100, daily_points: 0 })
    if (s.includes("/entitlement_info")) return json({ office: { pro_enable: true, pro_expired_time: "not-a-date", active_plan: { type: "pro" } } })
    if (s.includes("/points/v2/bills")) return json({ items: [], next_cursor: null })
    if (s.includes("/setting_info")) return json({ available_points: 100 })
    return json({ items: [] })
  }
  try {
    const acct = "ar28-" + Date.now() + "-" + Math.floor(Math.random() * 1e6)
    // 旧代码：new Date("not-a-date").toISOString() 抛 Invalid time value → 整个 usage 拒绝 → 红
    const r = await _internal.cachedQueryUsage("tok", acct)
    assert.equal(r.balance, "100 credits")
    assert.deepEqual(r.windows, [])
    assert.ok(!("until" in r), "非法日期应省略 until 字段，而不是崩或写 Invalid Date")
  } finally {
    globalThis.fetch = origFetch
  }
})
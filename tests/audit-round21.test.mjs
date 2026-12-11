// tests/audit-round21.test.mjs —— 2026-12-11 第二十一轮全面自检发现的缺陷回归。
// 全部离线：不打真网、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

test("AR21-1 settleNewGrants：onboarding 双计守卫看今日全部 reward 账单，不只看新增", async () => {
  const { _internal } = await import(url("index.mjs"))
  const settle = _internal.settleNewGrants
  const reward = { bill_id: "r1", biz_type: "reward_grant", points: 500, event_name: "桌面端首次登录奖励" }

  // A：奖励账单早在 beforeKeys（今日已结算），onboarding 又跑了一遍 → 不再加 500
  const beforeA = new Set(["r1"])
  assert.equal(settle(beforeA, [reward], 500).newlyGranted, 0)

  // B：前快照失败 beforeKeys=null，after 里有 reward 账单 → 守卫仍生效，不加 500
  assert.equal(settle(null, [reward], 500).newlyGranted, 0)

  // C：今日没有任何 reward 账单，onboarding 500 → 计入，名字带上
  const c = settle(new Set(), [], 500)
  assert.equal(c.newlyGranted, 500)
  assert.ok(c.names.includes("桌面端首次登录奖励"))

  // D：新增 daily_grant 300（不在 before）→ 计 300，event_name 入名
  const daily = { bill_id: "d1", biz_type: "daily_grant", points: 300, event_name: "每日积分" }
  const d = settle(new Set(), [daily], 0)
  assert.equal(d.newlyGranted, 300)
  assert.ok(d.names.includes("每日积分"))

  // E：新增 reward 账单（不在 before）+ onboarding 同额 → 只计账单那份，不双计
  const e = settle(new Set(), [reward], 500)
  assert.equal(e.newlyGranted, 500)
})

test("AR21-2 autoClaimNote：成功码对齐信封成功集（0/\"0\"/200/\"200\"）", async () => {
  const { _internal } = await import(url("index.mjs"))
  const note = _internal.autoClaimNote
  const ok = (code) => note({ ok: true, detail: { claim: { claim: { code } } } }, "claimed")

  assert.equal(ok(0), "自动领取成功")
  assert.equal(ok("0"), "自动领取成功")
  assert.equal(ok(200), "自动领取成功") // 旧判据 Number(200)===0 漏掉 → 红
  assert.equal(ok("200"), "自动领取成功")

  // biz OK 也算成功
  assert.equal(note({ ok: true, detail: { claim: { claim: { biz: "OK" } } } }, "claimed"), "自动领取成功")

  // 非成功码：不说「成功」
  const bad = note({ ok: true, detail: { claim: { claim: { code: 1000201 } } } }, "claimed")
  assert.notEqual(bad, "自动领取成功")
})
// tests/audit-round17.test.mjs —— 2026-12-11 第十七轮全面自检发现的缺陷回归。
// 全部离线：不打真网、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

const sys = { role: "system", content: "S" }
const u = { role: "user", content: "X" }

test("AR17-1 dedupeMessages：重复 system 被跳过不许把隔开的两条 user 误判成相邻重复", async () => {
  const { dedupeMessages } = await import(url("src/body-slim.mjs"))

  // [sys,user,sys,user] 是合法两轮：第二个 user 轮必须保留
  // （旧实现 prevKey 不随被跳过的 system 前进 → 砍成 [sys,user]）
  const twoTurns = dedupeMessages([{ ...sys }, { ...u }, { ...sys }, { ...u }])
  assert.equal(twoTurns.length, 3)
  assert.deepEqual(twoTurns.map((m) => m.role), ["system", "user", "user"])

  // [user,sys,sys,user]：中间相邻重复 system 折叠，两轮 user 都在
  const mid = dedupeMessages([{ ...u }, { ...sys }, { ...sys }, { ...u }])
  assert.deepEqual(mid.map((m) => m.role), ["user", "system", "user"])

  // 真相邻重复仍然折叠（既有行为不回退）
  assert.equal(dedupeMessages([{ ...sys }, { ...u }, { ...u }]).length, 2)
  assert.equal(dedupeMessages([{ ...u }, { ...u }]).length, 1)

  // 无重复：原引用返回
  const clean = [{ ...sys }, { ...u }]
  assert.equal(dedupeMessages(clean), clean)
})

test("AR17-2 slimChatBody：>1KB 的 [sys,user,sys,user] 请求体瘦身后两轮都在", async () => {
  const { slimChatBody } = await import(url("src/body-slim.mjs"))
  const bigSys = { role: "system", content: "长".repeat(400) } // 1200 字节，越过 minBytes
  const body = JSON.stringify({
    model: "m",
    messages: [bigSys, { role: "user", content: "第一问" }, bigSys, { role: "user", content: "第一问" }],
  })
  const out = slimChatBody(body)
  assert.notEqual(out, null, "重复 system 应被折叠")
  const parsed = JSON.parse(out)
  assert.equal(parsed.messages.length, 3)
  assert.deepEqual(parsed.messages.map((m) => m.role), ["system", "user", "user"])
})

test("AR17-3 billsReadFailedOutcome：账单读不到时不许只凭 setting 断言「已领取」", async () => {
  const { _internal } = await import(url("index.mjs"))
  const f = _internal.billsReadFailedOutcome

  // claimed 但账单读不到：无入账证据 → inactive + 重查时间，不是 done
  const r = f("claimed", 0, "", "HTTP 502")
  assert.equal(r.outcome, "inactive")
  assert.match(r.message, /账单暂时读不到/)
  assert.ok(!/已领取」?$/.test(r.message))
  assert.ok(Date.parse(r.until) > Date.now())

  // claimable：仍给人工领取提示
  assert.deepEqual(f("claimable", 0, "去网页领", "x"), { outcome: "captcha", message: "去网页领" })

  // 桌面首登奖励已确认发放：照报 claimed + 分数
  const ob = f("claimable", 3000, "去网页领", "x")
  assert.equal(ob.outcome, "claimed")
  assert.equal(ob.credit, 3000)
  assert.match(ob.message, /桌面端首次登录奖励 \+3000/)

  // 其他：failed 带原因
  const fail = f("", 0, "", "HTTP 502")
  assert.equal(fail.outcome, "failed")
  assert.match(fail.message, /HTTP 502/)
})
// tests/audit-round19.test.mjs —— 2026-12-11 第十九轮全面自检发现的缺陷回归。
// 全部离线：不打真网、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

test("AR19-1 parseCallbackInput：expectedState 存在时缺 state 也要拒（绑定本次登录）", async () => {
  const { _internal } = await import(url("index.mjs"))
  const parse = _internal.parseCallbackInput
  const S = "state-abc-123"

  // 缺 state 的 foreign/陈旧回调：旧判据短路放行，现在必须拒
  assert.throws(() => parse("office-raccoon://auth/callback?code=ATTACKER", S), /缺少 state/)
  assert.throws(() => parse("https://x.com/auth/callback?code=abc", S), /缺少 state/)

  // state 不匹配：仍拒
  assert.throws(() => parse(`office-raccoon://auth/callback?code=abc&state=OTHER`, S), /state 不匹配/)

  // state 精确匹配：放行
  assert.deepEqual(parse(`office-raccoon://auth/callback?code=abc&state=${S}`, S), { code: "abc" })

  // 无 expectedState（不校验 state 的调用方）：缺 state 仍放行，行为不回退
  assert.deepEqual(parse("office-raccoon://auth/callback?code=abc", ""), { code: "abc" })

  // 直粘 JWT / JSON 不受 state 校验影响（第二十五轮起直接令牌须是真 JWT，
  // 故夹具用可解码的 JWT；垃圾串被拒由 AR25-2 覆盖）
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
  const JWT = `${b64({ alg: "HS256" })}.${b64({ sub: "u1", exp: 9999999999 })}.sig`
  assert.deepEqual(parse(JWT, S), { direct: { access: JWT, refresh: "" } })
  assert.deepEqual(parse(`{"access_token":"${JWT}","refresh_token":"r"}`, S), { direct: { access: JWT, refresh: "r" } })
})

test("AR19-2 maskPhone：恰好 11 位才 mask，12+ 位畸形串不当号码", async () => {
  const { _internal } = await import(url("index.mjs"))
  const mask = _internal.maskPhone
  // 拼接构造，避免源码里出现字面 11 位号码串（合成数据，非真实凭据）
  const valid = "138" + "1234" + "5678" // 11 位
  const want = "138****5678"

  // 合法 11 位 / 带 86、0086 前缀：照常 mask
  assert.equal(mask(valid), want)
  assert.equal(mask("86" + valid), want)
  assert.equal(mask("0086" + valid), want)
  assert.equal(mask("+86 " + "138" + " " + "1234" + " " + "5678"), want)

  // 12+ 位畸形串：旧判据 `< 11` 放行并 mask，现在返回 ""
  assert.equal(mask("138" + "1234" + "56789"), "") // 12 位
  assert.equal(mask("138" + "12345" + "67890"), "") // 13 位

  // 短串 / 空 / 非号码：仍 ""
  assert.equal(mask("12345"), "")
  assert.equal(mask(""), "")
  assert.equal(mask(null), "")
})
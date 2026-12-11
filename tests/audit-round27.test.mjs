// tests/audit-round27.test.mjs —— 2026-12-11 第二十七轮全面自检发现的缺陷回归。
// 全部离线：纯函数，不打真网、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

test("AR27-1 lastJsonObject：串值含转义引号不再丢结果（奇数个 \\\" 旧代码返回 null）", async () => {
  const { _internal } = await import(url("index.mjs"))
  const f = _internal.lastJsonObject
  // 核心 bug：单个（奇数个）转义引号，旧反向扫描 inStr 错位 → null → 领取成功被当失败
  assert.deepEqual(f('{"a":"x\\"y"}'), { a: 'x"y' })
  assert.deepEqual(f('{"reason":"one \\" quote"}'), { reason: 'one " quote' })
  assert.deepEqual(f('{"claim":{"biz":"OK","details":"code \\"0\\" ok"}}'), {
    claim: { biz: "OK", details: 'code "0" ok' },
  })
  // 偶数个转义引号旧代码碰巧能过，新代码同样过
  assert.deepEqual(f('log\n{"ok":true,"reason":"said \\"hi\\""}\ndone'), { ok: true, reason: 'said "hi"' })
})

test("AR27-2 lastJsonObject：多对象取最后/嵌套/反斜杠/日志 stray 引号 robust", async () => {
  const { _internal } = await import(url("index.mjs"))
  const f = _internal.lastJsonObject
  assert.deepEqual(f('{"ok":true}'), { ok: true })
  assert.deepEqual(f('prefix {"a":1} middle {"b":2} suffix'), { b: 2 })
  assert.deepEqual(f('{"nested":{"x":1}}'), { nested: { x: 1 } })
  assert.deepEqual(f('{"a":"back\\\\slash"}'), { a: "back\\slash" })
  assert.equal(f("no json here"), null)
  assert.equal(f(""), null)
  // 日志行里的 stray 引号不吞掉后面的 JSON（裸换行重置串状态）
  assert.deepEqual(f('stray " log\n{"ok":true}'), { ok: true })
  // 最后一个对象畸形时回退到前一个能解析的
  assert.deepEqual(f('{"a":1} {bad}'), { a: 1 })
})
// tests/audit-round26.test.mjs —— 2026-12-11 第二十六轮全面自检发现的缺陷回归。
// 全部离线：纯函数，不打真网、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

test("AR26-1 isExpiredError：signIn 或 401 都认，包装后丢 status 的过期不漏", async () => {
  const { _internal } = await import(url("index.mjs"))
  const f = _internal.isExpiredError
  assert.equal(f({ signIn: "expired" }), true) // 旧三处只认 status===401 → 漏 → 红
  assert.equal(f({ signIn: "expired", status: 403 }), true)
  assert.equal(f({ status: 401 }), true)
  assert.equal(f({ status: 500 }), false)
  assert.equal(f({ message: "网络错误" }), false)
  assert.equal(f(null), false)
  assert.equal(f(undefined), false)
})

test("AR26-2 checkinFailure：与 usage 同口径回传 signIn，过期不被吞", async () => {
  const { _internal } = await import(url("index.mjs"))
  const f = _internal.checkinFailure
  assert.deepEqual(f({ signIn: "expired", message: "登录态已过期" }), {
    outcome: "failed", message: "登录态已过期", signIn: "expired", // 旧代码无 signIn 字段 → 红
  })
  assert.equal(f({ status: 401, message: "x" }).signIn, "expired")
  assert.equal(f({ message: "网络错误" }).signIn, "kept")
  assert.deepEqual(f(new Error("boom")), { outcome: "failed", message: "boom", signIn: "kept" })
})
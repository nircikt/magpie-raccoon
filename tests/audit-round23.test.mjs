// tests/audit-round23.test.mjs —— 2026-12-11 第二十三轮全面自检发现的缺陷回归。
// 全部离线：不打真网、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

test("AR23-1 clarifyError：body 读取失败不再返回已损坏的 res", async () => {
  const { clarifyError } = await import(url("resilience.mjs"))
  // 一个读取即报错的 body 流（模拟网络中断 / 已 disturbed）
  const broken = new Response(
    new ReadableStream({ start(c) { c.error(new Error("boom")) } }),
    { status: 502, headers: { "content-type": "application/json" } },
  )
  const out = await clarifyError(broken, 1)
  assert.equal(out.status, 502)
  // 旧代码返回原 res（body 已锁死）→ out.text() 抛错；新代码合成可读文案
  const txt = await out.text()
  const obj = JSON.parse(txt)
  assert.match(obj.error.message, /HTTP 502/)
  assert.match(obj.error.message, /已重试 1 次/)
})

test("AR23-2 clarifyError：JSON 数组/原始值错误体保留原文，不替换成通用文案", async () => {
  const { clarifyError } = await import(url("resilience.mjs"))
  const mk = (body) => new Response(body, { status: 500, headers: { "content-type": "application/json" } })
  for (const raw of ["5", '"raw"', "[1,2]", "true"]) {
    const out = await clarifyError(mk(raw), 0)
    assert.equal(await out.text(), raw) // 旧代码判空 → 替换成「上游错误 HTTP 500」→ 红
  }
  // 对象有错误文案：保留；空对象：仍合成
  const withMsg = await clarifyError(mk('{"error":{"message":"x"}}'), 0)
  assert.equal(await withMsg.text(), '{"error":{"message":"x"}}')
  const emptyObj = await clarifyError(mk("{}"), 0)
  assert.match(JSON.parse(await emptyObj.text()).error.message, /HTTP 500/)
})
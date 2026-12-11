// tests/audit-round20.test.mjs —— 2026-12-11 第二十轮全面自检发现的缺陷回归。
// 全部离线：不打真网、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

test("AR20-1 sseFrameAlive：空 data 帧 / [DONE] / 注释行不算「上游还在干活」", async () => {
  const { _internal } = await import(url("index.mjs"))
  const alive = _internal.sseFrameAlive

  // 真实负载帧：续期
  assert.equal(alive('data: {"choices":[{"delta":{"content":"x"}}]}'), true)
  assert.equal(alive("data: hello"), true)

  // 空 data 帧 / [DONE] / keepalive 注释 / 空行：不续期
  assert.equal(alive("data:"), false)
  assert.equal(alive("data:   "), false)
  assert.equal(alive("data: [DONE]"), false)
  assert.equal(alive(": keepalive"), false)
  assert.equal(alive(""), false)
  assert.equal(alive("event: ping"), false)
})

test("AR20-2 rewriteSseModel：上游 abrupt close 的末帧补 \\n\\n，不被客户端丢掉", async () => {
  const prevIdle = process.env.RACCOON_STREAM_IDLE_MS
  const prevTotal = process.env.RACCOON_STREAM_TOTAL_MS
  process.env.RACCOON_STREAM_IDLE_MS = "0"
  process.env.RACCOON_STREAM_TOTAL_MS = "0"
  try {
    const { _internal } = await import(url("index.mjs"))
    // 单帧、无结尾换行（模拟上游突然关流）
    const frame = 'data: {"model":"vendor-id","choices":[{"delta":{"content":"hi"}}]}'
    const body = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(frame))
        c.close()
      },
    })
    const res = new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
    const out = _internal.rewriteSseModel(res, "raccoon/x", "kept", false)
    const text = await out.text()
    assert.ok(text.endsWith("\n\n"), `末帧必须以空行终止，实际结尾 ${JSON.stringify(text.slice(-6))}`)
    assert.match(text, /"model":"raccoon\/x"/)
    assert.match(text, /"content":"hi"/)
  } finally {
    if (prevIdle === undefined) delete process.env.RACCOON_STREAM_IDLE_MS
    else process.env.RACCOON_STREAM_IDLE_MS = prevIdle
    if (prevTotal === undefined) delete process.env.RACCOON_STREAM_TOTAL_MS
    else process.env.RACCOON_STREAM_TOTAL_MS = prevTotal
  }
})
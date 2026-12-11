// tests/audit-round24.test.mjs —— 2026-12-11 第二十四轮全面自检发现的缺陷回归。
// 全部离线：不打真网、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

const firstFrame = (sse) => {
  const f = sse.split("\n\n").find((x) => x.startsWith("data: ") && !x.includes("[DONE]"))
  return JSON.parse(f.slice(6))
}

test("AR24-1 JSON→SSE 折叠：message 转 delta，流式客户端读得到内容", async () => {
  const { _internal } = await import(url("index.mjs"))
  const completion = {
    id: "x", object: "chat.completion", model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
  }
  const res = new Response(JSON.stringify(completion), { status: 200, headers: { "content-type": "application/json" } })
  const out = await _internal.rewriteSseModel(res, "raccoon/m", "kept", true)
  const sse = await out.text()
  const obj = firstFrame(sse)
  assert.equal(obj.model, "raccoon/m")
  assert.equal(obj.object, "chat.completion.chunk")
  assert.equal(obj.choices[0].delta.content, "hi") // 旧代码只有 message、delta 缺失 → 红
  assert.equal(obj.choices[0].finish_reason, "stop")
  assert.ok(sse.includes("data: [DONE]"))
})

test("AR24-2 JSON→SSE 折叠：多行纯文本逐行拆 data:，不破坏 SSE 分帧", async () => {
  const { _internal } = await import(url("index.mjs"))
  const res = new Response("a\nb", { status: 200, headers: { "content-type": "application/json" } })
  const out = await _internal.rewriteSseModel(res, "raccoon/m", "kept", true)
  const sse = await out.text()
  // 旧代码 `data: a\nb\n\n`：b 行无 data: 前缀被客户端丢弃 → 红
  assert.ok(sse.includes("data: a\ndata: b\n\n"))
  assert.ok(!/^b$/m.test(sse))
})
// tests/audit-round15.test.mjs —— 2026-12-11 第十五轮全面自检发现的缺陷回归。
// 全部离线：不打真网、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

test("AR15-1 wrapFetch：base 只在路径边界上替换，同前缀主机/相邻路径段不许被改写", async () => {
  const { wrapFetch } = await import(url("opencode2.mjs"))
  const seen = []
  const send = async (u) => {
    seen.push(u)
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } })
  }
  const wrapped = wrapFetch(send, "https://api.x.com/v1", async () => ({ baseURL: "https://real.example.com/api", key: "K" }))

  // 字符串前缀但不同主机：必须原样发出
  await wrapped("https://api.x.com.evil.com/v1/chat")
  assert.equal(seen.at(-1), "https://api.x.com.evil.com/v1/chat")

  // 同主机相邻路径段（/v10 不是 /v1 的子路径）：旧实现 startsWith 会误改写
  await wrapped("https://api.x.com/v10/chat")
  assert.equal(seen.at(-1), "https://api.x.com/v10/chat")

  // 真正的子路径才替换
  await wrapped("https://api.x.com/v1/chat")
  assert.equal(seen.at(-1), "https://real.example.com/api/chat")

  // 完全相等也替换
  await wrapped("https://api.x.com/v1")
  assert.equal(seen.at(-1), "https://real.example.com/api")

  // 带 query 的 base 也算边界
  await wrapped("https://api.x.com/v1?x=1")
  assert.equal(seen.at(-1), "https://real.example.com/api?x=1")
})

test("AR15-2 wrapFetch：Request 带来的二进制 body 逐字节透传（原来 req.text() 会毁掉它）", async () => {
  const { wrapFetch } = await import(url("opencode2.mjs"))
  const bytes = new Uint8Array([0x00, 0xff, 0xfe, 0x80, 0x7f, 0x0a, 0x0d])
  let got = null
  const send = async (_u, init) => {
    got = new Uint8Array(await new Response(init.body).arrayBuffer())
    return new Response("{}", { status: 200 })
  }
  const wrapped = wrapFetch(send, "", async () => ({ key: "K", headers: {} }))
  const req = new Request("https://api.x.com/v1/upload", { method: "POST", body: bytes })
  await wrapped(req)

  assert.equal(got.length, bytes.length)
  assert.deepEqual([...got], [...bytes])
})

test("AR15-3 wrapFetch：占位符只在被替换时改头，未登录时删掉该头", async () => {
  const { wrapFetch } = await import(url("opencode2.mjs"))
  const seen = []
  const send = async (_u, init) => {
    seen.push(new Headers(init.headers))
    return new Response("{}", { status: 200 })
  }
  const withKey = wrapFetch(send, "", async () => ({ key: "SECRET", headers: { "X-Extra": "1" } }))
  await withKey("https://api.x.com/v1/x", { headers: { Authorization: "Bearer opencode2-v1-key" } })
  assert.equal(seen.at(-1).get("authorization"), "Bearer SECRET")
  assert.equal(seen.at(-1).get("x-extra"), "1")

  const noKey = wrapFetch(send, "", async () => ({ key: undefined, headers: {} }))
  await noKey("https://api.x.com/v1/x", { headers: { Authorization: "Bearer opencode2-v1-key" } })
  assert.equal(seen.at(-1).get("authorization"), null)
})

test("AR15-4 classifyTransient：529（Cloudflare origin overloaded）算瞬态，524 永远不算", async () => {
  const { classifyTransient } = await import(url("resilience.mjs"))
  assert.equal(classifyTransient(529).transient, true)
  assert.equal(classifyTransient(529).reason, "upstream_busy")
  assert.equal(classifyTransient(503).transient, true)
  assert.equal(classifyTransient(524).transient, false)
  assert.equal(classifyTransient(400).transient, false)
})

test("AR15-5 slimChatBody：minBytes 按 UTF-8 字节算，中文请求不再被快路径挡住", async () => {
  const { slimChatBody } = await import(url("src/body-slim.mjs"))
  const sys = "你是助手。".repeat(40) // 5 字 × 40 = 200 字 = 600 字节
  const body = JSON.stringify({
    model: "x",
    messages: [
      { role: "system", content: sys },
      { role: "user", content: "你好" },
      { role: "system", content: sys },
    ],
  })
  const bytes = Buffer.byteLength(body, "utf8")
  const chars = body.length
  assert.ok(bytes > 1024, `夹具要过 1024 字节（实际 ${bytes}）`)

  // 阈值落在「字符数 < 阈值 ≤ 字节数」的区间：按字符判断会跳过，按字节判断才瘦身
  const between = chars + 1
  assert.ok(bytes >= between && chars < between, `夹具要能区分：chars=${chars} bytes=${bytes}`)

  const slimmed = slimChatBody(body, { minBytes: between })
  assert.ok(slimmed, "按字节判断时应当解析并折叠掉重复的 system")
  const parsed = JSON.parse(slimmed)
  assert.equal(parsed.messages.length, 2)

  // 真的小请求仍然走快路径
  assert.equal(slimChatBody(JSON.stringify({ messages: [{ role: "user", content: "hi" }] }), { minBytes: between }), null)
})

test("AR15-6 dropUsageCache：刚领到积分后额度缓存必须失效（否则 60s 内显示旧额度）", async () => {
  const { _internal } = await import(url("index.mjs"))
  const cache = _internal.usageCache
  cache.clear()
  const a = { accountId: "acct-1", access: "tok-abcdefghijklmnopqrstuvwx" }
  const fresh = { at: Date.now(), ok: true, result: { points: 100 } }
  cache.set("acct-1", fresh)
  cache.set("tok:" + a.access.slice(-24), fresh)
  cache.set("other", fresh)

  _internal.dropUsageCache(a)
  assert.equal(cache.has("acct-1"), false)
  assert.equal(cache.has("tok:" + a.access.slice(-24)), false)
  assert.equal(cache.has("other"), true, "别的账号的缓存不许被牵连")
  cache.clear()
})

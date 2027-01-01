// tests/audit-round2.test.mjs —— 2026-12-10 第二轮全面自检发现的 5 个缺陷回归。
// 全部离线：只 stub 全局 fetch，不打真网、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

const CATALOG = { data: { categories: [{ models: [{ name: "sn-x", display_name: "sn-x", tags: [] }] }] } }

function cleanEnv(extra = {}) {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  process.env.RACCOON_RETRY_BASE_MS = "10"
  process.env.RACCOON_RETRY_CAP_MS = "20"
  process.env.RACCOON_RISK_THRESHOLD = "5"
  Object.assign(process.env, extra)
}

async function loaderOf(chat, uid = "u") {
  const { RaccoonAuthPlugin } = await import(url("index.mjs"))
  const client = { auth: { set: async () => {} } }
  const plugin = await RaccoonAuthPlugin({ client, magpie: { cardActions: true, option: () => "" } })
  const auth = { type: "oauth", access: "fake.jwt.token", refresh: "", expires: Date.now() + 3600_000, uid, accountId: "acct-" + uid }
  const opts = await plugin.auth.loader(async () => auth)
  const real = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input, init) => {
    const u = String(typeof input === "string" ? input : input?.url ?? input)
    if (u.includes("/model_catalog")) {
      return new Response(JSON.stringify(CATALOG), { status: 200, headers: { "Content-Type": "application/json" } })
    }
    calls.push({ url: u, headers: new Headers(init?.headers), body: init?.body })
    return chat(calls.length, init)
  }
  return { plugin, send: opts.fetch, calls, restore: () => (globalThis.fetch = real) }
}

function chatReq(stream, model = "sn-x") {
  return new Request("https://xiaohuanxiong.com/api/web/llm/v2/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model, stream: !!stream, messages: [{ role: "user", content: "hi" }] }),
    headers: { "Content-Type": "application/json" },
  })
}

async function send(h, req) {
  return h.send(req, { body: await req.clone().text() })
}

test("I：刷新端点 429/400/5xx 不再把账号标成登录过期（原 4xx 全标 expired）", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  const real = globalThis.fetch
  const cases = [
    [429, undefined],
    [400, undefined],
    [408, undefined],
    [500, undefined],
    [401, "expired"],
    [403, "expired"],
  ]
  try {
    for (const [status, want] of cases) {
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ code: status, message: "x" }), {
          status,
          headers: { "Content-Type": "application/json" },
        })
      let seen
      try {
        await _internal.renewToken({ refresh: `rt-${status}-${Math.random()}`, access: "old", expires: Date.now() - 1000 })
        seen = "no-throw"
      } catch (e) {
        seen = { signIn: e.signIn, status: e.status }
      }
      assert.equal(seen.signIn, want, `HTTP ${status} 的 signIn 应为 ${want}，实际 ${JSON.stringify(seen)}`)
      if (status !== 401 && status !== 403) assert.equal(seen.status, status, `HTTP ${status} 应把状态码带上`)
    }
  } finally {
    globalThis.fetch = real
  }
})

test("J：clarifyError 重建 body 后删掉 content-encoding（原留着 gzip 发明文）", async () => {
  const { clarifyError } = await import(url("resilience.mjs"))
  for (const status of [429, 502, 503]) {
    const res = new Response("", {
      status,
      headers: { "content-type": "application/json", "content-encoding": "gzip", "retry-after": "7" },
    })
    const fixed = await clarifyError(res, 0)
    assert.equal(fixed.headers.get("content-encoding"), null, `HTTP ${status} 的 content-encoding 必须删掉`)
    assert.equal(fixed.headers.get("content-length"), null, `HTTP ${status} 的 content-length 必须删掉`)
    assert.equal(fixed.headers.get("retry-after"), "7", `HTTP ${status} 的 Retry-After 必须保留`)
    const body = await fixed.text()
    assert.match(body, new RegExp(`HTTP ${status}`), "空 body 要补上可读文案")
  }
})

test("K：rewriteSseModel 的 JSON 分支即使没有 model 字段也删 content-encoding", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  const res = new Response(JSON.stringify({ code: 100004, message: "param model unsupport" }), {
    status: 200,
    headers: { "content-type": "application/json", "content-encoding": "gzip" },
  })
  const out = await _internal.rewriteSseModel(res, "raccoon/sn-glm-5-3", "kept")
  assert.equal(out.headers.get("content-encoding"), null, "重建过 body 就不能再声明压缩")
  assert.match(await out.text(), /param model unsupport/)
})

test("L：stream:true 收到 200 + JSON 时折成单帧 SSE（原样回 JSON 会让 AI SDK 空回复）", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  const payload = { id: "chatcmpl-x", model: "upstream-internal", choices: [{ message: { content: "OK" } }] }
  const res = new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json", "content-encoding": "gzip" },
  })
  const out = await _internal.rewriteSseModel(res, "raccoon/sn-glm-5-3", "kept", true)
  assert.match(String(out.headers.get("content-type")), /text\/event-stream/, "流式请求必须回 SSE")
  assert.equal(out.headers.get("content-encoding"), null)
  const text = await out.text()
  assert.match(text, /^data: \{/, "必须是 data: 帧")
  assert.match(text, /"model":"raccoon\/sn-glm-5-3"/, "model 要被改写成下游请求的 id")
  assert.match(text, /data: \[DONE\]/, "必须以 [DONE] 收尾")
})

test("L2：非流式请求收到 JSON 时不折 SSE（回归保护）", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  const res = new Response(JSON.stringify({ id: "x", model: "up", choices: [] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
  const out = await _internal.rewriteSseModel(res, "raccoon/sn-glm-5-3", "kept", false)
  assert.match(String(out.headers.get("content-type")), /application\/json/)
  assert.equal(JSON.parse(await out.text()).model, "raccoon/sn-glm-5-3")
})

test("M：SSE 只发 keepalive 不续期看门狗，超时中断（原透传会永远挂住）", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  const enc = new TextEncoder()
  let pushed = 0
  const body = new ReadableStream({
    pull(c) {
      if (pushed === 0) {
        pushed++
        c.enqueue(enc.encode(": keepalive\n\n"))
        return
      }
      return new Promise(() => {}) // 之后永远不再发东西，也不 close
    },
  })
  const res = new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  const out = _internal.rewriteSseModel(res, "sn-x", "kept", true, 120)
  await assert.rejects(async () => {
    await out.text()
  }, /没有输出/)
})

test("M2：SSE 有 data: 帧时看门狗续期，不误杀活跃流", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  const enc = new TextEncoder()
  let n = 0
  const body = new ReadableStream({
    async pull(c) {
      if (n >= 4) {
        c.enqueue(enc.encode("data: [DONE]\n\n"))
        c.close()
        return
      }
      n++
      await new Promise((r) => setTimeout(r, 40))
      c.enqueue(enc.encode(`data: {"model":"up","choices":[{"delta":{"content":"${n}"}}]}\n\n`))
    },
  })
  const res = new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  const out = _internal.rewriteSseModel(res, "raccoon/sn-x", "kept", true, 200)
  const text = await out.text()
  assert.match(text, /data: \{"model":"raccoon\/sn-x"/, "model 被改写")
  assert.match(text, /data: \[DONE\]/, "完整收尾")
})

test("N：流式与非流式请求均带 Accept: application/json（MITM seq 310），流式响应由服务端决定", async () => {
  cleanEnv()
  const h = await loaderOf(
    async () => new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }),
    "u-n",
  )
  try {
    await send(h, chatReq(true))
    assert.equal(h.calls[0].headers.get("accept"), "application/json", "官方流式请求也不改 Accept")
    await send(h, chatReq(false))
    assert.equal(h.calls[1].headers.get("accept"), "application/json", "非流式保持 JSON")
  } finally {
    h.restore()
  }
})

test("O：入参 Request 的 body 已被读走时不抛异常（第三十轮 F7：明确 400，绝不发空 body 的 POST）", async () => {
  cleanEnv()
  const h = await loaderOf(
    async () => new Response(JSON.stringify({ id: "x", choices: [] }), { status: 200, headers: { "content-type": "application/json" } }),
    "u-o",
  )
  try {
    const req = chatReq(false)
    await req.text() // 消费掉 body
    const res = await h.send(req, {})
    // 0.4.22 起：旧行为「当没有 body 继续发」会让上游收到无 body 的 POST（静默丢请求体），
    // 现在明确返回 400 可读错误，且不出网。
    assert.equal(res.status, 400, "已消费的 Request body 不能静默发成空 body")
    const body = await res.json()
    assert.equal(body.error.code, "raccoon_request_body_unreadable")
  } finally {
    h.restore()
  }
})

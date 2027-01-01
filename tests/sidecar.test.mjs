// tests/sidecar.test.mjs —— Python sidecar 传输层离线契约回归（不打真网、不启动真 Python）。
import { test } from "node:test"
import assert from "node:assert/strict"
import { PassThrough } from "node:stream"
import { EventEmitter } from "node:events"
import { fileURLToPath } from "node:url"

const MOD = (p) => new URL(`../${p}`, import.meta.url).href
const S = await import(MOD("sidecar.mjs"))
const I = (await import(MOD("index.mjs")))._internal

// 用片段拼接避免 check.mjs 的真 JWT 字面量扫描自匹配
const FAKE_JWT = "eyJ" + "A".repeat(20) + "." + "B".repeat(20) + "." + "C".repeat(12)
const FAKE_COOKIE = "b".repeat(48)

function cleanEnv(extra = {}) {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  process.env.RACCOON_AUTO_CLAIM = "0"
  Object.assign(process.env, extra)
}

function makeFakeBridge(onRequest) {
  const children = []
  const requests = []
  const spawnImpl = (python, args, opts) => {
    const child = Object.assign(new EventEmitter(), {
      python,
      args,
      opts,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      killed: false,
      kill() {
        this.killed = true
        return true
      },
    })
    children.push(child)
    let buf = ""
    child.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8")
      let nl
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (!line) continue
        const req = JSON.parse(line)
        requests.push(req)
        const emit = (frame, target = child) => {
          if (!target.closed) target.stdout.write(JSON.stringify(frame) + "\n")
        }
        Promise.resolve(onRequest?.(req, emit, child)).catch((e) => emit({ id: req.id, type: "error", code: "internal", message: String(e) }))
      }
    })
    return child
  }
  return { spawnImpl, children, requests }
}

async function readAll(res) {
  const reader = res.body?.getReader?.()
  if (!reader) return { status: res.status, headers: res.headers, text: await res.text() }
  const dec = new TextDecoder()
  let text = ""
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    text += dec.decode(value, { stream: true })
  }
  text += dec.decode()
  return { status: res.status, headers: res.headers, text }
}

async function withDebug(fn) {
  const orig = console.error
  const lines = []
  console.error = (...args) => lines.push(args.join(" "))
  process.env.RACCOON_DEBUG = "1"
  try {
    return await fn(lines)
  } finally {
    console.error = orig
    delete process.env.RACCOON_DEBUG
  }
}

test("S1 NDJSON 协议：请求字段、UTF-8 管道、有序响应头与原始 SSE 块逐段透传", async () => {
  cleanEnv({ RACCOON_TRANSPORT: "python-sidecar" })
  S.resetSidecar()
  const fake = makeFakeBridge((req, emit) => {
    emit({ id: req.id, type: "headers", status: 200, headers: [["Content-Type", "text/event-stream"], ["Content-Encoding", "gzip"], ["Content-Length", "999"]] })
    emit({ id: req.id, type: "chunk", data: 'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n' })
    emit({ id: req.id, type: "chunk", data: "data: [DONE]\n\n" })
    emit({ id: req.id, type: "end" })
  })
  try {
    const headers = { Accept: "application/json", Authorization: "Bearer " + FAKE_JWT, "x-client-name": "@raccoon/office-desktop" }
    const body = { messages: [{ role: "user", content: "你好" }], model: "m1" }
    const res = await S.sidecarChat(
      { url: "https://example.invalid/chat/completions", method: "POST", headers, body, timeout_s: 1200.0 },
      { spawnImpl: fake.spawnImpl },
    )
    const out = await readAll(res)
    assert.equal(out.status, 200)
    assert.equal(out.text, 'data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n')
    assert.equal(out.headers.get("content-type"), "text/event-stream")
    assert.equal(out.headers.get("content-encoding"), null, "重建 body 必须删压缩头")
    assert.equal(out.headers.get("content-length"), null, "重建 body 必须删长度头")
    assert.equal(fake.requests.length, 1)
    assert.deepEqual(fake.requests[0].body, body)
    assert.equal(fake.requests[0].timeout_s, 1200.0)
    assert.equal(fake.requests[0].headers.Authorization, headers.Authorization)
    assert.equal(fake.children[0].opts.env.PYTHONUTF8, "1", "Y7 强制 UTF-8 管道")
    assert.equal(fake.children[0].opts.env.PYTHONIOENCODING, "utf-8")
  } finally {
    S.resetSidecar()
  }
})

test("S2 4xx/5xx：headers + http_error 事件还原真实状态码与厂商原始响应体", async () => {
  cleanEnv({ RACCOON_TRANSPORT: "python-sidecar" })
  S.resetSidecar()
  const payload = '{"code":200109,"message":"检测到异常调用"}'
  const fake = makeFakeBridge((req, emit) => {
    emit({ id: req.id, type: "headers", status: 429, headers: [["Content-Type", "application/json"], ["Retry-After", "10800"]] })
    emit({ id: req.id, type: "error", code: "http_error", message: payload })
  })
  try {
    const res = await S.sidecarChat(
      { url: "https://example.invalid/chat/completions", method: "POST", headers: {}, body: { model: "m1" } },
      { spawnImpl: fake.spawnImpl },
    )
    const out = await readAll(res)
    assert.equal(out.status, 429)
    assert.equal(out.text, payload)
    assert.equal(out.headers.get("retry-after"), "10800")
    assert.equal(fake.children[0].killed, false, "http_error 是正常业务响应，不杀常驻进程")
  } finally {
    S.resetSidecar()
  }
})

test("S3 串行队列：同一时刻只有一个在途请求，响应按 id 匹配不串包", async () => {
  cleanEnv({ RACCOON_TRANSPORT: "python-sidecar" })
  S.resetSidecar()
  let finishFirst
  const firstGate = new Promise((r) => { finishFirst = r })
  const fake = makeFakeBridge(async (req, emit) => {
    emit({ id: req.id, type: "headers", status: 200, headers: [["Content-Type", "text/plain"]] })
    if (req.body.tag === "A") await firstGate
    emit({ id: req.id, type: "chunk", data: req.body.tag })
    emit({ id: req.id, type: "end" })
  })
  try {
    const base = { url: "https://example.invalid/chat/completions", method: "POST", headers: {} }
    const pA = S.sidecarChat({ ...base, body: { tag: "A" } }, { spawnImpl: fake.spawnImpl })
    const pB = S.sidecarChat({ ...base, body: { tag: "B" } }, { spawnImpl: fake.spawnImpl })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(fake.requests.length, 1, "第二个请求必须等第一个完成才写 stdin")
    assert.equal(S.sidecarState().busy, true)
    finishFirst()
    const [a, b] = await Promise.all([pA, pB])
    assert.equal((await readAll(a)).text, "A")
    assert.equal((await readAll(b)).text, "B")
    assert.equal(fake.children.length, 1, "串行队列复用同一条常驻子进程")
    assert.equal(S.sidecarState().busy, false)
  } finally {
    S.resetSidecar()
  }
})

test("S4 崩溃重启：首块前进程退出 fail-closed 429；首块后缺 end 不按完整 200 收尾；下一请求自动重启", async () => {
  cleanEnv({ RACCOON_TRANSPORT: "python-sidecar" })
  S.resetSidecar()
  let n = 0
  const fake = makeFakeBridge((req, emit, child) => {
    n += 1
    if (n === 1) {
      child.stdout.end()
      child.emit("close", 1, null)
    } else if (n === 2) {
      emit({ id: req.id, type: "headers", status: 200, headers: [["Content-Type", "text/event-stream"]] })
      emit({ id: req.id, type: "chunk", data: "data: half\n\n" })
      child.stdout.end()
      child.emit("close", 1, null)
    } else {
      emit({ id: req.id, type: "headers", status: 200, headers: [["Content-Type", "text/plain"]] })
      emit({ id: req.id, type: "chunk", data: "recovered" })
      emit({ id: req.id, type: "end" })
    }
  })
  try {
    const base = { url: "https://example.invalid/chat/completions", method: "POST", headers: {}, body: {} }
    const r1 = await S.sidecarChat(base, { spawnImpl: fake.spawnImpl })
    assert.equal(r1.status, 429)
    assert.equal(r1.headers.get("x-magpie-rate-limit-local"), "sidecar-unavailable")
    assert.ok(Number(r1.headers.get("retry-after")) >= 1)

    const r2 = await S.sidecarChat(base, { spawnImpl: fake.spawnImpl })
    await assert.rejects(() => readAll(r2), /截断|terminated|aborted/i, "Y5：缺 end 标记绝不当完整 200")

    const r3 = await S.sidecarChat(base, { spawnImpl: fake.spawnImpl })
    assert.equal((await readAll(r3)).text, "recovered")
    assert.equal(fake.children.length, 3, "崩溃后下一个请求自动重启新子进程")
  } finally {
    S.resetSidecar()
  }
})

test("S5 fail-closed：Python 缺失 / 脚本缺失 / 启动异常均返 429 + Retry-After 且不降级 undici", async () => {
  cleanEnv({ RACCOON_TRANSPORT: "python-sidecar" })
  S.resetSidecar()
  const base = { url: "https://example.invalid/chat/completions", method: "POST", headers: {}, body: {} }
  await withDebug(async (lines) => {
    process.env.RACCOON_BRIDGE_SCRIPT = "__nonexistent_sidecar_bridge__.py"
    const r = await S.sidecarChat(base)
    assert.equal(r.status, 429)
    assert.equal(r.headers.get("x-magpie-rate-limit-local"), "sidecar-unavailable")
    assert.ok(Number(r.headers.get("retry-after")) >= 1)
    assert.ok(lines.some((l) => l.includes('"event":"sidecar_unavailable"') || l.includes('"event":"sidecar_fail_closed"')))
    delete process.env.RACCOON_BRIDGE_SCRIPT

    const spawnThrow = () => { throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }) }
    const r2 = await S.sidecarChat(base, { spawnImpl: spawnThrow })
    assert.equal(r2.status, 429)

    const fake = makeFakeBridge(() => {})
    const r3 = await S.sidecarChat(base, {
      spawnImpl: (...args) => {
        const child = fake.spawnImpl(...args)
        queueMicrotask(() => child.emit("error", Object.assign(new Error("ENOENT"), { code: "ENOENT" })))
        return child
      },
    })
    assert.equal(r3.status, 429)
  })
})

test("S6 stderr 脱敏：Authorization / JWT / Cookie / 混排长串一律 [redacted]", async () => {
  cleanEnv({ RACCOON_TRANSPORT: "python-sidecar" })
  S.resetSidecar()
  assert.equal(S.redactSensitive(`Authorization: Bearer ${FAKE_JWT}`).includes(FAKE_JWT), false)
  assert.equal(S.redactSensitive(`Cookie: mSessionId=${FAKE_COOKIE}; other=1`).includes(FAKE_COOKIE), false)
  assert.equal(S.redactSensitive(`note: x ${FAKE_JWT} end`).includes(FAKE_JWT), false)
  assert.match(S.redactSensitive(`Bearer ${FAKE_JWT}`), /Bearer \[redacted\]/)

  const fake = makeFakeBridge((req, emit) => {
    emit({ id: req.id, type: "headers", status: 200, headers: [["Content-Type", "text/plain"]] })
    emit({ id: req.id, type: "chunk", data: "ok" })
    emit({ id: req.id, type: "end" })
  })
  try {
    await withDebug(async (lines) => {
      const orig = fake.spawnImpl
      fake.spawnImpl = (...args) => {
        const child = orig(...args)
        queueMicrotask(() => child.stderr.write(`Authorization: Bearer ${FAKE_JWT}\nCookie: ${FAKE_COOKIE}\nnote: x ${FAKE_JWT}\n`))
        return child
      }
      const res = await S.sidecarChat(
        { url: "https://example.invalid/chat/completions", method: "POST", headers: {}, body: {} },
        { spawnImpl: fake.spawnImpl },
      )
      assert.equal((await readAll(res)).text, "ok")
      const joined = lines.join("\n")
      assert.ok(joined.includes('"event":"sidecar_stderr"'))
      assert.equal(joined.includes(FAKE_JWT), false, "stderr 日志不得含 JWT 原文")
      assert.equal(joined.includes(FAKE_COOKIE), false, "stderr 日志不得含 Cookie 原文")
      assert.ok(joined.includes("[redacted]"))
    })
  } finally {
    S.resetSidecar()
  }
})

test("S7 超时：Python timeout 事件自动杀进程并重启；Node 看门狗同样生效", async () => {
  cleanEnv({ RACCOON_TRANSPORT: "python-sidecar" })
  S.resetSidecar()
  let n = 0
  const fake = makeFakeBridge((req, emit, child) => {
    n += 1
    if (n === 1) emit({ id: req.id, type: "error", code: "timeout", message: "read timeout" })
    else if (n === 2) return // 故意挂住，等 Node 看门狗
    else {
      emit({ id: req.id, type: "headers", status: 200, headers: [["Content-Type", "text/plain"]] })
      emit({ id: req.id, type: "chunk", data: "after-timeout" })
      emit({ id: req.id, type: "end" })
    }
  })
  try {
    const base = { url: "https://example.invalid/chat/completions", method: "POST", headers: {}, body: {} }
    await assert.rejects(() => S.sidecarChat({ ...base, timeout_s: 0.2 }, { spawnImpl: fake.spawnImpl }), (e) => e?.name === "TimeoutError")
    assert.equal(fake.children[0].killed, true)
    await assert.rejects(
      () => S.sidecarChat({ ...base, timeout_s: 0.02 }, { spawnImpl: fake.spawnImpl, watchdogGraceMs: 10 }),
      (e) => e?.name === "TimeoutError",
    )
    assert.equal(fake.children[1].killed, true)
    const r = await S.sidecarChat(base, { spawnImpl: fake.spawnImpl })
    assert.equal((await readAll(r)).text, "after-timeout")
    assert.equal(fake.children.length, 3)
  } finally {
    S.resetSidecar()
  }
})

test("S8 stub / undici / 默认模式分流与可注入全局钩子", async () => {
  cleanEnv({ RACCOON_TRANSPORT: "stub" })
  S.resetSidecar()
  assert.equal(S.transportMode(), "stub")
  assert.equal(S.sidecarState().mode, "stub")
  const seen = []
  globalThis.__MAGPIE_BRIDGE_STUB__ = async (req) => {
    seen.push(req)
    return new Response('data: {"choices":[]}\n\n', { status: 200, headers: { "Content-Type": "text/event-stream" } })
  }
  try {
    const res = await S.sidecarChat({ url: "https://example.invalid/chat/completions", method: "POST", headers: {}, body: { model: "m" } })
    assert.equal(seen.length, 1)
    assert.equal(seen[0].body.model, "m")
    assert.equal((await readAll(res)).text, 'data: {"choices":[]}\n\n')
    assert.equal(S.sidecarState().alive, false, "stub 不启动子进程")

    process.env.RACCOON_TRANSPORT = "undici"
    let called = 0
    const r2 = await S.sidecarChat({ url: "https://example.invalid/chat/completions" }, { fallbackFetch: () => { called += 1; return new Response("old") } })
    assert.equal(called, 1)
    assert.equal(await r2.text(), "old")
    assert.equal(seen.length, 1, "undici 不走 stub 钩子")

    delete process.env.RACCOON_TRANSPORT
    assert.equal(S.transportMode(), "stub", "node --test 下默认 stub（232 老用例不打真 Python）")
  } finally {
    delete globalThis.__MAGPIE_BRIDGE_STUB__
    S.resetSidecar()
  }
})

test("S9 NDJSON 编解码与协议帧还原复用同一套逻辑", () => {
  const line = S.encodeNdjson({ id: "1", type: "chunk", data: "你好\n" })
  assert.equal(line.endsWith("\n"), true)
  assert.deepEqual(S.decodeNdjsonLine(line), { id: "1", type: "chunk", data: "你好\n" })
  const res = S.responseFromFrames([
    { id: "1", type: "headers", status: 201, headers: [["Content-Type", "text/plain"], ["Content-Encoding", "gzip"]] },
    { id: "1", type: "chunk", data: "a" },
    { id: "1", type: "chunk", data: "b" },
    { id: "1", type: "end" },
  ])
  assert.equal(res.status, 201)
  assert.equal(res.headers.get("content-encoding"), null)
  assert.ok(I.sidecarChat && I.sidecarFailClosedResponse instanceof Function)
})

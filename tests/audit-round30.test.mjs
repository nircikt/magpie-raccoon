// tests/audit-round30.test.mjs —— 0.4.22 第三十轮全量修复的行为级回归。
// 全部离线：mock fetch / 临时文件，不打真网、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { _internal, RaccoonAuthPlugin } from "../index.mjs"
import {
  breakerCheck,
  breakerRecord,
  breakerReset,
  holdAccount,
  holdClear,
  holdReasonOf,
  readTextLimited,
  __resetResilienceState,
} from "../resilience.mjs"
import { packageOf } from "../opencode2.mjs"
import { slimChatBody } from "../src/body-slim.mjs"

const I = _internal
const savedEnv = {}
for (const [k, v] of Object.entries(process.env)) if (k.startsWith("RACCOON_")) savedEnv[k] = v
function cleanEnv(extra = {}) {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  process.env.RACCOON_RETRY_BASE_MS = "10"
  process.env.RACCOON_RETRY_CAP_MS = "20"
  Object.assign(process.env, extra)
}
function restoreEnv() {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
  for (const [k, v] of Object.entries(savedEnv)) process.env[k] = v
}
const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } })
const CATALOG = { data: { categories: [{ models: [{ name: "sn-x", display_name: "sn-x", tags: [] }] }] } }
const CHAT_URL = "https://xiaohuanxiong.com/api/web/llm/v2/chat/completions"
function chatReq(stream = false, model = "sn-x") {
  return new Request(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model, stream, messages: [{ role: "user", content: "hi" }] }),
    headers: { "Content-Type": "application/json" },
  })
}
let tokenSeq = 0
async function loaderFor({ refresh = "", uid, accountId } = {}, chatFetch) {
  const plugin = await RaccoonAuthPlugin({ client: { auth: { set: async () => {} } }, magpie: { option: () => undefined } })
  const access = "tok-r30-" + ++tokenSeq
  const auth = {
    type: "oauth",
    access,
    refresh,
    expires: Date.now() + 3600_000,
    uid: uid ?? "u-r30-" + tokenSeq,
    accountId: accountId ?? "acct-r30-" + tokenSeq,
  }
  const loaded = await plugin.auth.loader(async () => auth)
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const u = String(input?.url ?? input)
    if (u.includes("/model_catalog")) return jsonRes(CATALOG)
    if (u.includes("/refresh")) return jsonRes({ code: 0, data: { access_token: "new.jwt.token", refresh_token: refresh || "rt" } })
    return chatFetch(input, init, u)
  }
  return { loaded, auth, access, restore() { globalThis.fetch = real } }
}

// ---- F1 积分余额不足 → 402 + 账号级本地暂停（不重试、不当模型级 400） ----
test("F1：积分余额不足归一 402 + Retry-After，并写本地 billing hold；第二请求被本地拒绝", async () => {
  cleanEnv()
  const h = await loaderFor({ uid: "u-bill", accountId: "acct-bill" }, async () => jsonRes({ code: 100001, message: "积分余额不足" }, 400))
  try {
    const req = chatReq(false)
    const r1 = await h.loaded.fetch(req, { body: await req.clone().text() })
    assert.equal(r1.status, 402)
    assert.ok(Number(r1.headers.get("Retry-After")) >= 1)
    assert.equal(r1.headers.get("X-Magpie-Rate-Limit-Local"), "billing")
    assert.equal(holdReasonOf("acct-bill"), "billing")
    const req2 = chatReq(false)
    const r2 = await h.loaded.fetch(req2, { body: await req2.clone().text() })
    assert.equal(r2.status, 429, "冷却期内本地拒绝，不再出网")
    assert.equal(r2.headers.get("X-Magpie-Rate-Limit-Local"), "billing")
    holdClear("acct-bill")
    assert.equal(holdReasonOf("acct-bill"), "")
  } finally {
    h.restore()
    holdClear("acct-bill")
    restoreEnv()
  }
})

// ---- F4 200113 短限流走 200 信封时归一为 429（不是确定性 400） ----
test("F4：normalizeEnvelope 把 200+200113 归一为 429 + Retry-After", async () => {
  cleanEnv()
  const out = await I.normalizeEnvelope(jsonRes({ code: 200113, message: "短时间内使用量较高 [200113]" }))
  assert.equal(out.status, 429)
  assert.ok(Number(out.headers.get("Retry-After")) >= 1)
  const body = await out.json()
  assert.equal(body.error.type, "rate_limit_error")
  restoreEnv()
})

// ---- F6 厂商信封 expired 不被刷新后的 kept 覆盖 ----
test("F6：刷新成功后仍被 200001 拒绝 → 最终 401 且 X-Magpie-Sign-In 保持 expired", async () => {
  cleanEnv()
  let chatCalls = 0
  const h = await loaderFor({ refresh: "rt", uid: "u-exp", accountId: "acct-exp" }, async () => {
    chatCalls++
    return jsonRes({ code: 200001, message: "登录已过期" })
  })
  try {
    const req = chatReq(false)
    const res = await h.loaded.fetch(req, { body: await req.clone().text() })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("X-Magpie-Sign-In"), "expired", "权威 expired 不得被 kept 覆盖")
    assert.equal(chatCalls, 2, "刷新后重发一次")
  } finally {
    h.restore()
    restoreEnv()
  }
})

// ---- F7 已读 Request body 明确 400，绝不发空 body ----
test("F7：入参 Request body 已被读走 → 400 raccoon_request_body_unreadable，不出网", async () => {
  cleanEnv()
  let outbound = 0
  const h = await loaderFor({}, async () => { outbound++; return jsonRes({ id: "x", choices: [] }) })
  try {
    const req = chatReq(false)
    await req.text()
    const res = await h.loaded.fetch(req, {})
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error.code, "raccoon_request_body_unreadable")
    assert.equal(outbound, 0, "不能把无 body 的 POST 发出去")
  } finally {
    h.restore()
    restoreEnv()
  }
})

// ---- F8 限制文案兜底 + 非 429 也识别 + 本地 hold ----
test("F8：restrictedSaid 文案兜底；429/400 限制文案都归一 429 + 3h Retry-After + hold", async () => {
  cleanEnv()
  assert.equal(I.restrictedSaid(null, "账号已临时限制"), true)
  assert.equal(I.restrictedSaid(null, "模型调用功能已暂时受限"), true)
  assert.equal(I.restrictedSaid({ code: 200113 }, ""), false, "短限流不是账号限制")
  for (const status of [429, 400]) {
    const h = await loaderFor({ uid: "u-restr-" + status, accountId: "acct-restr-" + status }, async () => jsonRes({ message: "检测到异常调用，账号已临时限制" }, status))
    try {
      const req = chatReq(false)
      const res = await h.loaded.fetch(req, { body: await req.clone().text() })
      assert.equal(res.status, 429, `HTTP ${status} 的限制文案应归一 429`)
      assert.equal(res.headers.get("Retry-After"), "10800")
      assert.equal(holdReasonOf("acct-restr-" + status), "restricted")
    } finally {
      h.restore()
      holdClear("acct-restr-" + status)
    }
  }
  restoreEnv()
})

// ---- F9 签到前快照失败时今日 daily_grant 兜底 ----
test("F9：settleNewGrants beforeKeys=null 时 hasDaily 兜底，不虚报 +N", async () => {
  cleanEnv()
  const daily = { bill_id: "d1", biz_type: "daily_grant", points: 300, event_name: "每日积分" }
  const out = I.settleNewGrants(null, [daily], 0)
  assert.equal(out.newlyGranted, 0)
  assert.equal(out.hasDaily, true)
  const reward = { bill_id: "r1", biz_type: "reward_grant", points: 500 }
  assert.equal(I.settleNewGrants(null, [reward], 500).hasDaily, false)
  restoreEnv()
})

// ---- F10 created_at 统一折算北京日期 ----
test("F10：beijingDateOf 处理 UTC ISO / 数字时间戳 / 无时区字符串", async () => {
  cleanEnv()
  assert.equal(I.beijingDateOf("2026-12-19T16:30:00Z"), "2026-12-20", "UTC 跨日折算北京")
  assert.equal(I.beijingDateOf("2026-12-20 01:00:00"), "2026-12-20")
  assert.equal(I.beijingDateOf(Math.floor(Date.UTC(2026, 11, 19, 16, 30) / 1000)), "2026-12-20", "秒级时间戳")
  assert.equal(I.beijingDateOf(Date.UTC(2026, 11, 19, 16, 30)), "2026-12-20", "毫秒时间戳")
  assert.equal(I.isCheckinGrantBill({ points: 300, biz_type: "daily_grant", created_at: "2026-12-19T16:30:00Z" }, "2026-12-20"), true)
  restoreEnv()
})

// ---- F12 有界读取 ----
test("F12：readTextLimited 超限截断并 cancel reader", async () => {
  cleanEnv()
  let cancelled = false
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode("a".repeat(100)))
      c.enqueue(new TextEncoder().encode("b".repeat(100)))
      c.close()
    },
    cancel() { cancelled = true },
  })
  const out = await readTextLimited(new Response(stream), 50)
  assert.equal(out.truncated, true)
  assert.equal(out.text.length, 50)
  assert.equal(cancelled, true)
  restoreEnv()
})

// ---- F13 SSE 单行 carry 上限 ----
test("F13：SSE 单行超过 carry 上限以错误中断，不无限增长", async () => {
  cleanEnv({ RACCOON_SSE_CARRY_MAX: "32" })
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode("data: " + "x".repeat(200)))
      c.close()
    },
  })
  const res = new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } })
  const out = I.rewriteSseModel(res, "raccoon/sn-x", "kept", true)
  await assert.rejects(() => out.text(), /单行超过/)
  restoreEnv()
})

test("F13 复核：同一 chunk 补完的超长行与多字节 UTF-8 行也触发上限", async () => {
  cleanEnv({ RACCOON_SSE_CARRY_MAX: "32" })
  const mk = (chunks) =>
    new Response(
      new ReadableStream({
        start(c) {
          for (const s of chunks) c.enqueue(new TextEncoder().encode(s))
          c.close()
        },
      }),
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    )
  // 第二块把未完成行推到超限并同时带换行：旧代码 split 后 buf 为空而放行
  let out = I.rewriteSseModel(mk(["data: " + "x".repeat(20), "x".repeat(100) + "\n\n"]), "sn-x", "kept", true)
  await assert.rejects(() => out.text(), /单行超过/)
  // 16 个 UTF-16 码元、36 UTF-8 字节：按字符数会误放行
  out = I.rewriteSseModel(mk(["data: " + "中".repeat(10) + "\n\n"]), "sn-x", "kept", true)
  await assert.rejects(() => out.text(), /单行超过/)
  restoreEnv()
})

// ---- F16 客户端指纹 / 限制时长可配置 ----
test("F16：客户端版本头与限制/限流休息时长可被环境变量覆盖", async () => {
  cleanEnv({ RACCOON_CLIENT_VERSION: "9.9.9", RACCOON_RESTRICTED_REST_S: "7200", RACCOON_RATE_LIMIT_REST_S: "45" })
  assert.equal(I.clientChatHeaders()["x-client-version"], "v9.9.9")
  // [RA-26] web API 走官方 buildClientHeaders：裸版本号（无 v）
  assert.equal(I.desktopHeaders()["X-Client-Version"], "9.9.9")
  assert.equal(I.restrictedRestS(), 7200)
  assert.equal(I.rateLimitRestS(), 45)
  restoreEnv()
})

// ---- F17 目录缺字段不编默认值 / free 必 rate 0 / 兜底表一致 ----
test("F17：parseCatalog 缺 context/output 省略；free 无 effective 倍率按 0；兜底表 free⇒rate0", async () => {
  cleanEnv()
  const cat = (entries) => ({ data: { categories: [{ models: entries }] } })
  const bare = I.parseCatalog(cat([{ name: "m", display_name: "m", tags: [], billing_multiplier: 1 }]))
  assert.equal(bare[0].context, undefined)
  assert.equal(bare[0].output, undefined)
  const freeNoEff = I.parseCatalog(cat([{ name: "f", display_name: "f", tags: [], billing_status: "limited_free", billing_multiplier: 0.5 }]))
  assert.equal(freeNoEff[0].free, true)
  assert.equal(freeNoEff[0].rate, 0)
  const ids = I.FALLBACK_MODELS.map((m) => m.id)
  assert.equal(new Set(ids).size, ids.length, "兜底 id 不重复")
  for (const m of I.FALLBACK_MODELS) if (m.free) assert.equal(m.rate, 0, `free 模型 ${m.id} rate 必须 0`)
  restoreEnv()
})

// ---- F23 单次 parse/stringify 与两步等价 ----
test("F23：shapeChatBody 与 applyThinkingLevel+slimChatBody 逐字节等价", async () => {
  cleanEnv()
  const thinking = I.normalizeRaccoonThinking({ supported: true, display_levels: [{ value: "level_1" }, { value: "level_3" }] })
  const dup = { role: "system", content: "same system prompt ".repeat(80) }
  const body = {
    model: "sn-x",
    reasoning_effort: "high",
    messages: [dup, { role: "user", content: "q1" }, { ...dup }, { role: "user", content: "q2" }],
  }
  const text = JSON.stringify(body)
  const twoStep = slimChatBody(I.applyThinkingLevel(text, thinking))
  const oneStep = I.shapeChatBody(text, thinking, true)
  assert.equal(oneStep, twoStep)
  assert.ok(oneStep && oneStep.length < text.length)
  restoreEnv()
})

// ---- F24 调试日志脱敏 ----
test("F24：RACCOON_DEBUG 日志打事件但不泄漏 token", async () => {
  cleanEnv({ RACCOON_DEBUG: "1" })
  const lines = []
  const realErr = console.error
  console.error = (...a) => lines.push(a.join(" "))
  const h = await loaderFor({ uid: "u-dbg", accountId: "acct-dbg" }, async () => jsonRes({ code: 1, message: "积分余额不足" }, 400))
  try {
    const req = chatReq(false)
    await h.loaded.fetch(req, { body: await req.clone().text() })
  } finally {
    h.restore()
    console.error = realErr
    holdClear("acct-dbg")
  }
  assert.ok(lines.some((l) => l.includes("[raccoon]") && l.includes("billing_exhausted")))
  assert.ok(!lines.some((l) => l.includes(h.access)), "日志不得含令牌")
  restoreEnv()
})

// ---- F25 冷却落盘，重启后仍生效 ----
test("F25：熔断冷却写入 RACCOON_COOLDOWN_FILE，重置内存后仍被拦截", async () => {
  cleanEnv({ RACCOON_RISK_THRESHOLD: "2", RACCOON_RISK_COOLDOWN_MS: "60000" })
  const dir = mkdtempSync(join(tmpdir(), "raccoon-cooldown-"))
  const file = join(dir, "cooldowns.json")
  process.env.RACCOON_COOLDOWN_FILE = file
  try {
    __resetResilienceState()
    breakerRecord("acct-persist")
    breakerRecord("acct-persist")
    assert.equal(existsSync(file), true, "冷却应落盘")
    __resetResilienceState() // 模拟重启：内存清空，从磁盘载入
    assert.equal(breakerCheck("acct-persist").allowed, false, "重启后冷却仍生效")
    breakerReset("acct-persist")
  } finally {
    delete process.env.RACCOON_COOLDOWN_FILE
    __resetResilienceState()
    rmSync(dir, { recursive: true, force: true })
    restoreEnv()
  }
})

// ---- F26 text/plain 信封归一 / 令牌走 stdin / 账号单飞 ----
test("F26：normalizeEnvelope 认 text/plain 信封", async () => {
  cleanEnv()
  const res = new Response(JSON.stringify({ code: 200001, message: "过期" }), { status: 200, headers: { "Content-Type": "text/plain" } })
  const out = await I.normalizeEnvelope(res)
  assert.equal(out.status, 401)
  assert.equal(out.headers.get("X-Magpie-Sign-In"), "expired")
  restoreEnv()
})

test("F26 复核：流式请求的 text/plain 200 不预读，首帧立即可读", async () => {
  cleanEnv()
  const stream = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode("data: {\"x\":1}\n\n")) }, // 故意不 close：模拟持续 SSE
  })
  const h = await loaderFor({ uid: "u-tp", accountId: "acct-tp" }, async () =>
    new Response(stream, { status: 200, headers: { "content-type": "text/plain" } }),
  )
  try {
    const req = chatReq(true)
    const r = await Promise.race([
      h.loaded.fetch(req, { body: await req.clone().text() }),
      new Promise((_, rej) => setTimeout(() => rej(new Error("normalizeEnvelope 阻塞流式响应")), 500)),
    ])
    assert.equal(r.status, 200)
    const reader = r.body.getReader()
    const first = await reader.read()
    assert.match(new TextDecoder().decode(first.value), /^data:/)
    await reader.cancel()
  } finally {
    h.restore()
    restoreEnv()
  }
})

test("F1 复核：活跃 billing hold 强制新鲜 usage，旧缓存不能提前清 hold", async () => {
  cleanEnv()
  const acct = "acct-usage-hold"
  const plugin = await RaccoonAuthPlugin({ client: { auth: { set: async () => {} } }, magpie: {} }, {})
  const auth = { type: "oauth", access: "tok-usage-hold", refresh: "", expires: Date.now() + 3600_000, accountId: acct }
  let balance = 100
  const real = globalThis.fetch
  globalThis.fetch = async (input) => {
    const u = String(input?.url ?? input)
    if (u.includes("/points/v1/balance")) return jsonRes({ code: 0, data: { available_points: balance, daily_points: 0 } })
    if (u.includes("/entitlement_info")) return jsonRes({ code: 0, data: { office: { pro_enable: false } } })
    if (u.includes("/points/v2/bills")) return jsonRes({ code: 0, data: { items: [] } })
    return jsonRes({ code: 0, data: {} })
  }
  try {
    I.usageCache.clear()
    holdClear(acct)
    const first = await plugin.auth.usage(async () => auth)
    assert.equal(first.error, undefined, "首次 usage 应成功")
    assert.equal(first.balance, "100 credits")
    assert.equal(holdReasonOf(acct), "", "余额 >0 时无 hold")
    // 模拟 chat 在缓存有效期内写入 billing hold，且厂商余额已归零
    holdAccount(acct, 600_000, "billing")
    balance = 0
    const afterZero = await plugin.auth.usage(async () => auth)
    assert.equal(holdReasonOf(acct), "billing", "旧缓存的 available>0 不能清掉新 hold")
    assert.ok(afterZero.windows.some((w) => w.used === 100), "余额 0 必须给已耗尽窗口")
    // 余额恢复后，新鲜查询才允许解除
    balance = 50
    await plugin.auth.usage(async () => auth)
    assert.equal(holdReasonOf(acct), "", "新鲜查询确认余额恢复后清除 billing hold")
  } finally {
    globalThis.fetch = real
    holdClear(acct)
    I.usageCache.clear()
    restoreEnv()
  }
})

test("F26：autoClaimDaily 令牌走 stdin 不落环境变量；按账号单飞", async () => {
  cleanEnv({ RACCOON_AUTO_CLAIM: "1" })
  let captured = null
  let stdinData = ""
  let spawned = 0
  const fakeSpawn = (node, args, opts) => {
    spawned++
    captured = opts
    const c = new EventEmitter()
    c.stdout = new EventEmitter()
    c.stderr = new EventEmitter()
    c.stdin = new EventEmitter()
    c.stdin.end = (data) => { stdinData = data }
    c.pid = 4242
    c.kill = () => {}
    setTimeout(() => {
      c.stdout.emit("data", JSON.stringify({ ok: true, claim: { claim: { code: 0 } } }))
      c.emit("close", 0)
    }, 5)
    return c
  }
  const r = await I.autoClaimDaily("tokStdinABC", 5000, { spawn: fakeSpawn })
  assert.equal(r.ok, true)
  assert.equal(captured.env.RC_ACCESS_TOKEN, undefined, "令牌不再放子进程环境变量")
  assert.equal(captured.env.RC_CLAIM_TOKEN_STDIN, "1")
  assert.equal(captured.stdio[0], "pipe")
  assert.ok(stdinData.includes("tokStdinABC"), "令牌经 stdin 传入")
  // 同 token 不同账号 → 各起一次（单飞键按账号）
  spawned = 0
  await Promise.all([
    I.autoClaimDaily("tokSame", 5000, { spawn: fakeSpawn, accountKey: "acct-A" }),
    I.autoClaimDaily("tokSame", 5000, { spawn: fakeSpawn, accountKey: "acct-B" }),
  ])
  assert.equal(spawned, 2, "不同账号不共用单飞")
  restoreEnv()
})

// ---- F2 路由窗口：总余额消耗更快时 Credits 不 aside；余额 0 必给已耗尽窗口 ----
test("F2：Credits 消耗更快时保留路由权重；余额 0 无账单也输出已耗尽窗口", async () => {
  cleanEnv()
  const real = globalThis.fetch
  const future = new Date(Date.now() + 6 * 86400_000).toISOString()
  const bills = []
  for (let i = 0; i < 7; i++) bills.push({ bill_id: "d" + i, biz_type: "daily_grant", points: 300, expire_at: future, created_at: future })
  bills.push({ bill_id: "t1", biz_type: "topup", points: 9000, expire_at: future, created_at: future })
  globalThis.fetch = async (input) => {
    const u = String(input?.url ?? input)
    if (u.includes("/points/v1/balance")) return jsonRes({ code: 0, data: { available_points: 1284, daily_points: 1243 } })
    if (u.includes("/points/v2/bills")) return jsonRes({ code: 0, data: { items: bills, next_cursor: "" } })
    if (u.includes("/entitlement_info")) return jsonRes({ code: 0, data: { office: { pro_enable: false } } })
    return jsonRes({ code: 0, data: {} })
  }
  try {
    I.usageCache.clear()
    const r = await I.cachedQueryUsage("tok-usage-a", "acct-usage-a")
    const credits = r.windows.find((w) => w.name === "Credits")
    const daily = r.windows.find((w) => w.name === "Daily pool")
    assert.ok(daily, "Daily pool 窗口存在")
    assert.ok(credits, "Credits 窗口存在")
    assert.ok(credits.used > daily.used, "Credits 消耗更快")
    assert.equal(credits.aside, undefined, "Credits 消耗更快时不得降为 aside")
    assert.equal(JSON.parse(JSON.stringify(r)).available, undefined, "available 非枚举，不进卡片")
    // 余额 0 且无账单
    globalThis.fetch = async (input) => {
      const u = String(input?.url ?? input)
      if (u.includes("/points/v1/balance")) return jsonRes({ code: 0, data: { available_points: 0, daily_points: 0 } })
      if (u.includes("/points/v2/bills")) return jsonRes({ code: 0, data: { items: [], next_cursor: "" } })
      return jsonRes({ code: 0, data: {} })
    }
    I.usageCache.clear()
    const z = await I.cachedQueryUsage("tok-usage-zero", "acct-usage-zero")
    assert.ok(z.windows.some((w) => w.used === 100), "余额 0 必须给已耗尽窗口")
  } finally {
    globalThis.fetch = real
    I.usageCache.clear()
    restoreEnv()
  }
})

// ---- F5 代理选择与直连回退 ----
test("F5：resolveProxy 解析 direct/URL/默认；代理连接失败自动直连回退", async () => {
  cleanEnv()
  assert.equal(I.resolveProxy({}, { proxy: "direct" }), "")
  assert.equal(I.resolveProxy({}, { proxy: "http://127.0.0.1:7897" }), "http://127.0.0.1:7897")
  assert.equal(I.resolveProxy({}, {}), undefined)
  const plugin = await RaccoonAuthPlugin({ client: { auth: { set: async () => {} } }, magpie: {} }, { proxy: "direct" })
  assert.equal(I.outbound.proxy, "")
  // 直连回退：第一次 proxyconnect 失败，第二次成功
  let calls = 0
  I.outbound.impl = async () => {
    calls++
    if (calls === 1) throw new Error("proxyconnect tcp: dial tcp 127.0.0.1:7897: connect ECONNREFUSED")
    return jsonRes({ ok: true })
  }
  I.outbound.proxy = undefined
  try {
    const res = await I.hostFetch("https://xiaohuanxiong.com/api/web/llm/v2/model_catalog", {})
    assert.equal(res.status, 200)
    assert.equal(calls, 2, "代理失败后直连重试一次")
  } finally {
    I.outbound.impl = null
    I.outbound.proxy = undefined
    restoreEnv()
  }
})

// ---- F22 opencode2 SDK 钉版可覆盖 ----
test("F22：packageOf 的 @ai-sdk/openai-compatible 钉版可被环境变量覆盖", async () => {
  cleanEnv()
  assert.match(packageOf("@ai-sdk/openai-compatible"), /@ai-sdk\/openai-compatible@2\.0\.41/)
  process.env.RACCOON_OPENCODE2_SDK_VERSION = "2.1.0"
  assert.match(packageOf("@ai-sdk/openai-compatible"), /@2\.1\.0/)
  restoreEnv()
})

// ---- S1 账号键统一：usage 写 hold，loader 同键可见 ----
test("S1：uid/accountId 并存时 usage 与 loader 用同一账号键，跨路 hold 生效", async () => {
  cleanEnv()
  const a = { uid: "123456", accountId: "Raccoon-pu-s1", access: "tok-s1" }
  assert.equal(I.accountKeyOf(a), "Raccoon-pu-s1")
  assert.equal(I.usageAccount(a), I.accountKeyOf(a))
  holdAccount(I.usageAccount(a), 60_000, "billing")
  try {
    assert.equal(holdReasonOf("Raccoon-pu-s1"), "billing")
    assert.equal(breakerCheck("Raccoon-pu-s1").allowed, false)
    let calls = 0
    const h = await loaderFor({ uid: "123456", accountId: "Raccoon-pu-s1" }, async () => {
      calls++
      return jsonRes({ id: "x", choices: [] })
    })
    try {
      const req = chatReq(false)
      const res = await h.loaded.fetch(req, { body: await req.clone().text() })
      assert.equal(res.status, 429, "loader 必须看到 usage 写的 billing hold")
      assert.equal(calls, 0, "hold 生效期间不得出网")
    } finally {
      h.restore()
    }
  } finally {
    holdClear("Raccoon-pu-s1")
    restoreEnv()
  }
})

test("S1：空账号退回 token 哈希，不落共享常量桶", async () => {
  cleanEnv()
  const k1 = I.accountKeyOf({ access: "tokA" })
  const k2 = I.accountKeyOf({ access: "tokB" })
  assert.ok(k1.startsWith("tok:"))
  assert.notEqual(k1, k2)
  assert.equal(I.accountKeyOf({}), "raccoon")
  restoreEnv()
})

// ---- M1 有界读取限时 ----
test("M1：readTextLimited 空闲超时会 cancel 并抛 TimeoutError", async () => {
  cleanEnv()
  let cancelled = false
  const stream = new ReadableStream({
    pull() {
      return new Promise(() => {}) // 永不产出
    },
    cancel() {
      cancelled = true
    },
  })
  const res = new Response(stream)
  await assert.rejects(
    () => readTextLimited(res, 1024, { idleMs: 30, totalMs: 2000 }),
    (e) => e.name === "TimeoutError",
  )
  assert.equal(cancelled, true)
  restoreEnv()
})

// ---- M2 冷却落盘跨进程合并 + 墓碑防复活 + mtime 重载 ----
test("M2：另一进程清除的 hold 写墓碑后，本进程重载不再复活；未清除的仍在", async () => {
  cleanEnv({ RACCOON_RISK_THRESHOLD: "2" })
  const dir = mkdtempSync(join(tmpdir(), "raccoon-merge-"))
  const file = join(dir, "cooldowns.json")
  process.env.RACCOON_COOLDOWN_FILE = file
  try {
    __resetResilienceState()
    holdAccount("k-a", 60_000, "billing")
    holdAccount("k-b", 60_000, "billing")
    assert.equal(holdReasonOf("k-a"), "billing")
    assert.equal(holdReasonOf("k-b"), "billing")
    // 模拟另一进程：读盘 → 删除 k-b → 写墓碑 → 落盘
    const raw = JSON.parse(readFileSync(file, "utf8"))
    const kb = "acct:" + createHash("sha256").update("k-b").digest("hex").slice(0, 16)
    delete raw.holds[kb]
    raw.tombstones = { ...(raw.tombstones ?? {}), [kb]: Date.now() }
    writeFileSync(file, JSON.stringify(raw))
    utimesSync(file, new Date(), new Date(Date.now() + 1000)) // 保证 mtime 变化触发重载
    // 不重置内存：breakerCheck 按 mtime 变化重载，应看到墓碑
    assert.equal(holdReasonOf("k-b"), "", "墓碑应让本进程看到另一进程的清除")
    assert.equal(holdReasonOf("k-a"), "billing", "未清除的 hold 保留")
    // 模拟重启：内存清空后载入，墓碑仍生效
    __resetResilienceState()
    assert.equal(breakerCheck("k-b").allowed, true)
    assert.equal(holdReasonOf("k-b"), "")
    assert.equal(holdReasonOf("k-a"), "billing")
  } finally {
    delete process.env.RACCOON_COOLDOWN_FILE
    __resetResilienceState()
    rmSync(dir, { recursive: true, force: true })
    restoreEnv()
  }
})

// ---- M3 领取子进程 / Chrome 代理 ----
test("M3：childEnvForClaim 显式代理开 NODE_USE_ENV_PROXY，direct 清代理并 NO_PROXY=*", async () => {
  cleanEnv()
  I.outbound.proxy = "http://127.0.0.1:7897"
  let env = I.childEnvForClaim()
  assert.equal(env.NODE_USE_ENV_PROXY, "1")
  assert.equal(env.RACCOON_CLAIM_PROXY, "http://127.0.0.1:7897")
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:7897")
  I.outbound.proxy = ""
  env = I.childEnvForClaim()
  assert.equal(env.RACCOON_CLAIM_PROXY, "direct")
  assert.equal(env.NO_PROXY, "*")
  assert.equal(env.NODE_USE_ENV_PROXY, "0")
  assert.equal(env.HTTPS_PROXY, undefined)
  I.outbound.proxy = undefined
  restoreEnv()
})

// ---- M4 Map/Set 封顶 ----
test("M4：setAddCapped 超 cap 淘汰最旧；renewed/topBalance 写入走封顶", async () => {
  cleanEnv()
  const s = new Set()
  I.setAddCapped(s, "a", 2)
  I.setAddCapped(s, "b", 2)
  I.setAddCapped(s, "c", 2)
  assert.equal(s.size, 2)
  assert.equal(s.has("a"), false)
  assert.equal(s.has("c"), true)
  restoreEnv()
})

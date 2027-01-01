// tests/audit-round33.test.mjs —— 0.4.26 出网治理层（governance.mjs）行为回归。
// 全部离线：临时统计/座位/冷却文件 + mock fetch，不打真网、不碰真实凭据，
// 也不读写本机 ~/.config/magpie（NODE_TEST_CONTEXT 下 usage/rotation 默认隔离）。
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { _internal, RaccoonAuthPlugin } from "../index.mjs"
import { __resetGovernanceState } from "../governance.mjs"
import { __resetResilienceState, holdClear } from "../resilience.mjs"

const I = _internal
const savedEnv = {}
for (const [k, v] of Object.entries(process.env)) if (k.startsWith("RACCOON_")) savedEnv[k] = v

function restoreEnv() {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
  for (const [k, v] of Object.entries(savedEnv)) process.env[k] = v
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
// exp 取 20 天后：离到期还远时不触发授权码续期（续期会开真浏览器过滑块），测试全程离线。
const fakeJwt = (uid, exp = Math.floor(Date.now() / 1000) + 20 * 24 * 3600) =>
  `eyJhbGciOiJIUzI1NiJ9.${b64({ sid: uid, exp, iat: exp - 1000, iss: "xiaohuanxiong.com/iam" })}.sig`

function tmpEnv(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rc33-"))
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  process.env.RACCOON_RETRY_BASE_MS = "10"
  process.env.RACCOON_RETRY_CAP_MS = "20"
  process.env.RACCOON_USAGE_FILE = join(dir, "usage.json")
  process.env.RACCOON_COOLDOWN_FILE = join(dir, "cooldowns.json")
  process.env.RACCOON_SEATS_FILE = join(dir, "plugin-auth.json")
  Object.assign(process.env, extra)
  __resetGovernanceState()
  __resetResilienceState()
  return dir
}

const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } })
const CATALOG = { data: { categories: [{ models: [{ name: "sn-x", display_name: "sn-x", tags: [] }] }] } }
const CHAT_URL = "https://xiaohuanxiong.com/api/web/llm/v2/chat/completions"
const chatReq = (stream = false) =>
  new Request(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "sn-x", stream, messages: [{ role: "user", content: "hi" }] }),
    headers: { "Content-Type": "application/json" },
  })

async function chatLoader({ auth, chatFetch }) {
  const plugin = await RaccoonAuthPlugin({ client: { auth: { set: async () => {} } }, magpie: { option: () => undefined } })
  const loaded = await plugin.auth.loader(async () => auth)
  const real = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input, init) => {
    const u = String(input?.url ?? input)
    if (u.includes("/model_catalog")) return jsonRes(CATALOG)
    calls.push({ url: u, headers: new Headers(init?.headers) })
    return chatFetch(input, init, calls.length)
  }
  return { loaded, calls, restore: () => (globalThis.fetch = real) }
}

// ---- 1. 账号键稳定化 ---------------------------------------------------------

test("账号键：座位只有令牌时按 JWT uid 认账号，换令牌后仍是同一把键", () => {
  tmpEnv()
  try {
    const a = { type: "oauth", access: fakeJwt("7f3a91c2") }
    const b = { type: "oauth", access: fakeJwt("7f3a91c2") } // 同一账号的新令牌
    const keyA = I.accountKeyOf(a)
    const keyB = I.accountKeyOf(b)
    assert.equal(keyA, keyB, "同一 uid 的两枚令牌必须映射到同一账号键")
    assert.match(keyA, /^Raccoon-/, "键形与 host 给的 accountId 同形（Raccoon-<uid>）")
    // accountId 优先，永不被令牌推导覆盖
    assert.equal(I.accountKeyOf({ ...a, accountId: "acct-explicit" }), "acct-explicit")
    // 非 JWT 令牌退回哈希（与旧行为一致）
    assert.match(I.accountKeyOf({ type: "oauth", access: "opaque-token" }), /^tok:[0-9a-f]{16}$/)
    assert.equal(I.accountKeyOf(null), "raccoon")
  } finally {
    restoreEnv()
  }
})

// ---- 2. 每账号并发闸 ---------------------------------------------------------

test("并发闸：上限 2 时 6 个并发请求同时在飞不超过 2，且全部完成", async () => {
  tmpEnv({ RACCOON_CHAT_CONCURRENCY: "2" })
  try {
    let active = 0
    let peak = 0
    const run = (i) =>
      I.withAccountSlot("acct-c", async () => {
        active += 1
        peak = Math.max(peak, active)
        await new Promise((r) => setTimeout(r, 20))
        active -= 1
        return i
      })
    const out = await Promise.all([0, 1, 2, 3, 4, 5].map(run))
    assert.deepEqual(out, [0, 1, 2, 3, 4, 5], "排队不丢任务、顺序保持")
    assert.equal(peak, 2, "同时在飞不超过上限")
    assert.equal(I.slotStateOf("acct-c").active, 0, "全部释放后槽位清零")
  } finally {
    restoreEnv()
  }
})

test("并发闸：RACCOON_CHAT_CONCURRENCY=0 时不排队（退回 0.4.25 行为）", async () => {
  tmpEnv({ RACCOON_CHAT_CONCURRENCY: "0" })
  try {
    assert.equal(I.chatConcurrencyLimit(), 0)
    let active = 0
    let peak = 0
    await Promise.all(
      [0, 1, 2, 3].map(() =>
        I.withAccountSlot("acct-z", async () => {
          active += 1
          peak = Math.max(peak, active)
          await new Promise((r) => setTimeout(r, 10))
          active -= 1
        }),
      ),
    )
    assert.equal(peak, 4, "关闭后允许全部并发")
  } finally {
    restoreEnv()
  }
})

// ---- 3. 自适应 pacing --------------------------------------------------------

test("自适应 pacing：200113 一次基线翻倍，成功后逐级回落直到清零", () => {
  tmpEnv({ RACCOON_MIN_REQUEST_INTERVAL_MS: "0", RACCOON_PACE_ADAPT_START_MS: "100", RACCOON_PACE_ADAPT_MAX_MS: "400", RACCOON_PACE_OK_STREAK: "2" })
  try {
    assert.equal(I.paceBaseOf("acct-p"), 0)
    assert.equal(I.paceFeedback("acct-p", "limited"), 200, "第一次限流：起点 100ms 翻倍到 200ms")
    assert.equal(I.paceFeedback("acct-p", "limited"), 400, "再限流翻倍，到封顶 400ms")
    assert.equal(I.paceFeedback("acct-p", "limited"), 400, "封顶后不再涨")
    assert.equal(I.paceFeedback("acct-p", "ok"), 400, "成功次数不够不回落")
    assert.equal(I.paceFeedback("acct-p", "ok"), 320, "连成功 2 次按 0.8 回落")
    assert.equal(I.paceBaseOf("acct-p"), 320)
    for (let i = 0; i < 200 && I.paceBaseOf("acct-p") > 0; i += 1) I.paceFeedback("acct-p", "ok")
    assert.equal(I.paceBaseOf("acct-p"), 0, "回落到地板以下就清零")
  } finally {
    restoreEnv()
  }
})

test("自适应 pacing：基线真的作用到 pacingGate（关抖动，实测两次出网间隔）", async () => {
  tmpEnv({ RACCOON_MIN_REQUEST_INTERVAL_MS: "0", RACCOON_REQUEST_JITTER_MS: "0", RACCOON_PACE_ADAPT_START_MS: "60", RACCOON_PACE_ADAPT_MAX_MS: "60" })
  try {
    I.paceFeedback("acct-g", "limited")
    const t0 = Date.now()
    await I.pacingGate("acct-g")
    const t1 = Date.now()
    await I.pacingGate("acct-g")
    const t2 = Date.now()
    assert.ok(t1 - t0 < 40, `第一发不该等（实际 ${t1 - t0}ms）`)
    assert.ok(t2 - t1 >= 45, `第二发必须等自适应基线（实际 ${t2 - t1}ms）`)
  } finally {
    restoreEnv()
  }
})

test("自适应 pacing：RACCOON_PACE_ADAPT=0 时完全不学（保持固定间隔）", () => {
  tmpEnv({ RACCOON_PACE_ADAPT: "0" })
  try {
    assert.equal(I.paceFeedback("acct-off", "limited"), 0)
    assert.equal(I.paceBaseOf("acct-off"), 0)
  } finally {
    restoreEnv()
  }
})

// ---- 4. 每日请求预算 + 观测 --------------------------------------------------

test("每日预算：到量后本地 429（X-Magpie-Rate-Limit-Local=daily-budget）且不再出网", async () => {
  const dir = tmpEnv({ RACCOON_DAILY_BUDGET: "2" })
  const auth = { type: "oauth", access: fakeJwt("u-budget"), accountId: "acct-budget", expires: Date.now() + 3600_000 }
  const h = await chatLoader({ auth, chatFetch: async () => jsonRes({ id: "ok", choices: [] }) })
  try {
    const r1 = await h.loaded.fetch(chatReq(), { body: await chatReq().text() })
    assert.equal(r1.status, 200)
    const r2 = await h.loaded.fetch(chatReq(), { body: await chatReq().text() })
    assert.equal(r2.status, 200)
    const r3 = await h.loaded.fetch(chatReq(), { body: await chatReq().text() })
    assert.equal(r3.status, 429, "第 3 个请求（预算 2）必须被本地拦下")
    assert.equal(r3.headers.get("x-magpie-rate-limit-local"), "daily-budget")
    assert.ok(Number(r3.headers.get("retry-after")) >= 1, "Retry-After 指向北京时间次日零点")
    assert.equal(h.calls.length, 2, "被拦下的请求绝不发上游")

    const raw = JSON.parse(readFileSync(join(dir, "usage.json"), "utf8"))
    assert.equal(raw.requests, 2)
    assert.equal(raw.ok, 2)
    assert.equal(raw.blocked, 1, "本地拦截要计数（观测用）")
    assert.equal(Object.keys(raw.accounts).length, 1, "账号只留哈希")
    assert.equal(JSON.stringify(raw).includes("opaque"), false)
  } finally {
    h.restore()
    restoreEnv()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("观测：usageSummary 给出当日计数、预算剩余和重置时间", () => {
  tmpEnv({ RACCOON_DAILY_BUDGET: "10" })
  try {
    I.noteOutbound("acct-s")
    I.noteOutcome("ok", "acct-s")
    I.noteOutcome("limited", "acct-s")
    const sum = I.usageSummary()
    assert.equal(sum.requests, 1)
    assert.equal(sum.ok, 1)
    assert.equal(sum.limited, 1)
    assert.equal(sum.budget, 10)
    assert.equal(sum.budgetLeft, 9)
    assert.ok(sum.resetsInMs > 0 && sum.resetsInMs <= 24 * 3600_000)
    assert.match(sum.day, /^\d{4}-\d{2}-\d{2}$/)
  } finally {
    restoreEnv()
  }
})

// ---- 5. 不再发 X-RACCOON-Retry-Attempt ---------------------------------------

test("出网头不含 X-RACCOON-Retry-Attempt（重试只记本地，不外泄）", async () => {
  // [RA-26/D1] 计费 POST 的重发开关从 RACCOON_RETRY_MAX 独立为
  // RACCOON_POST_RETRY_MAX，且默认 0（不重发）。本用例的意图是验证「重发时
  // 出网头不带 retry 头」，因此显式把新开关打开来走重发路径。
  tmpEnv({ RACCOON_POST_RETRY_MAX: "2" })
  const auth = { type: "oauth", access: fakeJwt("u-hdr"), accountId: "acct-hdr", expires: Date.now() + 3600_000 }
  const h = await chatLoader({
    auth,
    chatFetch: async (input, init, n) => (n === 1 ? jsonRes({ error: { message: "busy" } }, 503) : jsonRes({ id: "ok", choices: [] })),
  })
  try {
    const r = await h.loaded.fetch(chatReq(), { body: await chatReq().text() })
    assert.equal(r.status, 200, "503 后重试成功")
    assert.equal(h.calls.length, 2, "确实重试了一次")
    for (const call of h.calls) {
      const names = [...call.headers.keys()].map((k) => k.toLowerCase())
      assert.equal(names.includes("x-raccoon-retry-attempt"), false, "任何一次出网都不能带重试头")
      assert.equal(names.includes("x-forwarded-for"), false, "入站头不外泄")
    }
  } finally {
    h.restore()
    restoreEnv()
  }
})

// ---- 6. 多凭据轮换 -----------------------------------------------------------

const seatFile = (path, seats) => writeFileSync(path, JSON.stringify(seats, null, 2))

test("多凭据轮换：主座位 200109 → 换到备用座位跑完，成功返回且两座位各记各的冷却", async () => {
  const dir = tmpEnv({ RACCOON_SEAT_ROTATION: "1" })
  const primary = fakeJwt("u-primary")
  const backup = fakeJwt("u-backup")
  seatFile(join(dir, "plugin-auth.json"), {
    raccoon: { type: "oauth", access: primary, expires: Date.now() + 3600_000, accountId: "acct-primary" },
    ["raccoon" + "#bkp001"]: { type: "oauth", access: backup, expires: Date.now() + 3600_000, accountId: "acct-backup" },
  })
  const auth = { type: "oauth", access: primary, accountId: "acct-primary", expires: Date.now() + 3600_000 }
  const h = await chatLoader({
    auth,
    chatFetch: async (input, init) => {
      const bearer = String(new Headers(init?.headers).get("authorization") ?? "")
      if (bearer.includes(primary)) return jsonRes({ code: 200109, message: "检测到异常调用，账号已临时限制使用" }, 429)
      return jsonRes({ id: "ok", choices: [{ message: { role: "assistant", content: "hi" } }] })
    },
  })
  try {
    const r = await h.loaded.fetch(chatReq(), { body: await chatReq().text() })
    assert.equal(r.status, 200, "换座位后应当成功，而不是把 200109 抛给宿主")
    assert.equal(h.calls.length, 2, "先主座位、再备用座位")
    assert.match(String(h.calls[1].headers.get("authorization")), new RegExp(backup.slice(0, 12)))
    assert.equal(I.holdReasonOf("acct-primary"), "restricted", "主座位按自己的账号键记 3h 暂停")
    assert.equal(I.holdReasonOf("acct-backup"), "", "备用座位不该被牵连")
    const sum = I.usageSummary()
    assert.equal(sum.rotated, 1)
    const raw = readFileSync(join(dir, "usage.json"), "utf8")
    assert.equal(raw.includes(primary), false, "统计文件绝不落令牌")
    assert.equal(raw.includes(backup), false)
    holdClear("acct-primary")
  } finally {
    h.restore()
    restoreEnv()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("多凭据轮换：备用座位过期或为空时不动（原来怎么失败还怎么失败）", async () => {
  const dir = tmpEnv({ RACCOON_SEAT_ROTATION: "1" })
  const primary = fakeJwt("u-p2")
  seatFile(join(dir, "plugin-auth.json"), {
    raccoon: { type: "oauth", access: primary, expires: Date.now() + 3600_000, accountId: "acct-p2" },
    ["raccoon" + "#old001"]: { type: "oauth", access: fakeJwt("u-old", Math.floor(Date.now() / 1000) + 30), expires: Date.now() + 60_000, accountId: "acct-old" },
  })
  const auth = { type: "oauth", access: primary, accountId: "acct-p2", expires: Date.now() + 3600_000 }
  const h = await chatLoader({
    auth,
    chatFetch: async () => jsonRes({ code: 200109, message: "账号已临时限制" }, 429),
  })
  try {
    const r = await h.loaded.fetch(chatReq(), { body: await chatReq().text() })
    assert.equal(r.status, 429)
    assert.match(await r.text(), /200109/, "没有可用备用座位时，按厂商原文返回")
    assert.equal(h.calls.length, 1, "不为已过期的座位多打一次")
    holdClear("acct-p2")
  } finally {
    h.restore()
    restoreEnv()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("多凭据轮换：RACCOON_SEAT_ROTATION=0 时连读都不读座位文件", () => {
  const dir = tmpEnv({ RACCOON_SEAT_ROTATION: "0" })
  try {
    assert.equal(I.seatRotationOn(), false)
    assert.equal(I.pickRotationSeat({ access: "x" }), null)
  } finally {
    restoreEnv()
    rmSync(dir, { recursive: true, force: true })
  }
})

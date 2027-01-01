// tests/audit-round34.test.mjs —— 厂商内容安全闸（400 Inappropriate input/output）行为回归。
// 全离线：临时统计/座位/冷却文件 + mock fetch，不打真网、不碰真实凭据。
//
// 症状（本机 2026-12-30 实测，见 .config/magpie/routing/2026-12-30.jsonl）：
//   `magpie provider test raccoon` ✓，但真实对话（长系统提示词）400
//   "Inappropriate input/output rejected for security reasons"，
//   同一对话换一个座位再发就过。旧实现把这条 400 当参数错误直接透传，宿主侧
//   表现为「测试通过、对话就失败」。
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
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
const fakeJwt = (uid, exp = Math.floor(Date.now() / 1000) + 20 * 24 * 3600) =>
  `eyJhbGciOiJIUzI1NiJ9.${b64({ sid: uid, exp, iat: exp - 1000, iss: "xiaohuanxiong.com/iam" })}.sig`

function tmpEnv(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rc34-"))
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

// 厂商真实形态：无业务码，message 是英文安全文案
const SAFETY_BODY = { error: { message: "Inappropriate input/output rejected for security reasons" } }
const safetyRes = () => new Response(JSON.stringify(SAFETY_BODY), { status: 400, headers: { "Content-Type": "application/json" } })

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

const seatFile = (path, seats) => writeFileSync(path, JSON.stringify(seats, null, 2))

// ---- 1. 识别层 ---------------------------------------------------------------

test("内容安全闸：英文/中文文案都识别，厂商业务码不抢判", () => {
  tmpEnv()
  try {
    assert.equal(I.safetyRejectedSaid(SAFETY_BODY, ""), true, "英文文案")
    assert.equal(I.safetyRejectedSaid(null, '{"message":"Inappropriate input/output rejected for security reasons"}'), true, "裸文本")
    assert.equal(I.safetyRejectedSaid({ message: "内容安全审核未通过，请调整输入" }, ""), true, "中文文案")
    assert.equal(I.safetyRejectedSaid({ code: 200109, message: "账号已临时限制" }, ""), false, "200109 是账号限制，不是内容闸")
    assert.equal(I.safetyRejectedSaid({ code: 100004, message: "param model unsupport" }, ""), false, "模型不支持不是内容闸")
    assert.equal(I.safetyRejectedSaid({ message: "Invalid API key" }, ""), false, "无关错误不误判")
  } finally {
    restoreEnv()
  }
})

// ---- 2. 换座位重发 -----------------------------------------------------------

test("内容安全闸：主座位 400 → 换另一个座位把这次对话跑完（不再把 400 交给宿主）", async () => {
  const dir = tmpEnv({ RACCOON_SEAT_ROTATION: "1" })
  const primary = fakeJwt("u-guard-pri")
  const backup = fakeJwt("u-guard-bak")
  seatFile(join(dir, "plugin-auth.json"), {
    raccoon: { type: "oauth", access: primary, expires: Date.now() + 3600_000, accountId: "acct-gp" },
    ["raccoon" + "#bkp034"]: { type: "oauth", access: backup, expires: Date.now() + 3600_000, accountId: "acct-gb" },
  })
  const auth = { type: "oauth", access: primary, accountId: "acct-gp", expires: Date.now() + 3600_000 }
  const h = await chatLoader({
    auth,
    chatFetch: async (input, init) => {
      const bearer = String(new Headers(init?.headers).get("authorization") ?? "")
      if (bearer.includes(primary)) return safetyRes()
      return jsonRes({ id: "ok", choices: [{ message: { role: "assistant", content: "hi" } }] })
    },
  })
  try {
    const r = await h.loaded.fetch(chatReq(), { body: await chatReq().text() })
    assert.equal(r.status, 200, "换座位后应当成功")
    assert.equal(h.calls.length, 2, "先主座位、再备用座位，各一次")
    assert.match(String(h.calls[1].headers.get("authorization")), new RegExp(backup.slice(0, 12)))
    assert.equal(I.holdReasonOf("acct-gp"), "", "内容闸不是账号限制：不写 3h 冷却")
    assert.equal(I.holdReasonOf("acct-gb"), "", "备用座位也不写冷却")
    const sum = I.usageSummary()
    assert.equal(sum.rejected, 1, "统计里记一次内容闸")
    assert.equal(sum.rotated, 1, "统计里记一次换座位")
    holdClear("acct-gp")
  } finally {
    h.restore()
    restoreEnv()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("内容安全闸：所有座位都被拒时，原样把厂商 400 交给宿主，绝不本地冷却", async () => {
  const dir = tmpEnv({ RACCOON_SEAT_ROTATION: "1" })
  const primary = fakeJwt("u-guard-p2")
  const backup = fakeJwt("u-guard-b2")
  seatFile(join(dir, "plugin-auth.json"), {
    raccoon: { type: "oauth", access: primary, expires: Date.now() + 3600_000, accountId: "acct-gp2" },
    ["raccoon" + "#bkp035"]: { type: "oauth", access: backup, expires: Date.now() + 3600_000, accountId: "acct-gb2" },
  })
  const auth = { type: "oauth", access: primary, accountId: "acct-gp2", expires: Date.now() + 3600_000 }
  const h = await chatLoader({ auth, chatFetch: async () => safetyRes() })
  try {
    const r = await h.loaded.fetch(chatReq(), { body: await chatReq().text() })
    assert.equal(r.status, 400)
    assert.match(await r.text(), /Inappropriate input\/output rejected for security reasons/, "厂商原文保留")
    assert.equal(h.calls.length, 2, "一次换座位后不再重试（不为同一条内容反复扣请求数）")
    assert.equal(I.holdReasonOf("acct-gp2"), "", "不写冷却")
    assert.equal(I.holdReasonOf("acct-gb2"), "", "不写冷却")
    holdClear("acct-gp2")
  } finally {
    h.restore()
    restoreEnv()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("内容安全闸：普通 400（模型不支持）不换座位、行为仍是原来的一次", async () => {
  const dir = tmpEnv({ RACCOON_SEAT_ROTATION: "1" })
  const primary = fakeJwt("u-guard-p3")
  const backup = fakeJwt("u-guard-b3")
  seatFile(join(dir, "plugin-auth.json"), {
    raccoon: { type: "oauth", access: primary, expires: Date.now() + 3600_000, accountId: "acct-gp3" },
    ["raccoon" + "#bkp036"]: { type: "oauth", access: backup, expires: Date.now() + 3600_000, accountId: "acct-gb3" },
  })
  const auth = { type: "oauth", access: primary, accountId: "acct-gp3", expires: Date.now() + 3600_000 }
  const h = await chatLoader({ auth, chatFetch: async () => jsonRes({ code: 100004, message: "param model unsupport" }, 400) })
  try {
    const r = await h.loaded.fetch(chatReq(), { body: await chatReq().text() })
    assert.equal(r.status, 400)
    assert.equal(h.calls.length, 1, "确定性 400 不浪费备用座位")
    assert.equal(I.usageSummary().rejected, 0, "不计内容闸")
    assert.equal(I.usageSummary().rotated, 0)
  } finally {
    h.restore()
    restoreEnv()
    rmSync(dir, { recursive: true, force: true })
  }
})

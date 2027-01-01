// tests/audit-round29.test.mjs —— 2026-12-11 第二十九轮全面自检（skill 评估后加固）。
// AR29-1/2 纯函数离线；AR29-3 用 mock fetch 做行为级对照（不打真网、不碰真凭据）。
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

function cleanEnv(extra = {}) {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  process.env.RACCOON_RETRY_BASE_MS = "10"
  process.env.RACCOON_RETRY_CAP_MS = "20"
  Object.assign(process.env, extra)
}
const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } })

test("AR29-1 输入守卫：beijingTodayKey 非法/越界不抛、restrictedSaid 非字符串不抛", async () => {
  const { _internal: I } = await import(url("index.mjs"))
  const today = I.beijingTodayKey()
  assert.equal(I.beijingTodayKey(NaN), today) // 旧代码抛 Invalid time value → 红
  assert.equal(I.beijingTodayKey(Infinity), today)
  assert.equal(I.beijingTodayKey(-Infinity), today)
  assert.equal(I.beijingTodayKey(8.64e15), today) // 越界 +8h 溢出 → 退回当前
  assert.equal(I.beijingTodayKey(0), "1970-01-01")
  assert.equal(I.beijingTodayKey(Date.UTC(2026, 11, 11, 16, 0, 0)), "2026-12-12")
  // restrictedSaid：text 非字符串旧代码 text.includes 抛 → 红
  assert.equal(I.restrictedSaid(null, null), false)
  assert.equal(I.restrictedSaid(null, undefined), false)
  assert.equal(I.restrictedSaid(null, 123), false)
  assert.equal(I.restrictedSaid(null, {}), false)
  assert.equal(I.restrictedSaid({ code: 200109 }, ""), true)
  assert.equal(I.restrictedSaid(null, "[200109]"), true)
  assert.equal(I.restrictedSaid(null, "ok"), false)
})

test("AR29-2 canonical BigInt 守卫：dedupeMessages 不崩且保持单射", async () => {
  const { dedupeMessages } = await import(url("src/body-slim.mjs"))
  // 旧 canonical 对 BigInt 调 JSON.stringify 抛 → dedupeMessages 崩 → 红
  const distinct = [{ role: "user", content: "a", big: 1n }, { role: "user", content: "b", big: 2n }]
  assert.equal(dedupeMessages(distinct).length, 2, "不同 BigInt 不碰撞、不合并")
  const dup = [{ role: "user", content: "a", big: 1n }, { role: "user", content: "a", big: 1n }]
  assert.equal(dedupeMessages(dup).length, 1, "相邻全等（含 BigInt）仍折叠")
})

test("AR29-3 POST 网层重试收紧：网层默认 0 次重发，显式 RACCOON_POST_RETRY_MAX>0 才恢复 1 次", async () => {
  cleanEnv()
  const R = await import(url("resilience.mjs"))
  assert.equal(R.netRetryMax(), 1) // 旧代码无此导出 → 红
  process.env.RACCOON_NET_RETRY_MAX = "0"
  assert.equal(R.netRetryMax(), 0)
  process.env.RACCOON_NET_RETRY_MAX = "2"
  assert.equal(R.netRetryMax(), 2)
  delete process.env.RACCOON_NET_RETRY_MAX

  const { RaccoonAuthPlugin } = await import(url("index.mjs"))
  const plugin = await RaccoonAuthPlugin({ client: { auth: { set: async () => {} } }, magpie: {} })
  const AUTH = { type: "oauth", access: "tok", refresh: "", expires: Date.now() + 3600_000, accountId: "acct-r29-" + Date.now() }
  const loaded = await plugin.auth.loader(async () => AUTH)
  const CATALOG = { data: { categories: [{ models: [{ name: "sn-x", display_name: "sn-x", tags: [] }] }] } }
  const real = globalThis.fetch
  let chatCalls = 0
  globalThis.fetch = async (input) => {
    const u = String(input?.url ?? input)
    if (u.includes("/model_catalog")) return jsonRes(CATALOG)
    if (u.includes("/chat/completions")) { chatCalls += 1; throw new Error("ECONNRESET") }
    return jsonRes({})
  }
  try {
    await assert.rejects(() => loaded.fetch("https://xiaohuanxiong.com/api/web/llm/v2/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "sn-x", messages: [{ role: "user", content: "hi" }], stream: false }),
    }))
    assert.equal(chatCalls, 1, "D1：计费 POST 网层错误默认一次都不重发，避免 ECONNRESET 后双计费")
    process.env.RACCOON_POST_RETRY_MAX = "1"
    chatCalls = 0
    await assert.rejects(() => loaded.fetch("https://xiaohuanxiong.com/api/web/llm/v2/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "sn-x", messages: [{ role: "user", content: "hi" }], stream: false }),
    }))
    assert.equal(chatCalls, 2, "显式开启后恢复 1+1=2 次")
  } finally {
    delete process.env.RACCOON_POST_RETRY_MAX
    globalThis.fetch = real
  }
})

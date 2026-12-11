// tests/audit-round11.test.mjs —— 第十一轮全面自检。
// AG1–AG3：401 之后的 signIn 判定必须是「只有终局失败才 expired」。
//   chat 链路原来只要「401 且本轮没续期成功」就标 expired——续期本身撞 429/5xx/断网
//   也被算成账号失效，有效凭据的用户被踢去重新登录（且宿主标 expired 后停止续期）。
//   auth.refresh / loader 头部 / usage 三处早已按 skill A5/A6 区分，chat 链路是唯一漏点。
// AG4：领取提示四语言一致（0.3.9 只补了中文的滑块验证步骤）。
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { rmSync } from "node:fs"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

const STATE_DIR = join(tmpdir(), `rc-r11-state-${process.pid}`)
after(() => rmSync(STATE_DIR, { recursive: true, force: true }))

function cleanEnv() {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  process.env.RACCOON_RETRY_MAX = "0"
  process.env.RACCOON_TOP_BALANCE_FILE = join(STATE_DIR, "top-balance.json")
}

const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } })

// 跑一次 loader 请求，返回宿主读到的 signIn 头
async function signInHeaderFor({ refreshStatus, refreshToken = "rt-1" }) {
  const { RaccoonAuthPlugin } = await import(url("index.mjs"))
  const plugin = await RaccoonAuthPlugin({ client: { auth: { set: async () => {} } }, magpie: {} })
  const auth = {
    type: "oauth",
    access: "tok-1",
    refresh: refreshToken,
    expires: Date.now() + 3600_000,
    accountId: "acct-11",
    uid: "u-11",
  }
  const loader = await plugin.auth.loader(async () => auth)
  const real = globalThis.fetch
  globalThis.fetch = async (input) => {
    const u = String(input)
    if (u.includes("/refresh")) return jsonRes({ code: 500, message: "refresh upstream busy" }, refreshStatus)
    if (u.includes("/chat/completions")) return jsonRes({ error: { message: "unauthorized" } }, 401)
    return jsonRes({}, 404)
  }
  try {
    const res = await loader.fetch("https://upstream.example/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "sn-glm-5-3-flash", messages: [{ role: "user", content: "hi" }], stream: false }),
    })
    return { signIn: res.headers.get("X-Magpie-Sign-In"), status: res.status }
  } finally {
    globalThis.fetch = real
  }
}

test("AG1：401 后刷新撞 5xx（瞬态）→ kept，不踢登录", async () => {
  cleanEnv()
  const r = await signInHeaderFor({ refreshStatus: 500 })
  assert.equal(r.status, 401)
  assert.equal(r.signIn, "kept", "续期的瞬态失败不得标 expired")
})

test("AG2：401 后刷新撞 429（限流）→ kept", async () => {
  cleanEnv()
  const r = await signInHeaderFor({ refreshStatus: 429 })
  assert.equal(r.signIn, "kept")
})

test("AG3：401 后刷新被厂商拒（401，终局）→ expired", async () => {
  cleanEnv()
  const r = await signInHeaderFor({ refreshStatus: 401 })
  assert.equal(r.signIn, "expired", "refresh_token 真失效要如实标 expired")
})

test("AG4：401 且根本没有 refresh_token → expired", async () => {
  cleanEnv()
  const r = await signInHeaderFor({ refreshStatus: 500, refreshToken: "" })
  assert.equal(r.signIn, "expired")
})

test("AG5：领取提示四语言都带「验证」步骤（0.3.9 只补了中文）", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  const msgs = _internal.CLAIM_OPENED?.messages ?? {}
  const zh = msgs["zh"] ?? ""
  assert.match(zh, /滑块安全验证/)
  for (const [loc, text] of Object.entries(msgs)) {
    if (loc === "zh") continue
    assert.match(String(text), /验证|驗證|認証|Prüfung/, `${loc} 缺少验证步骤说明`)
    assert.match(String(text), /work|资源用量|积分明细|Tagespunkte/, `${loc} 缺少领取入口`)
  }
})

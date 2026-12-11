// tests/audit-round12.test.mjs —— 第十二轮全面自检。
// AH1–AH3：scripts/check.mjs 的扫描清单原来手抄 PROD（假绿：files 里登记的新模块
//   含本机路径+JWT 也照样 CHECK PASS）。现在由 files 推导，且函数可被测试直接断言。
// AH4–AH5：每日领取提示别说空话——厂商 setting_info 报 claimable 时要把「今天几分待领」
//   和「服务端强制滑块、插件不能代过」说清（第十二轮实测 claim 不带真实验证令牌
//   一律 400 1000201）。
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { rmSync } from "node:fs"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

const STATE_DIR = join(tmpdir(), `rc-r12-state-${process.pid}`)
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

test("AH1：自检清单由 package.json.files 推导，不再手抄", async () => {
  const { scanTargets } = await import(url("scripts/check.mjs"))
  const pkg = { files: ["index.mjs", "src/body-slim.mjs", "README.md", "opencode.mjs"] }
  const targets = scanTargets(pkg)
  for (const f of pkg.files) assert.ok(targets.includes(f), `${f} 必须在扫描清单里`)
  assert.ok(targets.includes("scripts/check.mjs"), "自检脚本自身也要扫")
  // 换成另一个 files 也要跟着变：证明不是硬编码
  const other = scanTargets({ files: ["a.mjs", "b.js", "c.cjs", "d.json", "e.md"] })
  assert.deepEqual(other.sort(), ["a.mjs", "b.js", "c.cjs", "d.json", "e.md", "scripts/check.mjs"].sort())
})

test("AH2：泄漏判据认得盘符路径与 JWT 形状，也放过干净文本", async () => {
  const { leaksOf } = await import(url("scripts/check.mjs"))
  const drivePath = "C:" + "\\" + "Users" + "/someone/.config/magpie/plugin-auth.json"
  const jwtShape = "eyJ" + "hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9" + "." + "eyJzdWIiOiIxMjM0NTY3ODkwIn0" + "." + "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"
  assert.deepEqual(leaksOf(`const p = "${drivePath}"`), ["本机路径"])
  assert.deepEqual(leaksOf(`const t = "${jwtShape}"`), ["真 JWT"])
  assert.deepEqual(leaksOf('const p = "%USERPROFILE%/.config/magpie"'), [])
  assert.deepEqual(leaksOf("export const x = 1"), [])
})

test("AH3：相对 import 解析给「files 覆盖」断言用，且不误判 new URL", async () => {
  const { relativeImports } = await import(url("scripts/check.mjs"))
  assert.deepEqual(relativeImports('import { a } from "./resilience.mjs"', "index.mjs"), ["resilience.mjs"])
  assert.deepEqual(relativeImports('import { s } from "./src/body-slim.mjs"', "index.mjs"), ["src/body-slim.mjs"])
  assert.deepEqual(relativeImports('import * as v1 from "./opencode.mjs"', "opencode2.mjs"), ["opencode.mjs"])
  // 动态 import() 也算
  assert.deepEqual(relativeImports('const m = await import("./x/y.mjs")', "index.mjs"), ["x/y.mjs"])
  // new URL("./package.json", import.meta.url) 不是 import，不该被算
  assert.deepEqual(relativeImports('readFileSync(new URL("./package.json", import.meta.url))', "opencode2.mjs"), [])
})

test("AH4：领取提示带今日分数、时限与「服务端强制验证」的原因", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  const withPoints = _internal.claimHint(300)
  assert.match(withPoints, /今日 300 分/)
  assert.match(withPoints, /滑块/)
  assert.match(withPoints, /1000201/)
  assert.match(withPoints, /24:00/)
  assert.match(withPoints, /xiaohuanxiong\.com\/work\/home/)
  const noPoints = _internal.claimHint(0)
  assert.doesNotMatch(noPoints, /今日 \d+ 分/, "厂商没报点数就不编一个")
  assert.match(noPoints, /滑块/)
})

test("AH5：setting_info 报 claimable 时 checkin 报「今日 N 分待领」而不是空泛的验证码", async () => {
  cleanEnv()
  const { RaccoonAuthPlugin } = await import(url("index.mjs"))
  const plugin = await RaccoonAuthPlugin({ client: { auth: { set: async () => {} } }, magpie: {} })
  const auth = { type: "oauth", access: "tok-12", uid: "u-12", accountId: "acct-12", expires: Date.now() + 3600_000, onboardingSettled: true }
  const real = globalThis.fetch
  globalThis.fetch = async (input) => {
    const u = String(input)
    if (u.includes("/setting_info")) return jsonRes({ code: 0, data: { daily_point_claim: { enabled: true, status: "claimable", points: 300 } } })
    if (u.includes("/bills")) return jsonRes({ code: 0, data: { items: [] } })
    return jsonRes({ code: 0, data: {} })
  }
  try {
    const r = await plugin.auth.checkin(async () => auth)
    assert.equal(r.outcome, "captcha")
    assert.match(r.message, /今日 300 分/, `message=${r.message}`)
    assert.match(r.message, /滑块/)
  } finally {
    globalThis.fetch = real
  }
})

test("AH6：claimable 判定只认 enabled===true 且 status 合法，分数透传", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  assert.deepEqual(_internal.dailyClaimInfo({ daily_point_claim: { enabled: true, status: "claimable", points: 300 } }), { status: "claimable", points: 300 })
  assert.deepEqual(_internal.dailyClaimInfo({ daily_point_claim: { enabled: true, status: "claimed", points: "300" } }), { status: "claimed", points: 300 })
  assert.deepEqual(_internal.dailyClaimInfo({ daily_point_claim: { enabled: false, status: "claimable", points: 300 } }), { status: "", points: 0 })
  assert.deepEqual(_internal.dailyClaimInfo({ daily_point_claim: { enabled: true, status: "weird" } }), { status: "", points: 0 })
  assert.deepEqual(_internal.dailyClaimInfo(null), { status: "", points: 0 })
  assert.deepEqual(_internal.dailyClaimInfo({ daily_point_claim: { enabled: true, status: "claimable", points: -5 } }), { status: "claimable", points: 0 })
})

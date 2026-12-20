// tests/audit-round8.test.mjs —— 2026-12-11 第八轮全面自检发现的缺陷回归。
// 全部离线：只 stub 全局 fetch，不打真网、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

function cleanEnv() {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
}

const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } })

const items = (n, tag) => Array.from({ length: n }, (_, i) => ({ bill_id: `${tag}${i}`, points: 1, biz_type: "daily_grant", created_at: "2026-12-11T00:00:00+08:00" }))

async function internalOf() {
  const { _internal } = await import(url("index.mjs"))
  return _internal
}

// v2 挂 + v1-income 挂，v1 全量页按 limit 兜底，由升级页补全
function billsFetch({ full1000, page5000 }) {
  return async (input) => {
    const u = String(input)
    if (u.includes("/points/v2/bills")) return jsonRes({ code: 1, message: "v2 down" }, 500)
    if (u.includes("type=income")) return jsonRes({ code: 1, message: "forbidden" }, 403)
    if (u.includes("paging.limit=1000")) return jsonRes({ code: 0, data: { items: items(full1000, "k") } })
    if (u.includes("paging.limit=5000")) return page5000()
    return jsonRes({}, 404)
  }
}

test("AD1：v1 升级页(5000)失败不再丢掉已拿到的 1000 条", async () => {
  cleanEnv()
  const { allBills } = await internalOf()
  const real = globalThis.fetch
  globalThis.fetch = billsFetch({ full1000: 1000, page5000: () => jsonRes({ code: 1, message: "boom" }, 500) })
  try {
    const out = await allBills("tok")
    assert.equal(out.items.length, 1000, "部分数据好过没有数据")
    assert.equal(out.items[0].bill_id, "k0")
  } finally {
    globalThis.fetch = real
  }
})

test("AD2：升级页成功仍取更大页（1500 条）", async () => {
  cleanEnv()
  const { allBills } = await internalOf()
  const real = globalThis.fetch
  globalThis.fetch = billsFetch({ full1000: 1000, page5000: () => jsonRes({ code: 0, data: { items: items(1500, "m") } }) })
  try {
    const out = await allBills("tok")
    assert.equal(out.items.length, 1500)
  } finally {
    globalThis.fetch = real
  }
})

test("AD3：升级页 401 expired 仍直穿，不被当普通失败吞掉", async () => {
  cleanEnv()
  const { allBills } = await internalOf()
  const real = globalThis.fetch
  globalThis.fetch = billsFetch({ full1000: 1000, page5000: () => jsonRes({ code: 200001, message: "登录态已过期" }, 401) })
  try {
    await assert.rejects(() => allBills("tok"), (e) => e.signIn === "expired")
  } finally {
    globalThis.fetch = real
  }
})

test("AD4：首登奖励厂商没报点数不再编造 3000（G3 只认流水）", async () => {
  cleanEnv()
  const { claimDesktopOnboardingGrant } = await internalOf()
  const real = globalThis.fetch
  try {
    globalThis.fetch = async () => jsonRes({ code: 0, data: { granted: true, popup: {} } })
    assert.deepEqual(await claimDesktopOnboardingGrant("tok"), { points: 0, settled: true })
    globalThis.fetch = async () => jsonRes({ code: 0, data: { granted: true, popup: { points: 1234 } } })
    assert.deepEqual(await claimDesktopOnboardingGrant("tok"), { points: 1234, settled: true })
    globalThis.fetch = async () => jsonRes({ code: 0, data: { granted: true, popup: { points: "abc" } } })
    assert.deepEqual(await claimDesktopOnboardingGrant("tok"), { points: 0, settled: true })
    globalThis.fetch = async () => jsonRes({ code: 0, data: { granted: false } })
    assert.deepEqual(await claimDesktopOnboardingGrant("tok"), { points: 0, settled: true })
  } finally {
    globalThis.fetch = real
  }
})

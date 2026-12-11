// tests/audit-round10.test.mjs —— 第十轮全面自检：topBalance 共享状态与「最高余额只能往上走」。
// 陷阱 #90：同进程两份模块（网关对话 / GUI 模型测试）各持一份模块级 Map 时，
// 后读到较小缓存的一方会把磁盘上的更高 top 写低，花费用量随即读小（plugins #1030 同类）。
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { rmSync, readFileSync, writeFileSync, mkdirSync } from "node:fs"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

const STATE_DIR = join(tmpdir(), `rc-r10-state-${process.pid}`)
const TOP_FILE = join(STATE_DIR, "top-balance.json")
after(() => rmSync(STATE_DIR, { recursive: true, force: true }))

function cleanEnv() {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  process.env.RACCOON_TOP_BALANCE_FILE = TOP_FILE
}

const readTop = (account) => JSON.parse(readFileSync(TOP_FILE, "utf8"))[account]
const seed = (account, grants, top) => {
  mkdirSync(STATE_DIR, { recursive: true })
  rmSync(TOP_FILE, { force: true })
  writeFileSync(TOP_FILE, JSON.stringify({ [account]: { grants, top } }))
}

test("AF1：topBalance 挂在 globalThis —— 两份模块实例共用同一份（陷阱 #90）", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  assert.equal(_internal.topBalance, globalThis.__magpieRaccoonTop)
  assert.ok(_internal.topBalance instanceof Map)
  // 其它共享态同款：确认这条约定在本文件里是通则而非个例
  for (const k of ["__magpieRaccoonPhone", "__magpieRaccoonRenew", "__magpieRaccoonCatalog", "__magpieRaccoonUsage", "__magpieRaccoonClaim"]) {
    assert.ok(globalThis[k] !== undefined, `${k} 应挂在 globalThis`)
  }
})

test("AF2：saveTop 同一组发放内不会把更高的 top 写低", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  seed("acct-a", "grants-1", 10000)
  _internal.saveTop("acct-a", "grants-1", 9950)
  assert.equal(readTop("acct-a").top, 10000, "更小的 top 不得覆盖磁盘上的更高值")
  _internal.saveTop("acct-a", "grants-1", 10100)
  assert.equal(readTop("acct-a").top, 10100, "更高的 top 正常写入")
})

test("AF3：发放集合变化后重新起算（不被旧 top 顶住）", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  seed("acct-b", "grants-old", 10000)
  _internal.saveTop("acct-b", "grants-new", 300)
  assert.deepEqual(readTop("acct-b"), { grants: "grants-new", top: 300 })
})

test("AF4：savedTop 只认同一组发放，跨组返回 0", async () => {
  cleanEnv()
  const { _internal } = await import(url("index.mjs"))
  seed("acct-c", "g1", 5000)
  assert.equal(_internal.savedTop("acct-c", "g1"), 5000)
  assert.equal(_internal.savedTop("acct-c", "g2"), 0)
  assert.equal(_internal.savedTop("acct-unknown", "g1"), 0)
})

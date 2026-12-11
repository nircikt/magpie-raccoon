// tests/audit-round18.test.mjs —— 2026-12-11 第十八轮全面自检发现的缺陷回归。
// 全部离线：不打真网、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

test("AR18-1 evictPhoneCache：上限真正执行，不全清、不丢最新", async () => {
  const { _internal } = await import(url("index.mjs"))
  const evict = _internal.evictPhoneCache
  const now = Date.now()
  const CAP = 8
  const TTL = 6 * 3600_000

  // 低于上限：不动
  const small = new Map([["a", { at: now, phone: "1" }]])
  evict(small, CAP, TTL, now)
  assert.equal(small.size, 1)

  // 全新鲜且达到上限：淘汰最旧，保住最新，绝不全清
  // （旧实现：cap→2×cap 之间什么都不做，到 2×cap 整体 clear）
  const fresh = new Map()
  for (let i = 0; i < CAP; i++) fresh.set("t" + i, { at: now - (CAP - i) * 1000, phone: String(i) })
  evict(fresh, CAP, TTL, now)
  assert.ok(fresh.size < CAP, `淘汰后必须低于上限，实际 ${fresh.size}`)
  assert.ok(fresh.has("t" + (CAP - 1)), "最新条目必须保留")
  assert.ok(!fresh.has("t0"), "最旧条目应被淘汰")

  // 过期项优先清扫：清完低于上限就不再动新鲜项
  const mixed = new Map()
  for (let i = 0; i < CAP; i++) mixed.set("t" + i, { at: now - TTL - 1000, phone: String(i) })
  mixed.set("new", { at: now, phone: "n" })
  evict(mixed, CAP, TTL, now)
  assert.equal(mixed.size, 1)
  assert.ok(mixed.has("new"))
})

test("AR18-2 claimWaitsToday：内存缓存不是今天时重读磁盘（跨宿主进程可见）", async () => {
  const { _internal } = await import(url("index.mjs"))
  const dir = mkdtempSync(join(tmpdir(), "rc-r18-test-"))
  const prev = process.env.RACCOON_TOP_BALANCE_FILE
  process.env.RACCOON_TOP_BALANCE_FILE = join(dir, "top.json")
  const waitFile = join(dir, "raccoon-daily-claim.json")
  const account = "acct-r18"
  const today = _internal.beijingTodayKey()
  try {
    // 模拟本进程早已缓存「无待领」，另一宿主进程随后把今日待领写进磁盘
    _internal.claimWaiting.set(account, "")
    writeFileSync(waitFile, JSON.stringify({ [account]: today }))
    assert.equal(_internal.claimWaitsToday(account), true, "磁盘上的今日待领必须可见")

    // 磁盘清掉后也要跟着消失（不能把今天钉死在内存里）
    _internal.claimWaiting.set(account, today)
    writeFileSync(waitFile, JSON.stringify({}))
    assert.equal(_internal.claimWaitsToday(account), false)

    // setClaimWait 写入后本进程立刻可见
    _internal.setClaimWait(account, today)
    assert.equal(_internal.claimWaitsToday(account), true)
    _internal.setClaimWait(account, "")
    assert.equal(_internal.claimWaitsToday(account), false)
  } finally {
    _internal.claimWaiting.delete(account)
    if (prev === undefined) delete process.env.RACCOON_TOP_BALANCE_FILE
    else process.env.RACCOON_TOP_BALANCE_FILE = prev
    rmSync(dir, { recursive: true, force: true })
  }
})
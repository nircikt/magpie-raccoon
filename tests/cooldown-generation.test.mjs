// tests/cooldown-generation.test.mjs —— 冷却落盘的跨进程 at 代际回归。
// 全部离线：临时文件 + 直接写盘模拟另一进程；不打真网、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync, statSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createHash } from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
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

const savedEnv = {}
for (const [k, v] of Object.entries(process.env)) if (k.startsWith("RACCOON_")) savedEnv[k] = v

function setup(extra = {}) {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  Object.assign(process.env, extra)
  const dir = mkdtempSync(join(tmpdir(), "raccoon-gen-"))
  const file = join(dir, "cooldowns.json")
  process.env.RACCOON_COOLDOWN_FILE = file
  __resetResilienceState()
  return {
    file,
    cleanup() {
      __resetResilienceState()
      delete process.env.RACCOON_COOLDOWN_FILE
      rmSync(dir, { recursive: true, force: true })
      for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
      for (const [k, v] of Object.entries(savedEnv)) process.env[k] = v
    },
  }
}

function keyOf(a) { return "acct:" + createHash("sha256").update(a).digest("hex").slice(0, 16) }
function readDisk(file) {
  try { return JSON.parse(readFileSync(file, "utf8")) } catch { return {} }
}
function writeDisk(file, obj) { writeFileSync(file, JSON.stringify(obj)) }
function holdsOf(file) { return readDisk(file).holds ?? {} }
function tombsOf(file) { return readDisk(file).tombstones ?? {} }
function bucketsOf(file) { return readDisk(file).buckets ?? {} }
function bucketTombsOf(file) { return readDisk(file).bucketTombs ?? {} }

test("holdClear 只清 hold，breaker 在本进程与重载后都保留", () => {
  const c = setup({ RACCOON_RISK_THRESHOLD: "1", RACCOON_RISK_COOLDOWN_MS: "60000" })
  try {
    const acct = "acct-hold-clear-breaker"
    const k = keyOf(acct)
    breakerRecord(acct)
    holdAccount(acct, 60000, "billing")
    assert.equal(holdReasonOf(acct), "billing")
    holdClear(acct)
    assert.equal(holdReasonOf(acct), "")
    const chk = breakerCheck(acct)
    assert.equal(chk.allowed, false)
    assert.equal(chk.reason, "breaker")
    const disk = readDisk(c.file)
    assert.equal(disk.holds[k], undefined)
    assert.ok(disk.buckets[k], "holdClear 不得删 breaker 桶")
    assert.ok(disk.tombstones[k], "holdClear 必须写 hold 墓碑")
    __resetResilienceState()
    assert.equal(holdReasonOf(acct), "")
    assert.equal(breakerCheck(acct).reason, "breaker")
  } finally { c.cleanup() }
})

test("新 hold 的 at 大于旧墓碑，旧墓碑不删新 hold", () => {
  const c = setup()
  try {
    const acct = "acct-new-hold"
    const k = keyOf(acct)
    const tombAt = Date.now()
    writeDisk(c.file, { v: 1, buckets: {}, holds: {}, tombstones: { [k]: tombAt }, bucketTombs: {} })
    holdAccount(acct, 60000, "billing")
    const d = readDisk(c.file)
    assert.ok(d.holds[k], "新 hold 必须落盘")
    assert.ok(d.holds[k].at > tombAt, `新 at=${d.holds[k].at} 必须 > 墓碑 ${tombAt}`)
    assert.equal(d.tombstones[k], undefined, "新 hold 必须作废旧墓碑")
    assert.equal(holdReasonOf(acct), "billing")
    // 持有旧墓碑的进程再触发保存，也不得删掉较新的 hold
    holdAccount("acct-trigger", 60000, "billing")
    assert.ok(holdsOf(c.file)[k], "旧墓碑不得在后续保存中删掉新 hold")
  } finally { c.cleanup() }
})

test("另一进程的新 hold 可见于持有旧墓碑的进程；外部墓碑仍在也不压制 at 更大的 hold", () => {
  const c = setup()
  try {
    const acct = "acct-cross-hold"
    const k = keyOf(acct)
    holdAccount(acct, 60000, "billing")
    holdClear(acct) // 本进程保留墓碑
    const tombAt = tombsOf(c.file)[k]
    assert.ok(tombAt)
    // 模拟另一进程：写入 at 更新的 hold，但故意保留旧墓碑
    const disk = readDisk(c.file)
    disk.holds[k] = { until: Date.now() + 120_000, reason: "billing", at: tombAt + 1 }
    writeDisk(c.file, disk)
    assert.equal(holdReasonOf(acct), "billing", "at 更大的 hold 必须穿过旧墓碑可见")
    holdAccount("acct-cross-trigger", 60000, "billing")
    const after = readDisk(c.file)
    assert.ok(after.holds[k], "旧墓碑不得删掉另一进程的新 hold")
    assert.equal(after.tombstones[k], undefined, "新 hold 应清掉被压制墓碑")
  } finally { c.cleanup() }
})

test("真实子进程写入的新 hold 不被父进程旧墓碑覆盖", () => {
  const c = setup()
  try {
    const acct = "acct-child-hold"
    const k = keyOf(acct)
    holdAccount(acct, 60000, "billing")
    holdClear(acct)
    const childScript = [
      "const m = await import(process.env.PROBE_MOD)",
      "m.__resetResilienceState()",
      "m.holdAccount(process.env.PROBE_ACCT, 120000, 'billing')",
      "console.log(m.holdReasonOf(process.env.PROBE_ACCT))",
    ].join("\n")
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", childScript], {
      env: { ...process.env, PROBE_MOD: new URL("../resilience.mjs", import.meta.url).href, PROBE_ACCT: acct },
      encoding: "utf8",
    })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout.trim(), "billing")
    assert.equal(holdReasonOf(acct), "billing", "父进程必须看到子进程的 hold")
    holdAccount("acct-parent-trigger", 60000, "billing")
    assert.ok(holdsOf(c.file)[k], "父进程旧墓碑不得删掉子进程新 hold")
  } finally { c.cleanup() }
})

test("较新的短 hold 覆盖较旧的长 hold，不按 until 复活旧快照", () => {
  const c = setup()
  try {
    const acct = "acct-long-short"
    const k = keyOf(acct)
    holdAccount(acct, 600_000, "billing")
    const oldAt = holdsOf(c.file)[k].at
    writeDisk(c.file, {
      v: 1,
      buckets: {},
      holds: { [k]: { until: Date.now() + 60_000, reason: "restricted", at: oldAt + 10 } },
      tombstones: {},
      bucketTombs: {},
    })
    assert.equal(holdReasonOf(acct), "restricted")
    const retry = breakerCheck(acct).retryAfterMs
    assert.ok(retry <= 61_000, `应采用较新的短 hold，实际 ${retry}ms`)
    holdAccount("acct-long-trigger", 60000, "billing")
    const d = holdsOf(c.file)[k]
    assert.equal(d.reason, "restricted")
    assert.ok(d.until <= Date.now() + 65_000, "旧长 hold 不得复活")
  } finally { c.cleanup() }
})

test("holdClear / breakerReset 先读盘：清空磁盘态且不跨类误清", () => {
  const c = setup({ RACCOON_RISK_THRESHOLD: "1", RACCOON_RISK_COOLDOWN_MS: "60000" })
  try {
    const acct = "acct-disk-only"
    const k = keyOf(acct)
    const now = Date.now()
    writeDisk(c.file, {
      v: 1,
      buckets: { [k]: { fails: 1, opens: 1, openUntil: now + 60_000, at: now } },
      holds: { [k]: { until: now + 60_000, reason: "billing", at: now } },
      tombstones: {},
      bucketTombs: {},
    })
    holdClear(acct)
    let d = readDisk(c.file)
    assert.equal(d.holds[k], undefined, "disk-only hold 也必须被清")
    assert.ok(d.buckets[k], "holdClear 不得清 breaker")
    assert.ok(d.tombstones[k])
    assert.equal(d.bucketTombs[k], undefined)
    breakerReset(acct)
    d = readDisk(c.file)
    assert.equal(d.buckets[k], undefined, "breakerReset 必须清 disk-only breaker")
    assert.equal(d.holds[k], undefined)
    assert.ok(d.tombstones[k])
    assert.ok(d.bucketTombs[k])
  } finally { c.cleanup() }
})

test("新 breaker 的 at 大于旧 bucket 墓碑", () => {
  const c = setup({ RACCOON_RISK_THRESHOLD: "1", RACCOON_RISK_COOLDOWN_MS: "60000" })
  try {
    const acct = "acct-bucket-gen"
    const k = keyOf(acct)
    const tombAt = Date.now()
    writeDisk(c.file, { v: 1, buckets: {}, holds: {}, tombstones: {}, bucketTombs: { [k]: tombAt } })
    breakerRecord(acct)
    const d = readDisk(c.file)
    assert.ok(d.buckets[k], "新 breaker 必须穿过旧墓碑落盘")
    assert.ok(d.buckets[k].at > tombAt, `新 at=${d.buckets[k].at} 必须 > 墓碑 ${tombAt}`)
    assert.equal(d.bucketTombs[k], undefined)
    assert.equal(breakerCheck(acct).reason, "breaker")
  } finally { c.cleanup() }
})

test("breakerReset 只清 breaker，不误清仍有效的 hold", () => {
  const c = setup({ RACCOON_RISK_THRESHOLD: "1", RACCOON_RISK_COOLDOWN_MS: "60000" })
  try {
    const acct = "acct-reset-keeps-hold"
    const k = keyOf(acct)
    breakerRecord(acct)
    holdAccount(acct, 600_000, "restricted")
    assert.equal(breakerCheck(acct).allowed, false)
    breakerReset(acct)
    assert.equal(breakerCheck(acct).allowed, false, "hold 仍在，必须继续拦截")
    assert.equal(breakerCheck(acct).reason, "restricted")
    assert.ok(holdsOf(c.file)[k], "breakerReset 不得删除 hold")
    assert.equal(bucketsOf(c.file)[k], undefined)
  } finally { c.cleanup() }
})

test("短 billing hold 不改写更长的 restricted hold 原因", () => {
  const c = setup()
  try {
    const acct = "acct-hold-severity"
    const k = keyOf(acct)
    holdAccount(acct, 3 * 3600_000, "restricted")
    holdAccount(acct, 5 * 60_000, "billing")
    const held = holdsOf(c.file)[k]
    assert.equal(held.reason, "restricted", "短 billing 不能把 3h 限制降级")
    assert.ok(held.until > Date.now() + 2 * 3600_000, "原 3h until 必须保留")
    holdClear(acct)
    holdAccount(acct, 5 * 60_000, "billing")
    holdAccount(acct, 3 * 3600_000, "restricted")
    assert.equal(holdsOf(c.file)[k].reason, "restricted", "更长的新限制应升级原因")
  } finally { c.cleanup() }
})

test("冷却文件指向不可写目标时只保留内存态，不打断正常请求", () => {
  const c = setup({ RACCOON_RISK_THRESHOLD: "1", RACCOON_RISK_COOLDOWN_MS: "60000" })
  try {
    rmSync(c.file, { force: true })
    mkdirSync(c.file)
    const parent = dirname(c.file)
    const before = readdirSync(parent).length
    assert.doesNotThrow(() => breakerRecord("acct-unwritable"))
    assert.doesNotThrow(() => holdAccount("acct-unwritable", 60_000, "billing"))
    assert.equal(breakerCheck("acct-unwritable").allowed, false, "内存态仍应生效")
    assert.equal(holdReasonOf("acct-unwritable"), "billing")
    assert.equal(readdirSync(parent).length, before, "失败不得留下 .tmp 垃圾")
  } finally { c.cleanup() }
})

test("锁竞争：修改在锁内基于最新盘态计算代际，后写不被旧快照吞掉", async () => {
  const c = setup()
  try {
    const acct = "acct-lock-race"
    const k = keyOf(acct)
    writeDisk(c.file, { v: 1, buckets: {}, holds: {}, tombstones: {}, bucketTombs: {} })
    writeFileSync(c.file + ".lock", "")
    const childScript = [
      "const m = await import(process.env.PROBE_MOD)",
      "console.log('ready')",
      "m.holdAccount(process.env.PROBE_ACCT, 3*3600_000, 'restricted')",
    ].join("\n")
    const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
      env: { ...process.env, PROBE_MOD: new URL("../resilience.mjs", import.meta.url).href, PROBE_ACCT: acct },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let err = ""
    child.stderr.on("data", (d) => { err += d })
    await new Promise((resolve, reject) => {
      let out = ""
      child.stdout.on("data", (d) => {
        out += d
        if (out.includes("ready")) resolve()
      })
      child.on("error", reject)
    })
    // 子进程已算出/准备写入；此时另一进程写入一个 at 在未来的 billing hold
    await new Promise((r) => setTimeout(r, 100))
    const futureAt = Date.now() + 60_000
    writeDisk(c.file, {
      v: 1, buckets: {}, tombstones: {}, bucketTombs: {},
      holds: { [k]: { until: Date.now() + 60_000, reason: "billing", at: futureAt } },
    })
    rmSync(c.file + ".lock", { force: true })
    const code = await new Promise((resolve, reject) => {
      child.on("close", resolve)
      child.on("error", reject)
    })
    assert.equal(code, 0, err)
    const d = holdsOf(c.file)[k]
    assert.equal(d.reason, "restricted", "子进程更长的 restricted hold 必须落盘")
    assert.ok(d.at > futureAt, `新 at=${d.at} 必须晚于盘上已有的 ${futureAt}`)
  } finally {
    try { rmSync(c.file + ".lock", { force: true }) } catch {}
    c.cleanup()
  }
})

test("同毫秒 mtime 重写仍被读盘发现", () => {
  const c = setup()
  try {
    const acct = "acct-same-ms"
    const k = keyOf(acct)
    holdAccount(acct, 60000, "billing")
    const fixed = new Date(Math.floor(Date.now() / 1000) * 1000)
    utimesSync(c.file, fixed, fixed)
    const before = statSync(c.file).mtimeMs
    const disk = readDisk(c.file)
    delete disk.holds[k]
    disk.tombstones = { ...(disk.tombstones ?? {}), [k]: Date.now() }
    writeDisk(c.file, disk)
    utimesSync(c.file, fixed, fixed)
    const after = statSync(c.file).mtimeMs
    assert.equal(after, before, "mtime 必须保持同毫秒")
    assert.equal(holdReasonOf(acct), "", "mtime 未变也必须看到新墓碑")
  } finally { c.cleanup() }
})

test("cancel() 永不 settle 时读超时仍按时抛 TimeoutError", { timeout: 3000 }, async () => {
  const c = setup()
  try {
    let cancelCalled = false
    const stream = new ReadableStream({
      pull() { return new Promise(() => {}) },
      cancel() { cancelCalled = true; return new Promise(() => {}) },
    })
    const t0 = Date.now()
    await assert.rejects(
      () => readTextLimited(new Response(stream), 1024, { idleMs: 50, totalMs: 2000 }),
      (e) => e?.name === "TimeoutError",
    )
    const dt = Date.now() - t0
    assert.ok(dt < 1500, `超时应在 ~50ms 返回，实际 ${dt}ms`)
    assert.equal(cancelCalled, true)
  } finally { c.cleanup() }
})

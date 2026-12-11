// 第十三轮自检：自动领取的宿主侧缺陷
//  AR1/AR2  尾部 JSON 解析（贪婪正则 → 括号配平）
//  AR3      超时必须杀进程树（Windows 上 child.kill() 是 TerminateProcess，脚本钩子不跑 → Chrome 成孤儿）
//  AR4      同账号并发单飞（GUI 与 chat 是两份模块副本，会各起一个屏幕外浏览器）
//  AR5      超时前已打出结果，不能把成功当失败
//  AR6      正常路径
import test from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { pathToFileURL } from "node:url"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const url = (f) => pathToFileURL(join(root, f)).href

process.env.RACCOON_AUTO_CLAIM = "1"

function fakeChild() {
  const c = new EventEmitter()
  c.stdout = new EventEmitter()
  c.stderr = new EventEmitter()
  c.pid = 4242
  c.killed = 0
  c.kill = () => { c.killed++ }
  return c
}

test("AR1 尾部 JSON：日志里出现 { 也能解出结果", async () => {
  const { _internal } = await import(url("index.mjs"))
  const out = [
    "[claim] 启动有头 Chrome（窗口在屏幕外）…",
    '[claim] 释放后：leftW=320 tip={ok} cls=aliyun-captcha',
    JSON.stringify({ ok: true, slider: { ok: true, paramLen: 280 } }, null, 2),
  ].join("\n")
  const d = _internal.lastJsonObject(out)
  assert.equal(d?.ok, true)
  assert.equal(d?.slider?.paramLen, 280)
})

test("AR2 尾部 JSON：多个对象取最后一个", async () => {
  const { _internal } = await import(url("index.mjs"))
  const d = _internal.lastJsonObject('{"a":1}\n{"b":2}')
  assert.deepEqual(d, { b: 2 })
  assert.equal(_internal.lastJsonObject("no json here"), null)
  // 字符串里带花括号也不能配错
  assert.deepEqual(_internal.lastJsonObject('{"s":"a}b{"}'), { s: "a}b{" })
})

test("AR3 超时杀的是进程树，不是 child.kill()", async () => {
  const { _internal } = await import(url("index.mjs"))
  const c = fakeChild()
  const killed = []
  const r = await _internal.autoClaimDaily("tokAR3", 30, {
    spawn: () => c,
    killTree: (pid) => killed.push(pid),
  })
  assert.equal(r.ok, false)
  assert.match(r.reason, /超时/)
  assert.deepEqual(killed, [4242], "必须把 pid 交给 killTree（taskkill /T）")
  assert.equal(c.killed, 0, "Windows 上 child.kill() 杀不掉 Chrome 真身")
})

test("AR4 同账号并发只起一次脚本（单飞）", async () => {
  const { _internal } = await import(url("index.mjs"))
  let spawned = 0
  const c = fakeChild()
  const p = _internal.autoClaimDaily("tokAR4", 5000, { spawn: () => { spawned++; return c } })
  const p2 = _internal.autoClaimDaily("tokAR4", 5000, { spawn: () => { spawned++; return c } })
  setTimeout(() => {
    c.stdout.emit("data", JSON.stringify({ ok: true, claim: { claim: { status: 200, code: 0 } } }))
    c.emit("close", 0)
  }, 20)
  const [a, b] = await Promise.all([p, p2])
  assert.equal(spawned, 1, "并发两次只该起一个浏览器")
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
})

test("AR5 超时前已打出结果 → 判成功，不吞掉", async () => {
  const { _internal } = await import(url("index.mjs"))
  const c = fakeChild()
  const p = _internal.autoClaimDaily("tokAR5", 40, { spawn: () => c, killTree: () => {} })
  setTimeout(() => c.stdout.emit("data", JSON.stringify({ ok: true, claim: { claim: { code: 0 } } })), 15)
  const r = await p
  assert.equal(r.ok, true, "结果已经出来了就不能报失败")
  assert.match(r.reason, /已拿到结果/)
})

test("AR6 正常路径：close 0 + JSON → ok 且带 detail", async () => {
  const { _internal } = await import(url("index.mjs"))
  const c = fakeChild()
  const p = _internal.autoClaimDaily("tokAR6", 5000, { spawn: () => c })
  setTimeout(() => {
    c.stdout.emit("data", "[claim] 提交领取…\n")
    c.stdout.emit("data", JSON.stringify({ ok: true, claim: { ok: true, claim: { status: 200, code: 0, available: 600 } } }))
    c.emit("close", 0)
  }, 10)
  const r = await p
  assert.equal(r.ok, true)
  assert.equal(r.detail?.claim?.claim?.available, 600)
})

test("AR7 脚本非零退出且无 JSON → 失败且 reason 有值", async () => {
  const { _internal } = await import(url("index.mjs"))
  const c = fakeChild()
  const p = _internal.autoClaimDaily("tokAR7", 5000, { spawn: () => c })
  setTimeout(() => c.emit("close", 1), 10)
  const r = await p
  assert.equal(r.ok, false)
  assert.equal(r.reason, "脚本失败")
})

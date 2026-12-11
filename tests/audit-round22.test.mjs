// tests/audit-round22.test.mjs —— 2026-12-11 第二十二轮全面自检发现的缺陷回归。
// 全部离线：不打真网、不碰真实凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`

test("AR22-1 desktopPlatform：Linux 不再谎报 desktop-windows", async () => {
  const { _internal } = await import(url("index.mjs"))
  const dp = _internal.desktopPlatform
  assert.equal(dp("darwin"), "desktop-mac")
  assert.equal(dp("win32"), "desktop-windows")
  assert.equal(dp("linux"), "desktop-linux") // 旧三元非 mac 一律 windows → 红
})

test("AR22-2 desktopHeaders：web API 客户端版本与 chat 路径同源", async () => {
  const { _internal } = await import(url("index.mjs"))
  const web = _internal.desktopHeaders()
  const chat = _internal.clientChatHeaders()
  // 两条路冒充同一个桌面客户端，版本必须一致（旧硬编码 v1.0.0 vs v1.3.0 → 红）
  assert.equal(web["X-Client-Version"], chat["x-client-version"])
  assert.match(web["X-Client-Version"], /^v\d+\.\d+\.\d+$/)
  assert.notEqual(web["X-Client-Version"], "v1.0.0")
})
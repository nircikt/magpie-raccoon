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
  // [RA-26] 官方值 desktop-macos（desktopDeviceIdentity.js:17-28），不是 desktop-mac
  assert.equal(dp("darwin"), "desktop-macos")
  assert.equal(dp("win32"), "desktop-windows")
  assert.equal(dp("linux"), "desktop-linux") // 旧三元非 mac 一律 windows → 红
})

test("AR22-2 desktopHeaders：web API 客户端版本与 chat 路径同源", async () => {
  const { _internal } = await import(url("index.mjs"))
  const web = _internal.desktopHeaders()
  const chat = _internal.clientChatHeaders()
  // 两条路必须冒充**同一个**客户端版本（旧硬编码 v1.0.0 vs v1.3.0 → 红）。
  // [RA-26] 但格式不同：官方 web API 走 buildClientHeaders 发裸号，
  // chat 走 box_agent/client_info.py 发带 v 号。所以这里比的是版本号相等，
  // 各自格式各自校验。
  const webNum = String(web["X-Client-Version"]).replace(/^v/i, "")
  const chatNum = String(chat["x-client-version"]).replace(/^v/i, "")
  assert.equal(webNum, chatNum, "两条路的客户端版本必须一致")
  assert.match(web["X-Client-Version"], /^\d+\.\d+\.\d+$/, "web API 用裸版本号")
  assert.match(chat["x-client-version"], /^v\d+\.\d+\.\d+$/, "chat 路径用带 v 的版本号")
  assert.notEqual(webNum, "1.0.0")
  // [MITM 2027-01-01] 非 chat 用 clientName，chat 用包名，两套不可混用
  assert.equal(web["X-Client-Name"], "raccoon-work")
  assert.equal(chat["x-client-name"], "@raccoon/office-desktop")
})

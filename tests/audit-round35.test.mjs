// tests/audit-round35.test.mjs —— 2027-01-01 第三十五轮：X-RACCOON-Title 网关头值守卫
// 502 "Header 'X-RACCOON-Title' has invalid value"（codex / dsh 路由均复现）的回归测试。
import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { readFileSync } from "node:fs"

const REPO = process.env.RACCOON_REPO || fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")
const url = (p) => `file:///${REPO.replace(/\/$/, "")}/${p}`
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/

test("R35-1 safeTitle 保留 ASCII 标题并把空白压平", async () => {
  const { _internal: I } = await import(url("index.mjs"))
  assert.equal(I.safeTitle("hi"), "hi")
  assert.equal(I.safeTitle("  Hello   world  "), "Hello world")
  assert.equal(I.safeTitle("line1\r\nline2\tline3"), "line1 line2 line3")
})

test("R35-2 safeTitle 对中文/emoji/控制符输出可打印 ASCII 且长度受限", async () => {
  const { _internal: I } = await import(url("index.mjs"))
  const cases = [
    "请帮我逆向这个软件\r\n第二行：\u0000控制符",
    "你好，世界 🚀",
    "a".repeat(500),
    "fix bug\n```js\nconst x = 1\n```",
  ]
  for (const input of cases) {
    const out = I.safeTitle(input)
    assert.ok(out.length > 0 && out.length <= 32, `title length: ${out.length}`)
    assert.match(out, PRINTABLE_ASCII, `invalid header value: ${JSON.stringify(out)}`)
    assert.equal(out, out.trim())
  }
})

test("R35-3 纯非 ASCII 输入回退官方 Box-Agent，空输入仍不发标题", async () => {
  const { _internal: I } = await import(url("index.mjs"))
  assert.equal(I.safeTitle("你好，帮我看看这个客户端"), "Box-Agent")
  assert.equal(I.safeTitle("😀🚀🎉"), "Box-Agent")
  assert.equal(I.safeTitle(""), "")
  assert.equal(I.safeTitle(null), "")
  const cred = { access: "a" * 100 }
  const session = "01a2cbac-7f28-77e9-89fa-9ab001a2f88c"
  const body = { messages: [{ role: "user", content: "" }] }
  const headers = I.orderedChatHeaders({}, cred, session, body)
  assert.equal("X-RACCOON-Title" in headers, false)
  const chinese = I.orderedChatHeaders({}, cred, session, {
    messages: [{ role: "user", content: "请分析这段中文提示词\n第二行内容" }],
  })
  assert.equal(chinese["X-RACCOON-Title"], "Box-Agent")
  for (const [k, v] of Object.entries(chinese)) {
    assert.match(v, PRINTABLE_ASCII, `header ${k} not printable ASCII: ${JSON.stringify(v)}`)
  }
})

test("R35-4 orderedChatHeaders 全头值可 latin-1 编码且无 CR/LF", async () => {
  const { _internal: I } = await import(url("index.mjs"))
  const cred = { access: "a" * 100 }
  const session = "01a2cbac-7f28-77e9-89fa-9ab001a2f88c"
  for (const content of ["hi", "中文\r\n多行\u0000", "say hello to 世界"]) {
    const headers = I.orderedChatHeaders({}, cred, session, {
      messages: [{ role: "user", content }],
    })
    assert.equal(headers["X-RACCOON-Session-ID"], session)
    for (const [k, v] of Object.entries(headers)) {
      assert.equal(typeof v, "string")
      assert.match(v, PRINTABLE_ASCII, `header ${k} invalid: ${JSON.stringify(v)}`)
      assert.doesNotMatch(v, /[\r\n]/)
    }
  }
})

test("R35-5 sidecar 两条 httpx 路径禁用系统代理环境（NO_PROXY=[::1] 不触发 InvalidURL）", () => {
  const bridge = readFileSync(new URL("../python/box_agent_bridge.py", import.meta.url), "utf8")
  assert.equal((bridge.match(/trust_env=True/g) || []).length, 2, "桥跟随宿主网络环境")
  assert.equal((bridge.match(/verify=os\.environ\.get\("SSL_CERT_FILE"\)/g) || []).length, 2)
})

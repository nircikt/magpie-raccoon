// tests/audit-round10.test.mjs —— 领取脚本的账号槽解析（0.4.21）
//
// BUG：`accessToken()` 原先 `pick(all.raccoon ?? all)`。账号库里**没有** raccoon
// 槽时（未登录/换了账号库/改名），`?? all` 让它回退到深度遍历整个 plugin-auth.json，
// 取第一条带 `access` 的记录——那是别的 provider 的 access token，会被当
// Authorization 发给 https://xiaohuanxiong.com。现场表现不是报错，而是「登录被拒 +
// 另一站的凭据已经出网」。
// 现在只在 raccoon 自己的槽（含 raccoon#多账号）里找，取不到就报错。
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { accessToken } from "../scripts/claim-captcha.mjs"

/** 在隔离的 MAGPIE_CONFIG_DIR 下跑，结束后无论成败都还原环境。 */
function withAuthStore(store, fn) {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-auth-"))
  const saved = { cfg: process.env.MAGPIE_CONFIG_DIR, token: process.env.RC_ACCESS_TOKEN }
  delete process.env.RC_ACCESS_TOKEN
  process.env.MAGPIE_CONFIG_DIR = dir
  try {
    if (store !== null) writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(store), "utf8")
    return fn(dir)
  } finally {
    if (saved.cfg === undefined) delete process.env.MAGPIE_CONFIG_DIR
    else process.env.MAGPIE_CONFIG_DIR = saved.cfg
    if (saved.token !== undefined) process.env.RC_ACCESS_TOKEN = saved.token
    rmSync(dir, { recursive: true, force: true })
  }
}

test("R10-1 只认 raccoon 槽：账号库里没有 raccoon 时不得借用别的 provider 的 token", () => {
  withAuthStore({
    duckai: { access: "duckai-token-should-never-leave" },
    "codearts#aaaa1111": { access: "codearts-token-should-never-leave" },
    vibex: { access: "vibex-token-should-never-leave" },
  }, () => {
    assert.throws(() => accessToken(), /找不到 raccoon 的 access token/u)
  })
})

test("R10-2 raccoon 自己的平铺记录直接采用", () => {
  withAuthStore({ raccoon: { access: "  Bearer rc-token-main\n", refresh: "r" } }, () => {
    assert.equal(accessToken(), "rc-token-main")
  })
})

test("R10-3 多账号 raccoon#<后缀> 也认，且不越界取别的 provider", () => {
  withAuthStore({
    "raccoon#1a2b3c4d": [{ access: "rc-second" }],
    duckai: { access: "duckai-token" },
  }, () => {
    assert.equal(accessToken(), "rc-second")
  })
})

test("R10-4 raccoon 槽存在但没有 access（仅 refresh）时也报错，不外借", () => {
  withAuthStore({ raccoon: { refresh: "only-refresh" }, duckai: { access: "duckai" } }, () => {
    assert.throws(() => accessToken(), /找不到 raccoon 的 access token/u)
  })
})

test("R10-5 账号库缺失时的报错带路径与出路提示，不是裸 ENOENT", () => {
  withAuthStore(null, (dir) => {
    assert.throws(() => accessToken(), (error) => {
      assert.match(error.message, /读不到 magpie 账号库/u)
      assert.match(error.message, /plugin-auth\.json/u)
      assert.match(error.message, /RC_ACCESS_TOKEN/u)
      return true
    })
    assert.equal(join(dir, "plugin-auth.json").includes("plugin-auth.json"), true)
  })
})

test("R10-6 RC_ACCESS_TOKEN 优先于账号库（无需读盘）", () => {
  withAuthStore({ raccoon: { access: "from-store" } }, () => {
    process.env.RC_ACCESS_TOKEN = "Bearer from-env"
    assert.equal(accessToken(), "from-env")
  })
})

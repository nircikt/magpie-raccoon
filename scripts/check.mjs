// scripts/check.mjs —— 交付前自检（skill §8 B2）：
// manifest/图标/契约真值断言 + 全生产源码无本机路径/真 token。
// 用法：node scripts/check.mjs   （退出码非 0 即 FAIL）
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
let fails = 0
const ok = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`)
  else { fails += 1; console.log(`  ✗ ${name}${detail ? " — " + detail : ""}`) }
}

// ---- 1. manifest -------------------------------------------------------------
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
ok("package.name 非空", typeof pkg.name === "string" && pkg.name.length > 0)
ok("package.version 语义化", /^\d+\.\d+\.\d+/.test(String(pkg.version ?? "")))
ok("type: module", pkg.type === "module")
ok("main/exports 指向存在的文件", ["main"].every((k) => {
  const p = pkg[k]
  return typeof p === "string" && statSync(join(ROOT, p)).isFile()
}) && statSync(join(ROOT, pkg.exports["."])).isFile())
ok("engines.node >= 20", String(pkg.engines?.node ?? "").includes("20"))
ok("magpie.name 非空", typeof pkg.magpie?.name === "string" && pkg.magpie.name.length > 0)
ok("magpie.icon 是 data URI", String(pkg.magpie?.icon ?? "").startsWith("data:image/"))
ok("magpie.providers.raccoon.id === raccoon", pkg.magpie?.providers?.raccoon?.id === "raccoon")
ok("maxConcurrency === 1（厂商并发 2 即 ECONNRESET 级限速）", pkg.magpie?.maxConcurrency === 1)

// ---- 2. 契约真值（动态 import 真实源码，不是重抄表达式） ---------------------
const index = await import(new URL("../index.mjs", import.meta.url).href)
ok("index 只导出一个插件工厂 + _internal", typeof index.RaccoonAuthPlugin === "function" && typeof index._internal === "object" &&
  Object.keys(index).filter((k) => typeof index[k] === "function").length === 1)
const plugin = await index.RaccoonAuthPlugin({ client: { auth: { set: async () => {} } }, magpie: {} })
ok("auth.provider === raccoon（provider id 绝不动）", plugin.auth?.provider === "raccoon")
ok("provider.id === raccoon", plugin.provider?.id === "raccoon")
ok("三种登录方式", Array.isArray(plugin.auth?.methods) && plugin.auth.methods.length === 3)
ok("loader/usage/checkin/action 齐全", ["loader", "usage", "checkin", "action"].every((k) => typeof plugin.auth?.[k] === "function"))
ok("refreshLead 是正数（主动续期交宿主）", Number(plugin.auth?.refreshLead) > 0)
const unauth = await plugin.auth.loader(async () => null)
ok("未登录 loader 不炸", unauth && typeof unauth === "object")
const v1 = await import(new URL("../opencode.mjs", import.meta.url).href)
ok("opencode.mjs 复用同一工厂", v1.RaccoonAuthPlugin === index.RaccoonAuthPlugin)
const v2 = await import(new URL("../opencode2.mjs", import.meta.url).href)
ok("opencode2 默认导出 {id, setup}", typeof v2.default?.id === "string" && typeof v2.default?.setup === "function")

// ---- 3. 生产源码无本机路径 / 真 token ----------------------------------------
const PROD = ["index.mjs", "opencode.mjs", "opencode2.mjs", "resilience.mjs", "src/body-slim.mjs", "scripts/check.mjs"]
// 模式用片段拼接，避免扫描器自匹配（battle-tested L 章）
const LOCAL_PATH = new RegExp("[A-Za-z]:" + "\\\\" + "|/Us" + "ers/|file:///[A-Za-z]:", "i")
const REAL_JWT = new RegExp("eyJ" + "[A-Za-z0-9_-]{15,}\\.[A-Za-z0-9_-]{15,}\\.[A-Za-z0-9_-]{10,}")
for (const rel of PROD) {
  const text = readFileSync(join(ROOT, rel), "utf8")
  ok(`${rel} 无本机路径`, !LOCAL_PATH.test(text))
  ok(`${rel} 无真 JWT`, !REAL_JWT.test(text))
}
// tests 允许夹具假 JWT，但不允许本机路径与真凭据片段
for (const f of readdirSync(join(ROOT, "tests"))) {
  if (!f.endsWith(".mjs")) continue
  const text = readFileSync(join(ROOT, "tests", f), "utf8")
  ok(`tests/${f} 无本机路径`, !LOCAL_PATH.test(text))
}

console.log(fails === 0 ? "\nCHECK PASS" : `\nCHECK FAIL (${fails})`)
process.exit(fails === 0 ? 0 : 1)

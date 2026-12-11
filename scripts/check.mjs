// scripts/check.mjs —— 交付前自检（skill §8 B2）：
// manifest/图标/契约真值断言 + 全生产源码无本机路径/真 token。
// 用法：node scripts/check.mjs   （退出码非 0 即 FAIL）
//
// 第十二轮自检 BUG #168：扫描清单原来是手抄的 PROD 数组——新加一个生产模块、
// 甚至已经登记进 package.json.files（会随 npm 包发布），只要没同步抄进 PROD，
// 本机路径/真 token 就能带着「CHECK PASS」发出去。实测：files 里登记一个探针
// 模块（内容是 Windows 盘符绝对路径 + JWT 形状字符串），check.mjs 仍 exit 0。
// 现在清单由 files 推导，并补两条发布完整性断言（条目存在、覆盖全部相对 import）。
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs"
import { join, dirname, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")

// 模式用片段拼接，避免扫描器自匹配（battle-tested L 章）。
// 盘符路径只认「用户目录」形状：系统程序目录那类安装路径是代码常量，不是泄漏；
// 而带用户名的那条路径（盘符 + 用户目录，或 file:/// + 盘符）才是会把本机身份带出去的东西。
export const LOCAL_PATH = new RegExp(
  "[A-Za-z]:" + "[\\\\/]+" + "Us" + "ers[\\\\/]" + "|file:///[A-Za-z]:" + "|" + "/Us" + "ers/[^/\\s]{2,}/",
  "i",
)
export const REAL_JWT = new RegExp("eyJ" + "[A-Za-z0-9_-]{15,}\\.[A-Za-z0-9_-]{15,}\\.[A-Za-z0-9_-]{10,}")
// 会随包发布、且可能夹带本机路径的文本类文件
export const SHIPPED_TEXT = /\.(mjs|cjs|js|json|md)$/i

/** 扫描清单：package.json.files 的文本类条目 + 自检脚本本身（不再手抄） */
export function scanTargets(pkg) {
  const out = new Set()
  for (const f of Array.isArray(pkg?.files) ? pkg.files : []) {
    if (typeof f === "string" && f.trim() && SHIPPED_TEXT.test(f)) out.add(f.replace(/^\.\//, ""))
  }
  out.add("scripts/check.mjs")
  return [...out]
}

/** 一段文本里命中的泄漏类型（空数组 = 干净） */
export function leaksOf(text) {
  const hits = []
  if (LOCAL_PATH.test(text)) hits.push("本机路径")
  if (REAL_JWT.test(text)) hits.push("真 JWT")
  return hits
}

/** 一个模块里的相对 import，解析成相对 ROOT 的路径（给「files 是否覆盖」用） */
export function relativeImports(text, fromRel) {
  const out = []
  for (const m of String(text).matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) {
    out.push(relative(ROOT, resolve(dirname(join(ROOT, fromRel)), m[1])).replace(/\\/g, "/"))
  }
  return out
}

async function main() {
  let fails = 0
  const ok = (name, cond, detail = "") => {
    if (cond) console.log(`  ✓ ${name}`)
    else {
      fails += 1
      console.log(`  ✗ ${name}${detail ? " — " + detail : ""}`)
    }
  }

  // ---- 1. manifest -----------------------------------------------------------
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

  // ---- 2. 契约真值（动态 import 真实源码，不是重抄表达式） -------------------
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

  // ---- 3. 发布完整性：files 必须真实存在且覆盖 import 图 ----------------------
  const shipped = (Array.isArray(pkg.files) ? pkg.files : []).map((f) => String(f).replace(/^\.\//, ""))
  const missing = shipped.filter((f) => !existsSync(join(ROOT, f)))
  ok("files 条目都真实存在", missing.length === 0, missing.join(", "))
  const missingImports = []
  for (const rel of shipped.filter((f) => /\.(mjs|cjs|js)$/i.test(f))) {
    let text = ""
    try {
      text = readFileSync(join(ROOT, rel), "utf8")
    } catch {
      continue
    }
    for (const target of relativeImports(text, rel)) {
      if (!shipped.includes(target)) missingImports.push(`${rel} → ${target}`)
    }
  }
  ok("files 覆盖所有相对 import（发布不缺文件）", missingImports.length === 0, missingImports.join("; "))

  // ---- 4. 生产源码无本机路径 / 真 token（清单由 files 推导） ------------------
  const PROD = scanTargets(pkg)
  ok(`扫描清单由 files 推导（${PROD.length} 个文件）`, PROD.length >= shipped.length, `PROD=${PROD.length} files=${shipped.length}`)
  for (const rel of PROD) {
    let text = ""
    try {
      text = readFileSync(join(ROOT, rel), "utf8")
    } catch {
      continue
    }
    const hits = leaksOf(text)
    ok(`${rel} 无本机路径/真 token`, hits.length === 0, hits.join(" + "))
  }
  // tests 允许夹具假 JWT，但不允许本机路径
  for (const f of readdirSync(join(ROOT, "tests"))) {
    if (!f.endsWith(".mjs")) continue
    const text = readFileSync(join(ROOT, "tests", f), "utf8")
    ok(`tests/${f} 无本机路径`, !LOCAL_PATH.test(text))
  }

  console.log(fails === 0 ? "\nCHECK PASS" : `\nCHECK FAIL (${fails})`)
  return fails
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) process.exit((await main()) === 0 ? 0 : 1)

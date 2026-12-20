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
  // 去掉块注释：JSDoc 的 @type {import('../..').X} 是类型引用，不是运行时依赖
  const code = String(text).replace(/\/\*[\s\S]*?\*\//g, "")
  // 复核：随包 undici 是 CJS，大量 require('./lib/...')；旧正则只认 ESM 的
  // from/import，漏掉的 require 文件即使不在 files 里也会 PASS。
  for (const m of code.matchAll(/(?:from|import|require)\s*\(?\s*["'](\.[^"']+)["']/g)) {
    let rel = relative(ROOT, resolve(dirname(join(ROOT, fromRel)), m[1])).replace(/\\/g, "/")
    // Node 的 CJS/无扩展名相对导入（vendor/undici 内部大量使用）：解析到实际
    // .js/.mjs/.cjs/.json 文件，或目录里的 index.*（require('./lib/web/fetch')）。
    let abs = join(ROOT, rel)
    if (!existsSync(abs)) {
      for (const ext of [".js", ".mjs", ".cjs", ".json"]) {
        if (existsSync(abs + ext)) {
          rel += ext
          abs += ext
          break
        }
      }
    }
    if (existsSync(abs)) {
      try {
        if (statSync(abs).isDirectory()) {
          for (const idx of ["index.js", "index.mjs", "index.cjs", "index.json"]) {
            if (existsSync(join(abs, idx))) {
              rel = rel.replace(/\/+$/, "") + "/" + idx
              break
            }
          }
        }
      } catch {}
    }
    out.push(rel)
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
  ok("engines.node >= 22（领取脚本需要内置 WebSocket）", String(pkg.engines?.node ?? "").includes("22"))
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
  ok(`扫描清单由 files 推导（${PROD.length} 个文件）`, PROD.length >= shipped.filter((f) => SHIPPED_TEXT.test(f)).length, `PROD=${PROD.length} files=${shipped.length}`)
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
  // tests 允许夹具假 JWT，但不允许本机路径（F21：根目录 resilience.test.mjs 也扫）
  const testFiles = [
    ...readdirSync(join(ROOT, "tests")).filter((f) => f.endsWith(".mjs")).map((f) => `tests/${f}`),
    "resilience.test.mjs",
  ]
  for (const rel of testFiles) {
    const text = readFileSync(join(ROOT, rel), "utf8")
    ok(`${rel} 无本机路径`, !LOCAL_PATH.test(text))
  }

  // ---- 5. 编码门（F21）：全部随包文本 + 文档 + 测试不得含 U+FFFD / 裸控制字符 ----
  const encTargets = [
    ...PROD,
    ...testFiles,
    ...readdirSync(join(ROOT, "docs")).filter((f) => SHIPPED_TEXT.test(f)).map((f) => `docs/${f}`),
    ...(existsSync(join(ROOT, ".github/workflows/ci.yml")) ? [".github/workflows/ci.yml"] : []),
  ]
  const badEnc = []
  for (const rel of new Set(encTargets)) {
    let text = ""
    try {
      text = readFileSync(join(ROOT, rel), "utf8")
    } catch {
      continue
    }
    for (const ch of text) {
      const c = ch.codePointAt(0)
      if (c === 0xfffd || (c < 0x20 && c !== 0x0a && c !== 0x0d && c !== 0x09)) {
        badEnc.push(rel)
        break
      }
    }
  }
  ok("无 U+FFFD / 裸控制字符（源码+文档+测试）", badEnc.length === 0, badEnc.join(", "))

  // ---- 6. 名字与运行时（F20/F21） ----
  const providerName = String(index._internal?.PROVIDER_NAME ?? "")
  ok("magpie.name 以 PROVIDER_NAME 开头（插件名/提供商名同一品牌）", providerName.length > 0 && String(pkg.magpie?.name ?? "").startsWith(providerName), `magpie.name=${pkg.magpie?.name} PROVIDER_NAME=${providerName}`)
  if (existsSync(join(ROOT, "registry-entry.json"))) {
    const entry = JSON.parse(readFileSync(join(ROOT, "registry-entry.json"), "utf8"))
    ok("registry-entry.json name === magpie.name", entry.name === pkg.magpie?.name, `entry=${entry.name}`)
  }
  const minNode = Number(/^(\d+)/.exec(String(pkg.engines?.node ?? "").replace(/^[^\d]*/, ""))?.[1] ?? 0)
  ok("engines.node >= 22（领取脚本依赖内置 WebSocket）", minNode >= 22, `engines=${pkg.engines?.node}`)
  const ci = existsSync(join(ROOT, ".github/workflows/ci.yml")) ? readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8") : ""
  ok("CI 存在且 node-version >= 22", /node-version:\s*(\d+)/.test(ci) && Number(/node-version:\s*(\d+)/.exec(ci)[1]) >= 22)

  // ---- 7. 文档门（F18/F21） ----
  const readme = readFileSync(join(ROOT, "README.md"), "utf8")
  const slugOf = (h) =>
    h
      .trim()
      .toLowerCase()
      .replace(/<[^>]+>/g, "")
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s+/g, "-")
  const anchors = new Set([...readme.matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)].map((m) => slugOf(m[1])))
  const localLinks = [...readme.matchAll(/\]\(#([^)]+)\)/g)].map((m) => m[1])
  const deadAnchors = localLinks.filter((a) => !anchors.has(a))
  ok("README 内部锚点全部可达", deadAnchors.length === 0, deadAnchors.join(", "))
  const envRe = new RegExp("RAC" + "COON_[A-Z0-9_]+", "g")
  const codeEnvs = new Set()
  for (const rel of shipped.filter((f) => /\.(mjs|cjs|js)$/i.test(f))) {
    const text = readFileSync(join(ROOT, rel), "utf8")
    for (const m of text.matchAll(envRe)) codeEnvs.add(m[0])
  }
  const docEnvs = new Set([...readme.matchAll(envRe)].map((m) => m[0]))
  const undocumented = [...codeEnvs].filter((k) => !docEnvs.has(k)).sort()
  const phantom = [...docEnvs].filter((k) => !codeEnvs.has(k)).sort()
  ok(`README 覆盖全部 ${codeEnvs.size} 个 RACCOON_* 环境变量（双向）`, undocumented.length === 0 && phantom.length === 0, `缺文档: ${undocumented.join(", ") || "-"}；文档有代码没有: ${phantom.join(", ") || "-"}`)
  ok("README 记录每个插件选项 key", (plugin.auth?.options ?? []).every((o) => readme.includes(`\`${o.key}\``)))
  ok("scripts/verify-release.mjs 存在（F19 发布七项门）", existsSync(join(ROOT, "scripts/verify-release.mjs")))
  ok("ERROR-CODES.md 存在并随包发布", existsSync(join(ROOT, "ERROR-CODES.md")) && shipped.includes("ERROR-CODES.md"))

  console.log(fails === 0 ? "\nCHECK PASS" : `\nCHECK FAIL (${fails})`)
  return fails
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) process.exit((await main()) === 0 ? 0 : 1)

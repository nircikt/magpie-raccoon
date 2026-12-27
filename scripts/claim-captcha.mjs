#!/usr/bin/env node
// scripts/claim-captcha.mjs —— 小浣熊「每日积分领取」全自动领取（含阿里云滑块）。
//
// 事实依据（docs/claim-captcha.md）：
//   * SceneId 1pkmy0x3 / prefix hk1r5l / region cn，SDK 走 o.alicdn.com 的 AliyunCaptcha.js
//   * 挑战形态是「请按住滑块，拖动到最右边」——没有拼图缺口，不需要图像识别
//   * 无痕通道（startTracelessVerification）必被判 F001，必须走滑块
//   * 服务端校验 captcha_param：真令牌 → 通过（已领时返回 1000204）；假令牌 → 1000201
//   * 2026-12-28 复测：`--headless=new`（真 Chromium 新无头）配真实 origin + CDP 真实输入
//     也能过滑块（21s，一次通过），所以默认零窗口；RACCOON_CHROME_HEADLESS=0 才走有头离屏。
//     旧的 "--headless 会被判 F001" 结论针对的是老 headless（无 new）与无痕通道。
//
// 实现要点（踩过的坑，别再踩）：
//   1) 后台标签页的 Input.dispatchMouseEvent 会被节流到 ~4s/笔（43 笔拖 174 秒且拖不动），
//      必须先 Page.bringToFront 激活标签。
//   2) 同一页面只能 initAliyunCaptcha 一次；要新挑战用 instance.refresh()，不要重复 init。
//   3) mode:"embed" 的 initEmbed 在 config.immediate 为 true 时不绑 button；用 popup + button 最稳。
//   4) 轨迹必须是「慢逼近 → 加速 → 谷底犹豫 → 静止帧 → 末端甩鞭」，等速平滑曲线是机器指纹。
//
// 用法：
//   node scripts/claim-captcha.mjs                    # 全流程：准备 → 过滑块 → 领取
//   node scripts/claim-captcha.mjs --dry              # 只过滑块拿令牌，不提交领取
//   node scripts/claim-captcha.mjs --attach=127.0.0.1:9222   # 复用一个已开调试端口的 Chrome
//   RC_ACCESS_TOKEN=... node scripts/claim-captcha.mjs       # 免读 plugin-auth.json

import { spawn, spawnSync } from "node:child_process"
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { createServer } from "node:net"
import { pathToFileURL } from "node:url"
import { fileURLToPath } from "node:url"
import { readTextLimited } from "../resilience.mjs"
import { fetch as undiciFetch, ProxyAgent, Agent } from "../vendor/undici/index.js"

// F16：站点 / 验证码场景 / UA 都可被环境变量覆盖（厂商改版只改配置不改代码）。
const envText = (name, fallback) => {
  const v = String(process.env[name] ?? "").trim()
  return v || fallback
}
const ORIGIN = envText("RACCOON_CLAIM_ORIGIN", envText("RACCOON_MAIN_SITE_URL", "https://xiaohuanxiong.com")).replace(/\/+$/, "")
const SCENE_ID = envText("RACCOON_CLAIM_SCENE_ID", "1pkmy0x3")
const PREFIX = envText("RACCOON_CLAIM_PREFIX", "hk1r5l")
const SDK_URL = envText("RACCOON_CLAIM_SDK_URL", "https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js")
const DEFAULT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"
const uaOf = () => envText("RACCOON_CLAIM_UA", DEFAULT_UA)

// M3：厂商请求走与插件同款 per-request dispatcher（显式代理或直连），
// CDP 本机回环仍用全局 fetch，绝不被代理接管。Node 22+ 由随包 undici 提供。
const claimProxy = String(process.env.RACCOON_CLAIM_PROXY || "").trim()
let claimDispatcher = null
let claimDispatcherReady = false
function claimDispatcherOf() {
  if (claimDispatcherReady) return claimDispatcher
  claimDispatcherReady = true
  if (!claimProxy) return null
  try {
    claimDispatcher = claimProxy === "direct" ? new Agent() : new ProxyAgent(claimProxy)
  } catch (e) {
    log("代理配置无效，退回宿主 fetch：" + String(e?.message || e))
    claimDispatcher = null
  }
  return claimDispatcher
}
const vendorFetch = (input, init = {}) => {
  const d = claimDispatcherOf()
  return d ? undiciFetch(input, { ...init, dispatcher: d }) : globalThis.fetch(input, init)
}

// M1/L3：子进程读响应同样限量限时（最多 cap 字节，空闲 5s / 总 20s）
async function readJsonBounded(res, cap = 256 * 1024) {
  // 测试替身 / 无流响应（只有 json()）：走 json() 并做体积检查
  if (!res || typeof res.body?.getReader !== "function") {
    if (typeof res?.json === "function") {
      const obj = await res.json()
      if (Buffer.byteLength(JSON.stringify(obj ?? null)) > cap) throw new Error(`响应体超过 ${cap} 字节上限`)
      return obj
    }
    return null
  }
  const { text, truncated } = await readTextLimited(res, cap, { idleMs: 5000, totalMs: 20000 })
  if (truncated) throw new Error(`响应体超过 ${cap} 字节上限`)
  return JSON.parse(text)
}

const arg = (name, dflt = null) => {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`))
  if (!hit) return dflt
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : true
}
const log = (...a) => console.log("[claim]", ...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------- access token ----------
// 第十三轮：环境变量常被人手填成 `Bearer ey...`、带引号、或从 PowerShell 管道带进 \r\n，
// 直接拼进 Authorization 头就是 401（而且要先白烧 40 秒起浏览器才发现）。这里先规范化。
function normalizeToken(raw) {
  let t = String(raw ?? "").trim()
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) t = t.slice(1, -1).trim()
  if (/^bearer\s+/i.test(t)) t = t.replace(/^bearer\s+/i, "").trim()
  return t.replace(/[\r\n\t]+/g, "")
}

function accessToken() {
  if (process.env.RC_ACCESS_TOKEN) return normalizeToken(process.env.RC_ACCESS_TOKEN)
  // F26：插件通过 stdin 传令牌（不再放子进程环境变量）。仅当 RC_CLAIM_TOKEN_STDIN=1
  // 时才读 stdin，手工在终端运行时不会阻塞等待输入。
  if (process.env.RC_CLAIM_TOKEN_STDIN === "1") {
    try {
      const raw = readFileSync(0, "utf8").trim()
      if (raw) {
        if (raw.startsWith("{")) {
          const obj = JSON.parse(raw)
          const t = normalizeToken(obj?.access_token ?? obj?.accessToken ?? "")
          if (t) return t
        } else {
          const t = normalizeToken(raw)
          if (t) return t
        }
      }
    } catch {}
  }
  const home = process.env.USERPROFILE || process.env.HOME || ""
  const configDir = process.env.MAGPIE_CONFIG_DIR || join(home, ".config/magpie")
  const file = join(configDir, "plugin-auth.json")
  let all
  try {
    all = JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    throw new Error(`读不到 magpie 账号库 ${file}：${error?.message ?? error}（可用 RC_ACCESS_TOKEN 直接给 token）`)
  }
  // 0.4.21：旧写法 `pick(all.raccoon ?? all)` 在账号库里没有 raccoon 时会掉进
  // 回退分支，深度遍历**所有** provider 的记录并取第一条带 access 的 —— 那就可能是
  // 别的站点的 access token，被当 Authorization 发给 xiaohuanxiong.com（凭据外泄）。
  // 现在只在 raccoon 自己的槽（含 raccoon#多账号）里找，找不到就报错。
  const slots = Object.entries(all ?? {}).filter(([key, value]) => {
    if (!key.startsWith("raccoon")) return false
    const record = Array.isArray(value) ? value[0] : value
    return record && typeof record === "object"
  })
  const pick = (v) => {
    if (!v || typeof v !== "object") return null
    if (typeof v.access === "string" && v.access.trim()) return v
    for (const k of Object.keys(v)) { const r = pick(v[k]); if (r) return r }
    return null
  }
  for (const [, value] of slots) {
    const candidate = Array.isArray(value) ? value.map(pick).find(Boolean) : pick(value)
    if (candidate?.access) return normalizeToken(candidate.access)
  }
  throw new Error(`找不到 raccoon 的 access token（已检查 ${file} 里的 raccoon 账号槽）`)
}

// ---------- 浏览器 ----------
function chromePath() {
  // F14：跨平台候选——Windows / macOS / Linux 都列（以前只列 Windows，非 Windows
  // 只能靠 CHROME_PATH，自动领取等于不可用）。
  const win = [
    join(process.env.PROGRAMFILES || "C:/Program Files", "Google/Chrome/Application/chrome.exe"),
    join(process.env["PROGRAMFILES(X86)"] || "C:/Program Files (x86)", "Google/Chrome/Application/chrome.exe"),
    join(process.env.LOCALAPPDATA || "", "Google/Chrome/Application/chrome.exe"),
    join(process.env.PROGRAMFILES || "C:/Program Files", "Microsoft/Edge/Application/msedge.exe"),
    join(process.env["PROGRAMFILES(X86)"] || "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe"),
  ]
  const mac = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ]
  const linux = [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/usr/bin/microsoft-edge",
    "/usr/bin/microsoft-edge-stable",
  ]
  const cands = [process.env.CHROME_PATH, ...(process.platform === "win32" ? win : process.platform === "darwin" ? mac : linux)].filter(Boolean)
  return cands.find((p) => existsSync(p))
}

const freePort = () => new Promise((res, rej) => {
  const s = createServer()
  s.once("error", rej)
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)) })
})

// 被 kill / 超时 / 断电时 finally 不会执行，临时 profile 会留在 %TMP%。
// 每 11 次失败就攒出上百 MB，所以：开跑前扫掉三十分钟前的旧 profile，并挂一个 exit 兜底。
// 为什么不能更短：第十四轮实测有一次页面加载挂起 >5 分钟，5 分钟阈值会把**另一个正在跑**
// 的实例的目录删掉（Chrome 当场崩）。脚本自身 180 s 封顶，30 分钟只清真正的陈尸。
function waitExit(proc, ms = 5000) {
  return new Promise((res) => {
    if (!proc || proc.exitCode !== null) return res(true)
    const t = setTimeout(() => res(false), ms)
    proc.once("exit", () => { clearTimeout(t); res(true) })
  })
}

// 只 kill 顶层 chrome.exe 不够：渲染/GPU 子进程仍持有 user-data-dir 里的文件
// （实测报错 journal.baj is being used by another process），于是 rm 永远失败。
// 必须连整棵进程树一起杀。
async function killChromeTree(proc) {
  if (!proc) return
  if (proc.pid && process.platform === "win32") {
    await new Promise((res) => {
      try {
        const p = spawn("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
        p.on("exit", res)
        p.on("error", res)
      } catch { res() }
    })
  } else if (proc.pid) {
    // F14：POSIX 下 detached 启动让 Chrome 成为进程组长，kill(-pid) 杀整棵树
    try { process.kill(-proc.pid, "SIGKILL") } catch {}
  }
  try { proc.kill() } catch {}
  await waitExit(proc)
}

// Windows 上 Chrome 刚被 kill 时 user-data-dir 还锁着，一次性 rm 会静默失败，
// 于是每次运行都留下一个几十 MB 的目录（实测 11 个）。杀树 + 等退出 + 重试。
async function removeProfile(dir, tries = 16, delayMs = 350) {
  for (let i = 0; i < tries; i++) {
    try { rmSync(dir, { recursive: true, force: true }); return true } catch {}
    await sleep(delayMs)
  }
  return false
}

function sweepStaleProfiles(maxAgeMs = 1_800_000) {
  const base = tmpdir()
  let names = []
  try { names = readdirSync(base) } catch { return 0 }
  let n = 0
  for (const name of names) {
    if (!name.startsWith("rc-claim-profile-")) continue
    const p = join(base, name)
    try {
      if (Date.now() - statSync(p).mtimeMs > maxAgeMs) { rmSync(p, { recursive: true, force: true }); n++ }
    } catch {}
  }
  return n
}

// 退出路径只能用同步操作：exit 钩子里 await 不会被执行。
// 只 kill 顶层 pid 不够（Chrome 会另起真身进程），所以按 profile 路径匹配命令行再杀。
function killSync(proc, profile) {
  releaseChromeFileLock()
  clearChromeState()
  if (process.platform === "win32" && profile) {
    const token = basename(profile)
    // F14 复核：chromePath() 同时支持 Edge，按 profile 兜底不能只筛 chrome.exe
    const ps = `Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'chrome.exe' -or $_.Name -eq 'msedge.exe') -and $_.CommandLine -like '*${token}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
    try { spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true, stdio: "ignore", timeout: 15000 }) } catch {}
  }
  if (proc?.pid && process.platform === "win32") {
    try { spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 10000 }) } catch {}
  }
  if (proc?.pid && process.platform !== "win32") {
    // F14：exit 钩子里同样按进程组杀（同步），避免孤儿 Chrome 锁住 profile 目录
    try { process.kill(-proc.pid, "SIGKILL") } catch {}
    try { proc.kill("SIGKILL") } catch {}
  }
}

function guardProfileCleanup(profile, proc) {
  const kill = () => {
    killSync(proc, profile)
    try { rmSync(profile, { recursive: true, force: true }) } catch {}
  }
  process.once("exit", kill)
  for (const sig of ["SIGINT", "SIGTERM"]) {
    try { process.once(sig, () => { kill(); process.exit(1) }) } catch {}
  }
}

// 全局并发闸：一次只放 1 个受控 Chrome（RACCOON_CHROME_MAX 可调到 2，硬上限 2）。
// 续期与领取同时起窗口时，屏幕上会蹦出好几棵离屏 Chrome 进程树。
const chromeSlots = (globalThis.__rcChromeSlots ??= { running: 0, queue: [] })
function chromeSlotLimit() {
  const n = Number(process.env.RACCOON_CHROME_MAX)
  if (!Number.isFinite(n) || n < 1) return 1
  return Math.min(2, Math.floor(n))
}
async function acquireChromeSlot() {
  const limit = chromeSlotLimit()
  if (chromeSlots.running < limit) {
    chromeSlots.running++
    return
  }
  await new Promise((resolve) => chromeSlots.queue.push(resolve))
  chromeSlots.running++
}
function releaseChromeSlot() {
  chromeSlots.running = Math.max(0, chromeSlots.running - 1)
  const next = chromeSlots.queue.shift()
  if (next) next()
}

// ---- 跨进程单窗口纪律 -------------------------------------------------------
// 每条插件进程各自起一次 Chrome 是可以叠加的（续期 + 每日领取 + 手动预检），
// 屏幕上就会堆成一排离屏窗口、还各自跑 WebGL 滑块。这里加三层约束：
//   1) 进程内信号量（chromeSlots，默认 1）
//   2) 跨进程文件锁（同一时刻全机只允许一个受控 Chrome）
//   3) 孤儿回收（上次进程被强杀留下的 Chrome，下次启动先杀掉）
const chromeLockPath = () => join(tmpdir(), "raccoon-chrome.lock")
const chromeStatePath = () => join(tmpdir(), "raccoon-chrome.state.json")

function pidAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e?.code === "EPERM"
  }
}

async function acquireChromeFileLock(timeoutMs = 120_000) {
  const p = chromeLockPath()
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const fd = openSync(p, "wx")
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }))
      } finally {
        closeSync(fd)
      }
      return
    } catch {
      let info = null
      try {
        info = JSON.parse(readFileSync(p, "utf8"))
      } catch {}
      const stale = !info?.pid || !pidAlive(info.pid) || Date.now() - (info.ts || 0) > 10 * 60_000
      if (stale || Date.now() > deadline) {
        try {
          rmSync(p, { force: true })
        } catch {}
        continue
      }
      await sleep(400)
    }
  }
}

function releaseChromeFileLock() {
  try {
    rmSync(chromeLockPath(), { force: true })
  } catch {}
}

function writeChromeState(state) {
  try {
    writeFileSync(chromeStatePath(), JSON.stringify(state))
  } catch {}
}

function clearChromeState() {
  try {
    rmSync(chromeStatePath(), { force: true })
  } catch {}
}

function killPidTree(pid) {
  if (!pid || !pidAlive(pid)) return
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" })
    } else {
      try {
        process.kill(-pid, "SIGKILL")
      } catch {}
      try {
        process.kill(pid, "SIGKILL")
      } catch {}
    }
  } catch {}
}

// 上次进程被强杀（工具调用中断、Ctrl-C 硬退）会留下整棵 Chrome。
// 每次启动前先按 state 文件回收——**只在 owner 进程已经死了才回收**，
// 否则并发的兄弟进程会把对方正在过滑块的 Chrome 杀掉（表现为莫名 null）。
function reapOrphanChrome() {
  let st = null
  try {
    st = JSON.parse(readFileSync(chromeStatePath(), "utf8"))
  } catch {}
  if (!st) return 0
  const ownerAlive = st.ownerPid && st.ownerPid !== process.pid && pidAlive(st.ownerPid)
  const stale = Date.now() - (st.ts || 0) > 10 * 60_000
  if (ownerAlive && !stale) return 0
  if (st.chromePid && pidAlive(st.chromePid)) killPidTree(st.chromePid)
  if (st.profile) {
    try {
      rmSync(st.profile, { recursive: true, force: true })
    } catch {}
  }
  clearChromeState()
  return st.chromePid ? 1 : 0
}

// 全机残留清扫：只认我们自己 profile 目录的 Chrome，绝不碰用户浏览器
function sweepOrphanChromedirs() {
  if (process.platform !== "win32") return 0
  let out = 0
  try {
    const r = spawnSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Where-Object { $_.CommandLine -match 'rc-claim-profile-|rc-renew-profile-' } | ForEach-Object { $_.ProcessId }",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    )
    for (const line of String(r.stdout || "").split(/\s+/)) {
      const pid = Number(line)
      if (Number.isFinite(pid) && pid > 0) {
        killPidTree(pid)
        out++
      }
    }
  } catch {}
  return out
}

// ---- 滑块尝试预算（跨进程持久化）--------------------------------------------
// 宿主插件被反复重载时，进程内的 6h 冷却表会清零，于是"每次重载都开一个 Chrome"。
// 这里把上次尝试时间落盘：失败 1 次等 20 分钟，失败 2 次以上等 60 分钟，
// 成功则只在 10 分钟内不重复。RACCOON_RENEW_FORCE=1 可绕过（人工复现用）。
const budgetPath = () => join(tmpdir(), "raccoon-captcha-budget.json")

function readBudget() {
  try {
    return JSON.parse(readFileSync(budgetPath(), "utf8")) || {}
  } catch {
    return {}
  }
}

function writeBudget(o) {
  try {
    writeFileSync(budgetPath(), JSON.stringify(o))
  } catch {}
}

function captchaBudgetGate() {
  if (String(process.env.RACCOON_RENEW_FORCE || "").trim() === "1") return { ok: true }
  const b = readBudget()
  const last = Number(b.lastAttempt) || 0
  const fails = Number(b.fails) || 0
  const waitMs = fails >= 2 ? 60 * 60_000 : fails >= 1 ? 20 * 60_000 : 10 * 60_000
  const left = last + waitMs - Date.now()
  if (left > 0) {
    return { ok: false, waitS: Math.ceil(left / 1000), fails }
  }
  return { ok: true, fails }
}

function markAttempt() {
  const b = readBudget()
  writeBudget({ ...b, lastAttempt: Date.now(), ts: Date.now() })
}

function markResult(ok) {
  const b = readBudget()
  writeBudget({ ...b, fails: ok ? 0 : (Number(b.fails) || 0) + 1, lastResult: Date.now(), ts: Date.now() })
}

async function launchChrome() {
  const bin = chromePath()
  if (!bin) throw new Error("本机找不到 Chrome/Edge")
  await acquireChromeSlot()
  let released = false
  const release = () => {
    if (released) return
    released = true
    releaseChromeSlot()
    releaseChromeFileLock()
    clearChromeState()
  }
  sweepStaleProfiles()
  const budget = captchaBudgetGate()
  if (!budget.ok) {
    // 冷却期直接拒绝启动浏览器：宁可这一次拿不到令牌，也不在用户桌面上开窗口。
    throw new Error(`滑块求解冷却中（${budget.waitS}s 后再试，连续失败 ${budget.fails} 次）`)
  }
  await acquireChromeFileLock()
  reapOrphanChrome()
  sweepOrphanChromedirs()
  markAttempt()
  const port = await freePort()
  const profile = mkdtempSync(join(tmpdir(), "rc-claim-profile-"))
  // 默认 headless=new（2026-12-28 实测：滑块一次性通过，paramLen=280 → 换码成功），
  // 桌面零窗口；确实需要肉眼观察时才 RACCOON_CHROME_HEADLESS=0 走有头离屏。
  const headless = String(process.env.RACCOON_CHROME_HEADLESS || "1").trim() !== "0"
  const proc = spawn(bin, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    ...(headless ? ["--headless=new"] : []),
    "--no-first-run", "--no-default-browser-check", "--disable-popup-blocking",
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling", "--disable-features=CalculateNativeWinOcclusion",
    ...(process.platform === "linux" ? ["--disable-dev-shm-usage"] : []),
    // M3：显式代理时 Chrome 不会读 HTTPS_PROXY；direct 时加 --no-proxy-server 绕过系统代理
    ...(String(process.env.RACCOON_CLAIM_PROXY || "").trim() === "direct"
      ? ["--no-proxy-server"]
      : String(process.env.RACCOON_CLAIM_PROXY || "").trim()
        ? [`--proxy-server=${String(process.env.RACCOON_CLAIM_PROXY).trim()}`]
        : []),
    "--window-position=-2400,0", "--window-size=520,900",
    "about:blank",
  ], { stdio: "ignore", detached: process.platform !== "win32" })
  writeChromeState({ ownerPid: process.pid, chromePid: proc.pid, port, profile, ts: Date.now() })
  guardProfileCleanup(profile, proc)
  for (let i = 0; i < 100; i++) {
    await sleep(150)
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (r.ok) return { port, proc, profile, release, wsUrl: (await readJsonBounded(r, 64 * 1024)).webSocketDebuggerUrl }
    } catch {}
  }
  try { await killChromeTree(proc) } catch {}
  release()
  throw new Error("浏览器调试端口没起来")
}

// ---------- 极简 CDP ----------
class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.waiters = new Map(); this.timers = new Map(); this.sessionId = null }
  // 第十六轮：响应到达要清掉那次调用的 30s 定时器。原来每个 send 都留一个
  // 活定时器（一次滑块 50+ 个），事件循环被白白拽住；结算路径统一走这里。
  _settle(m) {
    if (!m.id || !this.waiters.has(m.id)) return
    const { res, rej } = this.waiters.get(m.id)
    this.waiters.delete(m.id)
    const t = this.timers.get(m.id)
    if (t) { clearTimeout(t); this.timers.delete(m.id) }
    m.error ? rej(new Error(m.error.message)) : res(m.result)
  }
  static async open(httpBase) {
    const list = await readJsonBounded(await fetch(`${httpBase}/json/list`))
    let page = list.find((t) => t.type === "page")
    if (!page) page = await readJsonBounded(await fetch(`${httpBase}/json/new?about:blank`, { method: "PUT" }))
    const ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("ws 连接失败")) })
    const c = new Cdp(ws)
    ws.onmessage = (ev) => c._settle(JSON.parse(ev.data))
    return c
  }
  send(method, params = {}) {
    const id = ++this.id
    return new Promise((res, rej) => {
      this.waiters.set(id, { res, rej })
      this.ws.send(JSON.stringify({ id, method, params }))
      const t = setTimeout(() => {
        if (this.waiters.delete(id)) { this.timers.delete(id); rej(new Error(`${method} 超时`)) }
      }, 30000)
      t.unref?.()
      this.timers.set(id, t)
    })
  }
  async eval(expression, awaitPromise = true) {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    return r.result?.value
  }
  close() { try { this.ws.close() } catch {} }
}

// ---------- 滑块求解 ----------
// 轨迹：慢逼近(→22%) → 加速(22→70%) → 谷底犹豫(70→92%) → 静止帧×2 → 末端甩鞭(→100%)
function trajectory(dist, rand) {
  const pts = []
  let p = 0
  while (p < 0.92) {
    p += p < 0.22 ? 0.010 + rand() * 0.010 : p < 0.70 ? 0.030 + rand() * 0.025 : 0.012 + rand() * 0.016
    pts.push({ p: Math.min(p, 0.92) })
  }
  pts.push({ p: 0.92, hold: true }, { p: 0.92, hold: true }, { p: 0.955 }, { p: 0.978 }, { p: 0.994 }, { p: 1 })
  return pts.map((o) => ({ ...o, x: dist * o.p }))
}

async function solveSlider(cdp, { seed = Date.now() } = {}) {
  let s = seed >>> 0
  const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296)

  // 1) 起真 SDK（同页只 init 一次）。拆成短 eval + node 侧轮询：
  //    SDK 初始化带 POW 计算，冷启动可能十几秒，塞进一个 awaitPromise 的 eval 会撞 30s 超时。
  await cdp.eval(`(async () => {
    window.__rc = { param: null, fail: null };
    window.AliyunCaptchaConfig = { region: 'cn', prefix: '${PREFIX}' };
    if (!window.initAliyunCaptcha) {
      await new Promise((res, rej) => { const el = document.createElement('script');
        el.src = '${SDK_URL}'; el.onload = res; el.onerror = () => rej(new Error('SDK 加载失败'));
        document.head.appendChild(el) })
    }
    if (!document.getElementById('rc-cap-box')) {
      const box = document.createElement('div'); box.id = 'rc-cap-box';
      box.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483647;background:#fff';
      box.innerHTML = '<div id="rc-cap-el"></div><button id="rc-cap-btn">go</button>';
      document.body.appendChild(box)
    }
    window.initAliyunCaptcha({ SceneId: '${SCENE_ID}', mode: 'popup', element: '#rc-cap-el', button: '#rc-cap-btn',
      language: 'zh', slideStyle: { width: 320, height: 40 },
      getInstance: (i) => { window.__rcInst = i },
      success: (p) => { window.__rc.param = p },
      fail: (e) => { window.__rc.fail = e } });
    return 'init-called'
  })()`)
  let ready = false
  for (let i = 0; i < 90; i++) {
    await sleep(300)
    ready = await cdp.eval(`!!window.__rcInst`)
    if (ready) break
  }
  if (!ready) throw new Error("SDK 实例没就绪（初始化超 27s）")

  // 2) 新挑战（refresh 而不是重复 init），拿到可见滑块
  await cdp.eval(`(() => { const inner = window.__rcInst?.captcha?.AliyunCaptcha || window.__rcInst;
    try { const r = inner.refresh(); if (r && r.then) r.catch(() => {}) } catch (e) {} return 1 })()`)
  await sleep(1500)
  await cdp.eval(`(() => { try { window.__rcInst.show() } catch (e) {} return 1 })()`)
  await sleep(900)

  const geo = JSON.parse(await cdp.eval(`(() => {
    const r = document.getElementById('aliyunCaptcha-sliding-slider')?.getBoundingClientRect();
    const w = document.getElementById('aliyunCaptcha-sliding-wrapper')?.getBoundingClientRect();
    return JSON.stringify({ sx: r?.x, sy: r?.y, sw: r?.width, wx: w?.x, ww: w?.width,
      certify: document.getElementById('aliyunCaptcha-certifyId')?.innerText || '',
      puzzle: !!document.getElementById('aliyunCaptcha-puzzle') })
  })()`))
  if (!geo.sw) throw new Error("滑块没渲染出来（宽度 0）")
  if (geo.puzzle) throw new Error("遇到拼图型挑战（本脚本只处理「拖到最右边」型）")

  // 3) 轨迹拖动。必须先 bringToFront，否则后台标签的输入事件被节流到 ~4s/笔
  await cdp.send("Page.bringToFront")
  try { await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }) } catch {}
  try { await cdp.send("Page.setWebLifecycleState", { state: "active" }) } catch {}
  const sx0 = geo.sx + geo.sw / 2
  const y0 = geo.sy + geo.sw / 2
  const xend = geo.wx + geo.ww - geo.sw / 2
  const dist = xend - sx0
  const mouse = (type, x, y, buttons) =>
    cdp.send("Input.dispatchMouseEvent", { type, x: +x.toFixed(2), y: +y.toFixed(2), button: type === "mouseMoved" && !buttons ? "none" : "left", buttons, clickCount: type === "mouseMoved" ? 0 : 1 })

  await mouse("mouseMoved", sx0, y0, 0)
  await sleep(90)
  await mouse("mousePressed", sx0, y0, 1)
  await sleep(60)
  for (const pt of trajectory(dist, rand)) {
    const dt = pt.p < 0.7 ? 8 + rand() * 12 : 14 + rand() * 16
    await sleep(pt.hold ? 30 + rand() * 25 : dt)
    await mouse("mouseMoved", sx0 + pt.x, y0 + pt.p * 3.4 + (rand() - 0.5) * 1.8, 1)
  }
  await sleep(50)
  await mouse("mouseReleased", xend, y0 + 3.4, 0)

  const post = JSON.parse(await cdp.eval(`(() => JSON.stringify({
    leftW: document.getElementById('aliyunCaptcha-sliding-left')?.getBoundingClientRect().width,
    tip: document.getElementById('aliyunCaptcha-sliding-text')?.innerText,
    cls: document.getElementById('aliyunCaptcha-window-popup')?.className }))()`))
  log(`释放后：leftW=${post.leftW} tip=${post.tip} cls=${post.cls}`)

  // 4) 等判定
  for (let i = 0; i < 20; i++) {
    await sleep(500)
    const st = JSON.parse(await cdp.eval(`(() => JSON.stringify({ p: window.__rc.param, f: window.__rc.fail,
      tip: document.getElementById('aliyunCaptcha-sliding-text')?.innerText }))()`))
    if (st.p) return { param: st.p, certifyId: geo.certify, attempts: 1 }
    if (st.f) {
      const code = st.f.verifyCode || String(st.f)
      log(`滑块被拒：${code}`)
      return { param: null, verifyCode: code, certifyId: geo.certify }
    }
  }
  return { param: null, verifyCode: "TIMEOUT", certifyId: geo.certify }
}

// ---------- 领取 ----------
// 提交前先验令牌：令牌失效时整条链路要白烧 40 秒起浏览器 + 过滑块，最后才 401。
// 一次 setting_info 就能提前判定（顺手还能知道今天到底能不能领）。
async function precheck(token) {
  const r = await vendorFetch(`${ORIGIN}/api/web/office/v3/setting_info`, {
    // 第十六轮：无超时的 fetch 在网络黑洞下会挂满 180s 看门狗才死，
    // 报错还只是「总超时」看不出卡在哪。20s 单独封顶，失败原因直指预检。
    signal: AbortSignal.timeout(20_000),
    headers: {
      "X-Raccoon-Language": "zh",
      Authorization: `Bearer ${token}`,
      "User-Agent": uaOf(),
      Origin: ORIGIN,
      Referer: `${ORIGIN}/work/home`,
    },
  })
    const body = await readJsonBounded(r).catch(() => null)
  const daily = body?.data?.daily_point_claim ?? null
  return { status: r.status, code: body?.code, biz: body?.biz_code, message: body?.message, daily }
}

// 厂商的业务码在不同端点上有 number/string 两种形态（index.mjs 的
// ENVELOPE_SUCCESS_CODES 就是为此收 "0"/"200"）。领取判定统一 Number() 归一，
// 别让 "1000204"（字符串）漏过「已领取」判定被当成失败。
function claimVerdict(status, body) {
  const code = Number(body?.code)
  const biz = String(body?.biz_code ?? "")
  // 1000204 = 今天已经领过了：验证码一样被接受，属于「无事可做」，不是失败
  const claimed = code === 1000204 || biz === "POINTS_DAILY_CLAIM_ALREADY_CLAIMED"
  const ok = (status === 200 && code === 0) || claimed
  // 只有拿到明确业务码才敢下结论；502/网关空体这类「不知道」必须是 null，不能算通过
  const captchaBad = code === 1000201 || biz === "POINTS_DAILY_CLAIM_CAPTCHA_INVALID"
  const captchaAccepted = !body ? null : !captchaBad
  return { claimed, ok, captchaAccepted }
}

async function claim(token, captchaParam, { dry = false, ua = "" } = {}) {
  const uaHeader = ua || uaOf()
  const H = {
    "Content-Type": "application/json",
    "X-Raccoon-Language": "zh",
    Authorization: `Bearer ${token}`,
    "User-Agent": uaHeader,
    Origin: ORIGIN,
    Referer: `${ORIGIN}/work/home`,
  }
  const post = async (path, body) => {
    const r = await vendorFetch(ORIGIN + path, { method: "POST", headers: H, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) })
    return { status: r.status, body: await readJsonBounded(r).catch(() => null) }
  }
  const prep = await post("/api/web/points/v2/daily-claim/prepare", {})
  // setting_info 只是旁证：网络抖一下不该让「滑块已经过了」的这次提交白扔。
  let setting = null
  try {
  const st = await vendorFetch(`${ORIGIN}/api/web/office/v3/setting_info`, { signal: AbortSignal.timeout(20_000), headers: { "X-Raccoon-Language": "zh", Authorization: `Bearer ${token}`, "User-Agent": uaHeader } })
    setting = await readJsonBounded(st).catch(() => null)
  } catch {}
  const out = {
    prepare: { status: prep.status, code: prep.body?.code, biz: prep.body?.biz_code, points: prep.body?.data?.points, businessDate: prep.body?.data?.business_date },
    dailyClaim: setting?.data?.daily_point_claim ?? null,
  }
  const claimToken = prep.body?.data?.claim_token
  if (!claimToken) {
    // 第十三轮：prepare 失败（429/500/令牌过期）也会没有 claim_token，原来一律写成
    // 「今日已领或不可领」——把限流说成已领取，用户就再也不会重试。只有 prepare 正常
    // 返回、且 setting_info 也说 claimed，才算真已领。
    if (prep.status !== 200) {
      out.error = { at: "prepare", status: prep.status, code: prep.body?.code, biz: prep.body?.biz_code, message: prep.body?.message }
      out.claimed = false
      out.ok = false
      return out
    }
    out.claimed = setting?.data?.daily_point_claim?.status === "claimed"
    out.skip = out.claimed ? "厂商没发 claim_token（今日已领）" : "厂商没发 claim_token（今日不可领）"
    out.ok = out.claimed
    return out
  }
  if (dry) { out.dryRun = true; out.skip = "只测滑块，不提交"; return out }
  const c = await post("/api/web/points/v2/daily-claim", { claim_token: claimToken, captcha_param: captchaParam })
  out.claim = { status: c.status, code: c.body?.code, biz: c.body?.biz_code, message: c.body?.message, details: c.body?.details, available: c.body?.data?.available_points }
  Object.assign(out, claimVerdict(c.status, c.body))
  return out
}

// ---------- main ----------
// 预检裁决单独提出来（能离线测）。第十六轮：注释一直写着「令牌失效/被限流时
// 先停手」，但代码只认 401/403——429/5xx 照样起浏览器、白过一遍滑块（~40s），
// 到 prepare 才撞同一堵墙，还多暴露一次风控指纹。非 200 一律停手。
function precheckVerdict(pc) {
  if (pc.status === 401 || pc.status === 403) {
    return { stop: true, ok: false, reason: `令牌不可用（HTTP ${pc.status}），跳过自动领取` }
  }
  if (pc.status === 429) {
    return { stop: true, ok: false, reason: "厂商限流（HTTP 429），跳过自动领取，稍后再试" }
  }
  if (pc.status !== 200) {
    return { stop: true, ok: false, reason: `预检失败（HTTP ${pc.status}），跳过自动领取` }
  }
  // F15：HTTP 200 但信封业务码非成功（如 200001 登录过期）——旧代码只看 status
  // 就放行，白起有头 Chrome + 过滑块 ~40s 才在 prepare 撞 401。这里先停手。
  const rawCode = pc.code
  if (rawCode !== undefined && rawCode !== null && String(rawCode).trim() !== "") {
    const s = String(rawCode).trim()
    if (!(s === "0" || s === "200" || s === "ok" || s === "OK")) {
      if (s === "200109") return { stop: true, ok: false, reason: "账号被厂商临时限制（200109），跳过自动领取" }
      if (s === "200113") return { stop: true, ok: false, reason: "厂商限流（200113），跳过自动领取，稍后再试" }
      if (s === "200001" || s === "200003") return { stop: true, ok: false, reason: `登录态已过期（${s}），请重新登录后再领取` }
      return { stop: true, ok: false, reason: `预检返回业务码 ${s}，跳过自动领取` }
    }
  }
  // 活动关掉了就没有 claimable 可言，别为它起浏览器
  if (pc.daily && pc.daily.enabled === false) {
    return { stop: true, ok: false, reason: "每日积分活动未开启，跳过自动领取" }
  }
  if (pc.daily && pc.daily.status === "claimed") {
    return { stop: true, ok: true, reason: "今日已领取，无需再过验证码", claim: { claimed: true, skip: "今日已领取" } }
  }
  return { stop: false }
}

// 需要 Node 22+ 的内置 WebSocket；没有就直说，别让运行到一半抛
// "WebSocket is not defined" 这种让人无从下手的错误。
function assertRuntime() {
  if (typeof WebSocket !== "function") {
    throw new Error(`需要 Node 22+（内置 WebSocket），当前是 ${process.version}；可用 RACCOON_NODE 指定较新的 node`)
  }
}

// F16：真实浏览器的 UA 从 CDP /json/version 读（与启动的 Chrome 版本一致），
// 不再让 API 调用顶着硬编码的假版本号；读不到才退回 env/默认值。
async function browserUa(httpBase) {
  try {
    const r = await fetch(`${httpBase}/json/version`, { signal: AbortSignal.timeout(5000) })
    const j = await readJsonBounded(r, 64 * 1024)
    return typeof j?.["User-Agent"] === "string" ? j["User-Agent"] : ""
  } catch {
    return ""
  }
}

async function main() {
  assertRuntime()
  const dry = !!arg("dry", false)
  const attach = arg("attach", null)
  const token = accessToken()
  // 令牌失效/被限流/预检失败时先停手：否则要白起一个浏览器、白过一遍滑块，
  // 到 prepare 才撞同一堵墙（第十六轮：429/5xx 原来不停手）。
  if (!dry) {
    const pc = await precheck(token)
    const v = precheckVerdict(pc)
    if (v.stop) {
      return { ok: v.ok, reason: v.reason, precheck: pc, ...(v.claim ? { claim: v.claim } : {}) }
    }
  }
  let browser = null
  let httpBase = attach ? `http://${attach}` : null
  if (!httpBase) {
    log("启动有头 Chrome（窗口在屏幕外）…")
    browser = await launchChrome()
    httpBase = `http://127.0.0.1:${browser.port}`
    log(`调试端口 ${browser.port}`)
  }
  const cdp = await Cdp.open(httpBase)
  const liveUa = await browserUa(httpBase)
  const result = { steps: [] }
  try {
    await cdp.send("Page.enable")
    await cdp.send("Runtime.enable")
    log("打开厂商页面…")
    await cdp.send("Page.navigate", { url: `${ORIGIN}/work/home` })
    for (let i = 0; i < 60; i++) {
      await sleep(250)
      const st = await cdp.eval(`document.readyState`).catch(() => null)
      if (st === "complete") break
    }
    await sleep(1200)
    await cdp.send("Page.bringToFront")

    log("过滑块…")
    const solved = await solveSlider(cdp, {})
    markResult(!!solved.param)
    result.slider = { ok: !!solved.param, certifyId: solved.certifyId, verifyCode: solved.verifyCode || null, paramLen: solved.param?.length || 0 }
    if (!solved.param) { result.ok = false; result.reason = `滑块未通过（${solved.verifyCode}）`; return result }

    log("提交领取…")
    result.claim = await claim(token, solved.param, { dry, ua: liveUa })
    result.ok = dry ? true : !!result.claim.ok
    return result
  } finally {
    cdp.close()
    if (browser) {
      await killChromeTree(browser.proc)
      await removeProfile(browser.profile)
      browser.release?.()
    }
  }
}

// 给 index.mjs 的「授权码自动续期」复用：起一次有头离屏 Chrome，过一次同一个
// 阿里云滑块，只返回 captcha_param 字符串，不碰每日领取接口。
async function solveCaptchaParam({ origin = ORIGIN, page = "/work/home", timeoutMs = 150_000 } = {}) {
  assertRuntime()
  let browser = null
  const run = async () => {
    browser = await launchChrome()
    const httpBase = `http://127.0.0.1:${browser.port}`
    const cdp = await Cdp.open(httpBase)
    try {
      await cdp.send("Page.enable")
      await cdp.send("Runtime.enable")
      await cdp.send("Page.navigate", { url: `${origin}${page}` })
      for (let i = 0; i < 80; i++) {
        await sleep(250)
        const st = await cdp.eval(`document.readyState`).catch(() => null)
        if (st === "complete") break
      }
      await sleep(1200)
      await cdp.send("Page.bringToFront")
      const solved = await solveSlider(cdp, {})
      markResult(!!solved.param)
      return solved.param || ""
    } finally {
      cdp.close()
    }
  }
  try {
    return await Promise.race([
      run(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("滑块续期超时")), timeoutMs)),
    ])
  } finally {
    if (browser) {
      await killChromeTree(browser.proc)
      await removeProfile(browser.profile)
      browser.release?.()
    }
  }
}

// 入口判定：只有「被直接执行」才跑 main；被 import 时（测试）保持安静。
// 必须按 realpath 比：magpie 的 plugins/node_modules 下是链接，argv[1] 是链接路径而
// import.meta.url 是真身路径，直接字符串比会判成「不是入口」→ 静默 exit 0（BUG #200）。
const isMain = (() => {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch { return false }
})()
if (isMain) {
  // 总超时看门狗：单个 CDP 调用各有 30s 超时，但渲染进程被节流时
  // 「60 轮 × 30s」能拖到半小时，插件侧只会在 240s 时 kill（脚本连清理都来不及）。
  // 这里自己封顶，exit 钩子负责杀树 + 删 profile。
  const totalMs = Number(process.env.RC_CLAIM_TOTAL_MS) || 180_000
  setTimeout(() => {
    // 也要打 JSON：宿主只认尾部 JSON，光打 stderr 会显示成「脚本失败」，看不出是超时
    const reason = `总超时（${Math.round(totalMs / 1000)}s）`
    console.error(`[claim] ${reason}，中止`)
    console.log(JSON.stringify({ ok: false, reason }, null, 2))
    process.exit(2)
  }, totalMs)
  main()
    .then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(r.ok ? 0 : 1) })
    .catch((e) => {
      // 也要打成 JSON：宿主只认尾部 JSON，纯 stderr 的 "FAILED: ..." 会被显示成「脚本失败」
      console.log(JSON.stringify({ ok: false, reason: String(e?.message || e) }, null, 2))
      process.exit(1)
    })
}
export { solveSlider, solveCaptchaParam, claim, trajectory, sweepStaleProfiles, normalizeToken, accessToken, precheck, assertRuntime, precheckVerdict, claimVerdict, Cdp, chromePath, browserUa, acquireChromeSlot, releaseChromeSlot, chromeSlotLimit }

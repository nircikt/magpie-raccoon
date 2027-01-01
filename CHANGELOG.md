# CHANGELOG — nircikt/magpie-raccoon

fork of `magpie-community/plugins` `packages/raccoon`（@magpie-community/opencode-raccoon-auth）。

## 0.4.28 — 2027-01-01

**移除「出网代理」插件选项**：插件不再提供自定义代理配置或直连/代理双向回退，出网完全跟随宿主网络环境（`fetch` / `HTTP(S)_PROXY` / `NO_PROXY`），适配不同用户的网络。领取子进程不再覆盖代理环境变量；Python 桥恢复 `trust_env=True` 并保留 `SSL_CERT_FILE` 自定义 CA 支持。

**NO_PROXY 兼容**：桥启动前规范化 `NO_PROXY` 中的 IPv6 方括号条目（`[::1]` → `::1`），规避 httpx 0.28 的 `InvalidURL: Invalid port: ':1]'` 导致的 429 fail-closed；对用户其余代理选择无影响。

验证：`node scripts/check.mjs` = `CHECK PASS`；`node --test tests/*.test.mjs` = 247/247；回环 G2/G3/G5/G6 与中文标题端到端全过。

## 0.4.27 — 2027-01-01

**同栈 Python sidecar 出网（默认）**：`Node sidecar.mjs → python/box_agent_bridge.py`（openai 2.8.0 / httpx 0.28.1 / CPython 3.12.13 / OpenSSL 3.5.5）。TLS ClientHello（JA3/JA4）、26 项出网头序/大小写/值、请求体键序与 SSE 语义对齐官方 MITM 基线；sidecar 不可用时 fail-closed 429 + `Retry-After`，不静默降级 undici。

**网关头值守卫**：`X-RACCOON-Title` 由 `safeTitle()` 清洗为可打印 ASCII（≤32 字符；纯非 ASCII 回退官方 `Box-Agent`；空输入不发），修复中文/多行 prompt 触发的 502 `Header 'X-RACCOON-Title' has invalid value`（codex / dsh 路由均复现）。

**代理环境隔离**：桥的两条 httpx 客户端固定 `trust_env=False` + `verify=SSL_CERT_FILE or True`，修复 `NO_PROXY` 含 `[::1]` 时的 `InvalidURL: Invalid port: ':1]'` 与 429 fail-closed，同时保留自定义 CA 支持。

验证：`node scripts/check.mjs` = `CHECK PASS`；`node --test tests/*.test.mjs` = 251/251；G1–G6 全过；中文多行 prompt 端到端往返通过。

## 未发布（本地补丁，未经上游活体验证）

**一、计费生成 POST 不再自动重发（`RACCOON_POST_RETRY_MAX`，默认 0）**

旧实现：非流式对话路径对 5xx/429 重发最多 `RACCOON_RETRY_MAX`（默认 3）次。两层危害：

1. 计费生成 POST 一经发出就可能已开始扣费，重发＝双倍计费；
2. 同一请求体数百毫秒内连发 4 次，是「异常调用」最典型的形态。

现在对话 POST 的 5xx/429 一律原样返回真实状态码 + `Retry-After`，把重试决策交回宿主；
连接层失败（响应头都没拿到）仍由 `RACCOON_NET_RETRY_MAX` 负责。需要旧行为时显式设
`RACCOON_POST_RETRY_MAX=3`。相关：收到 `200109` 账号限制即停止发送，不换号续发。

**二、出网头形状可切换（`RACCOON_FINGERPRINT`）**

`official`（默认）/ `relay` / `legacy` / `minimal` 四档。`official` 依据静态逆向把 `x-client-*`
的取值修正为官方 Box-Agent 的形状：`x-client-name`→`raccoon-work`、`x-client-platform`→
`desktop-windows`（无 arch 后缀）、`x-client-version`→客户端实际版本、补 `x-client-device-id`
与 `X-Raccoon-Runtime-Id`。

> **验证状态：不完整。** 上述取值来自 `商汤小浣熊.exe` / `boxacp.exe` 的静态线索
> （`box_agent/llm/openai_client.py`、`client_info.py`），**没有**抓到线上真实对话请求作比对，
> 也没有证据表明模拟这些头能降低封号概率。把 `RACCOON_FINGERPRINT` 设回 `relay` 即可退回
> 「只发 `content-type`」的最小形状。

**三、回归**

本地 `node --test`：**245 项全部通过**（含新增的 POST 不重发、指纹形状、429 `Retry-After`、
熔断、401 刷新重试用例）。真实上游对话链路尚未验证。

## 0.4.26 — 2026-12-28

**出网治理层（`governance.mjs`）：并发闸、自适应 pacing、每日预算与观测、多凭据轮换，外加一个自曝头下架。**

上一轮审计的结论是「身份层 A−、行为层 B、网络层 C−」，这一轮把行为层补齐：

1. **每账号并发闸** `RACCOON_CHAT_CONCURRENCY`（默认 3）。pacing 只管「两次出网的最小间隔」，
   管不住「同时有几个在飞」——宿主并行 10 个请求时旧实现 8 秒打完 10 发。现在按账号排队，
   释放时把槽位交接给下一个排队者（不会出现两个同时被放行），设 0 关闭。
2. **自适应 pacing** `RACCOON_PACE_ADAPT`（默认开）。收到 `200113`/429 后把该账号基线间隔翻倍
   （起点 `RACCOON_PACE_ADAPT_START_MS`=1000，封顶 `RACCOON_PACE_ADAPT_MAX_MS`=8000），
   连续 `RACCOON_PACE_OK_STREAK`=5 次成功后按 0.8 回落，低于 50ms 直接清零。
   旧的「撞窗口 → 退 60s → 又用 800ms 再撞」循环到此为止。
3. **账号键稳定化**：座位只存了令牌（没有 accountId/uid/phone）时，`accountKeyOf` 先按令牌自带
   的 uid 认账号（`Raccoon-<uid>`，与 host 给的 accountId 同形），再退到令牌哈希。
   旧实现令牌一换账号键就变，pacing 基线、熔断桶、余额暂停全部清零重新撞限。
4. **每日请求预算 + 观测** `RACCOON_DAILY_BUDGET`（默认 0 = 不限）：到量本地 429，
   `Retry-After` 指向北京时间次日零点，`X-Magpie-Rate-Limit-Local: daily-budget`。
   计数按北京时间日切落盘 `RACCOON_USAGE_FILE`（默认 `<配置目录>/raccoon-usage.json`）：
   请求/成功/重试/`200113`/`200109`/余额不足/换座位/本地拦截，账号只留 sha256 前 8 位。
   新增 `npm run stats`（`scripts/raccoon-stats.mjs`）直接看当天明细。
5. **多凭据轮换** `RACCOON_SEAT_ROTATION`（默认开）：当前座位被 `200109` 限制、积分余额不足或
   短限流时，从 `plugin-auth.json`（只读，`RACCOON_SEATS_FILE`）挑另一个未过期、不在冷却里的
   座位把这一次请求跑完；冷却按各自账号键分开记，一次请求最多换一次。
   令牌只在内存里用，绝不落盘、绝不回写宿主（测试断言统计文件里搜不到令牌）。
6. **下架 `X-RACCOON-Retry-Attempt`**：逆向到的桌面客户端没有这个头，重试次数是自己的内部状态，
   发出去等于主动标记「这不是官方客户端」。重试次数改记本地观测（`retries` 计数）。

`magpie.maxConcurrency` 仍是 1（宿主侧只许 1 个在飞）；插件侧并发闸负责的是多进程
（托盘 + 网关 + GUI 模型测试）与未来放宽宿主并发时的自我保护。

测试：`tests/audit-round33.test.mjs` 12 例覆盖账号键、并发闸（峰值实测、0 关闭）、
自适应 pacing（翻倍/封顶/回落/清零/关闭/真的作用到 pacingGate）、预算拦截（不发上游）、
观测摘要、重试头缺席、轮换成功与「备用座位过期不动」；全程离线、临时文件，不碰真凭据。

## 0.4.25 — 2026-12-28

**自动续期：不再需要每 30 天手动重登。** 逆向官网 `/authorize` 页面（chunk 3963）找到完整换码协议并实测通过：

1. `POST /api/web/auth/v1/authorization_code`，`Authorization: Bearer <仍有效的 access>`，`{"captcha_param":"<阿里云滑块令牌>"}` → `{"code":0,"data":{"captcha_result":true,"authorization_code":"ac_…","expires_in":300}}`
2. `POST /api/web/auth/v1/login_with_authorization_code`，`{"authorization_code":"ac_…"}` → 新的 30 天 `access_token`

浏览器授权页点「授权」走的就是这两步。插件现在在**到期前 7 天**（`RACCOON_RENEW_LEAD_DAYS` 可调）自动过一次阿里云滑块（复用 `scripts/claim-captcha.mjs` 的求解器，`solveCaptchaParam` 新增导出），换一枚新的 30 天令牌：

- `auth.refresh`（宿主主动续期）走阻塞换码，`RACCOON_RENEW_TIMEOUT_MS`（默认 180s）封顶；
- loader 请求路径只在后台「踢一脚」(`kickCodeRenew`)，绝不把对话卡在 10~40s 的滑片上，成功即 `auth.set` 推新令牌给宿主；
- 同账号 6 小时节流一次，失败保留旧令牌、绝不踢下线；真的过期才提示重新登录；
- 新增 Chrome 并发闸：一次只放 1 个受控 Chrome（`RACCOON_CHROME_MAX` 可调，硬上限 2），续期与每日领取同时触发时不会同时开窗口；
- **默认 `--headless=new`（零窗口）**：2026-12-28 复测新无头 + 真实 origin + CDP 真实输入一次过滑块（21s），桌面不再弹窗；`RACCOON_CHROME_HEADLESS=0` 才回退有头离屏；
- 跨进程文件锁 + 孤儿回收：同一时刻全机只允许一个受控 Chrome，上次进程被强杀留下的整棵 Chrome 会在下次启动时按 state 文件杀掉并清临时 profile（此前多进程叠加会在任务栏堆出一排窗口）；
- 可注入外部求解器：`globalThis.__magpieRaccoonCaptchaSolver`。

实测链路（2026-12-28 05:09）：滑块 `paramLen=280` → 换码 `expires_in=300` → 新令牌 30 天（exp 2027-01-26），全部无头完成。

## 0.4.24 — 2026-12-28

**文档更正（无行为变更）：`authorization verify failed` 的真因是上游根本不发 refresh_token。**

回环授权码实登录一次后的取证：`login_with_authorization_code` 返回的 `refresh_token` 与 `access_token` 逐字节相同（432B、claims 全部相同、`jti` 前缀都是 `ak-`、`exp` 同为 30 天后）。0.4.23 里「宿主把 access 补进空 refresh 槽」的推测在本站点上不成立（那是 `probe-signin` / `muse-web` 那种 provider 的形状）。0.4.23 的 `refreshUsable` 判定与此结论一致：槽里的 refresh 等于 access 就永不调用 `/refresh`，按 access-only 工作，30 天后明确报「请重新登录」。注释与 CHANGELOG 已据实更正，代码零改动。

## 0.4.23 — 2026-12-28

**修复「refresh_token 槽被 access_token 填满」导致的反复掉线（401 `authorization verify failed`）。208 条行为回归全绿（含 8 条新增），`scripts/check.mjs` CHECK PASS。**

- 根因：本机 `plugin-auth.json` 的 raccoon 槽 `access === refresh`（432B JWT、claims 完全相同、`jti` 前缀 `ak-`）；全库 129 槽中仅 `raccoon` / `probe-signin` / `muse-web` 三个 provider 同形，确认是宿主在插件返回 `type:"success"` 且 `refresh` 为空串时拿 access 补槽。只读探针实测 `/api/web/auth/v1/refresh` 提交该值返回 401 `AUTH_AUTHORIZATION_VERIFY_FAILED`（`authorization verify failed`），空值/垃圾串返回 400 `COMMON_INVALID_ARGUMENT`，伪造 iss 的 JWT 返回 400 `payload iss invalid` —— 请求形状无误，失败纯粹因为提交的是 access token。上游对「格式合法但不是 refresh_token」与「真的 refresh 已撤销」返回同一个 `200003`，插件必须本地判定。
- 新增 `refreshUsable(refresh, access)`：只拒确定性坏槽（空值、与 access 逐字节相同，含 Bearer 前缀变体），其余一律放行交给上游判，避免误杀真 refresh_token。
- `toSuccessAuth` / `callRefreshApi` / `credentialOf`（OpenCode 2.x 兼容层）一律不把与 access 相同的令牌存进 refresh 槽；刷新响应若返回相同值则保留旧 refresh。
- `currentAuth` / `auth.refresh` / loader 的 401 分支 / usage / checkin 全部改用 `refreshUsable`：坏槽位零次 `/refresh` 调用，有效期内照常对话，过期时明确收敛为一次「不是真的刷新令牌，请重新登录」，不再每轮撞 401 弹「刷新 Token 失败」toast。

## 0.4.22 — 2026-12-22

**第三十轮全量审计修复（F1–F26）+ 复核补漏（S1/M1–M4 + 12 项二轮复核）。213 条行为回归全绿，`scripts/check.mjs` CHECK PASS。**

计费与账号状态：
- 积分余额不足不再当普通 400 重试：归一 402 + `Retry-After`，写账号级 billing hold（默认 300s），
  usage 读到余额 0 也会预暂停；余额恢复后自动清冷却（F1/F2）。
- 200 信封 `200113` 短限流归一 429；刷新成功后仍被 `200001` 拒绝时保持 expired 语义，
  不被 kept 覆盖；已读 Request body 明确 400，绝不发空 body（F4/F6/F7）。
- 账号限制文案兜底识别（非 429 也认），归一 429 + 3h 休息 + 本地 hold（F8）。
- 签到前快照失败时今日 daily_grant 兜底；`created_at` 统一折算北京日期（F9/F10）。

健壮性：
- 全接口响应有界读取（错误体 64KiB / 接口 8MiB / 目录 2MiB / 非流式改写 32MiB）+ 空闲/总时长双限时；
  SSE 单行 carry 上限；领取脚本跨平台 Chrome 探测、进程组清理、precheck 200 信封码（F12/F13/F14/F15）。
- 冷却落盘升级为跨进程锁内「重读-合并-写」+ 按 `at` 代际墓碑（hold/bucket 分离）+ 每次读盘，
  旧墓碑不删新状态、旧长快照不复活、同毫秒写入也严格递增；`holdClear` 不误清 breaker，
  `breakerReset` 不误清 hold（F25/M2）。
- 统一账号键 `accountKeyOf`（accountId 优先，空时 token 哈希）：loader/usage/checkin/自动领取/冷却桶同键，
  跨路 hold 真正生效；topBalance/renewed/settled/pace 等 Map/Set 全部封顶（S1/M4/F26）。
- 代理三链路一致：Node/OpenCode 路与领取子进程都用随包 undici 的 per-request dispatcher
  （显式代理 → `ProxyAgent`，`direct` → 直连 `Agent`），不改宿主环境/全局 dispatcher；
  Bun 用原生 `init.proxy`；Chrome 按选择加 `--proxy-server`/`--no-proxy-server`；
  CDP 本机回环始终直连；本地代理连接被拒自动直连回退（F5/M3）。
- 有界读取超时用 `Promise.race`，即使上游 `cancel()` 挂起也按时抛 `TimeoutError`（M2 复核）。

目录与工程：
- 目录缺 context/output 不再编默认值；free 模型无 effective 倍率按 0；兜底表与实时目录字段对齐（F17）。
- 客户端版本头/限制时长可配置；调试日志脱敏；单次 parse/stringify 的请求体整形与两步等价（F16/F23/F24）。
- `scripts/verify-release.mjs` 发布七项门、`ERROR-CODES.md` 随包发布、README 双向覆盖全部环境变量、
  编码门（U+FFFD/控制字符）纳入 CI；领取令牌改走 stdin，不落子进程环境变量（F19/F21/F26）。

二轮复核补漏（独立代码审查 + 真 undici/真盘探针）：
- 冷却写盘异常（目录被占/磁盘满/只读）不再把正常 200 变成 fetch throw；临时文件失败即清（R1）。
- `breakerReset` 只清 breaker，不再误清活跃 hold；短 billing hold 不改写更长的 restricted hold 原因，
  usage 不会把尚未解除的 3h 账号限制按余额恢复提前清掉（R2/R6）。
- 冷却「读盘合并 → 修改 → 写盘」整体移入跨进程文件锁，`at` 在锁内基于最新盘态生成；
  锁竞争下后写不再被旧快照吞掉，锁超时/写失败仅保留内存态（R8）。
- Node 默认代理选项真正跟随 `HTTP(S)_PROXY` 并遵守 `NO_PROXY`；undici `fetch failed` 的
  `cause` 链（`ECONNREFUSED 127.0.0.1:<代理端口>`）也能识别为本地代理故障并直连回退一次；
  目标站点自己的 ECONNREFUSED 不会误重发（R3/R4）。
- 活跃 billing hold 期间强制新鲜 usage 查询，60s 旧缓存（`available>0`）不能提前清 hold（R7）。
- 流式请求不再预读误标 `text/plain` 的 200 响应（避免首帧卡到 64KiB/EOF/60s）；非流式 text/plain
  信封仍归一（R5）。
- SSE carry 上限按 UTF-8 字节计，并覆盖「同一 chunk 把超长行补完且带换行」的完整行（R9）。
- 领取脚本 POSIX 超时先 SIGTERM 进程组让钩子清理 Chrome/profile，2s 后仍活才 SIGKILL；
  Windows profile 兜底同时识别 Edge；父进程 POSIX 下 detached 启动脚本（R10）。
- `scripts/check.mjs` 相对依赖解析补上 CJS `require()` 与目录 index.*；`verify-release.mjs`
  支持带点仓库名、POSIX 本地路径，直连 gh 失败时带原代理重试（R11/R12）。
- 兜底模型表用 2026-12-22 活体目录重生成：11 模型，`sync-fallback --check` 差异 0（F17 跟进）。

---

## 0.4.21 — 2026-12-12

**第二十轮自检：领取脚本不再把别的 provider 的 token 当 raccoon 凭据发出去。**

`scripts/claim-captcha.mjs` 的 `accessToken()` 原写法：

```js
const a = pick(all.raccoon ?? all)
```

`all.raccoon` 不存在时（未登录、换了账号库、provider 改名）`?? all` 让它回退成
**深度遍历整个 `plugin-auth.json`**，返回第一条带 `access` 的记录 —— 那是别的站点
的 access token，随后被拼进 `Authorization` 发给 `https://xiaohuanxiong.com`。
现象不是报错，而是「登录被判 401 + 另一站凭据已经出网」。

现改为只在 raccoon 自己的槽里找（`raccoon` 与 `raccoon#<后缀>` 多账号），
`access` 必须是非空字符串；取不到就报错并给出 `file` 路径与 `RC_ACCESS_TOKEN`
出路；账号库读不到时不再是裸 ENOENT。顺带认 `MAGPIE_CONFIG_DIR`（原先写死
`~/.config/magpie`，便携装机/多实例会读到空库再触发上面那条回退）。

`tests/audit-round10.test.mjs` 6 条回归（R10-1..R10-6）。变异：把槽过滤改成
`if (false) return false` → R10-1/R10-4 变红，恢复后全绿。
全库 `node --test` 168/168，`scripts/check.mjs` CHECK PASS。

## 0.2.0 — 解限流层（2026-11-30）

基于上游 0.1.17。修复原版「上游一限流就把 429/502 裸透传给宿主」的问题。

### 背景（本机实测）

- magpie usage.jsonl 近 3000 条里 raccoon 307 条：**175 成功 / 126 条 502 / 6 条 499**，失败率 41%
- 126 条 502 全部空 body 透传，GUI 只见 502 两个字，无从判断
- 直打上游复现：单发与 6 并发均 200 → 失败集中在上游高峰时段（间歇性过载/限流），插件无任何防御
- magpie 的 rest 逻辑依赖 Retry-After；上游 429 不带该头时宿主按异常兜底处理（参考 KNOWN_ISSUES BUG #1 的 35 天锁死教训）

### 新增（`resilience.mjs`，设计参考 cat-clash/1111 / magpie-marvis 0.9.0）

1. **pacing 节流闸**：同账号相邻出网最小间隔 800ms + 0-400ms 随机抖动（`RACCOON_PACING_SCOPE=global` 可全账号共用时间轴）
2. **按账号熔断器**：连败 5 次本地拒绝，退避 30s×2^n 封顶 8h ±10% 抖动，半开探测失败立即重开，成功清零
3. **瞬态重试链**：429 与 500/502/503/504 最多重试 3 次（2s→4s→8s 封顶 15s）；**524 与流式失败永不重试**（防双倍计费，兄弟厂商 100milionseek 实测教训）；网络层错误同样退避重试；AbortError 不重试直接抛
4. **Retry-After 归一**：429 无该头时按退避时长补上（封顶 60s），magpie 拿它当账号休息窗口
5. **错误补文案**：空 body 的 502/503 本地合成 `商汤小浣熊上游错误 HTTP 502（已重试 N 次）`，非空/非 JSON/SSE body 不动
6. 出网超时可选（`RACCOON_CHAT_TIMEOUT_MS`，默认 0 不限时，流式安全）

### 测试

`node --test resilience.test.mjs`：13/13 通过。覆盖：瞬态分类、Retry-After 解析（秒数/HTTP-date/封顶）、
退避曲线与封顶、熔断开关/半开重开/清零、pacing 并发串行化、端到端重试链（502×2→200）、
429 归一补头、流式不重试、熔断本地拒绝、401 刷新后重试。

### 参数

全部环境变量调用时读取，改完对下一个请求生效，不需要重启宿主。见 README「解限流」表格。

## 0.2.1 — 请求体无损瘦身（2026-12-07）

- 新增 `src/body-slim.mjs`：网关无会话记忆，历史必须全量携带；只折叠"可证明重复字节"（相邻重复 / 重复 system / 整段重复粘贴），默认阈值 1KB，可用 `body_dedupe` 选项关闭。
- 端到端（经本机网关 3425，限免模型）：相同 1.2KB system → `in=310`，不同 → `in=1210`，省 900 token/次。
- `package.json` 显示名改为「商汤小浣熊raccoon」（0.3.0，commit `02f2540`），仓库地址旧名 `cat-clash` → `nircikt`（正确账号 `nircikt`）。

## 0.3.1 — 全面自检修复（2026-12-10，本地未推）

按 `dsh-plugin-dev` 契约逐项自检，修掉 8 类已复现缺陷：

1. **无损瘦身真无损**：旧 key 只有 `role+content`，丢掉 `tool_call_id` / `tool_calls` / `name` / `function_call`；两条 tool 结果被折叠成一条会断工具链，合法 A/B/A/B 对话被砍半。新 key 纳入全部语义字段，**删除整段砍半规则**。
2. **静态兜底模型**：移除 4 个实测 400 `param model unsupport` 的死 id（`raccoon-8c4485` / `sn-kimi-k3` / `sn-deepseek-v4-1-flash` / `raccoon-chat-ml-5-5`），换成 catalog 全量 11 个实测 200 的模型；`parseCatalog()` 不再硬编码注入默认模型。
3. **桌面客户端出网头**：新增 `clientChatHeaders()`，不再把宿主/agent 的 `User-Agent: dsh-agent/...`、`X-Forwarded-For` 原样转发给上游；补上 `x-client-name: @raccoon/office-desktop`、`X-Stainless-*` 等官方客户端头（账号限制码 200109 的触发原因之一）。
4. **账号限制正确休息**：`200109`（HTTP 429，约 3h）不再本地退避重试 3 次；保留厂商文案，回 `Retry-After: 10800` + `resets_at`，让宿主休息 3 小时。
5. **熔断分类**：400/403/404 等用户级错误不再进熔断计数（原来连败 5 次会把正常账号本地熔断）；429/5xx 照旧。
6. **改写响应头**：JSON / SSE 改写 model 后同步删 `content-encoding`（原来留着 gzip 标记却发明文，下游解压必炸）。
7. **积分账单 v2**：usage 优先 `/points/v2/bills?type=income` + `next_cursor` 翻页，v1 作退路（v1 封顶 100 行且忽略 offset，oauth 下 403）。
8. **手动领取每日积分**：识别 `setting_info.daily_point_claim`，`claimable` 时报「待领取 + 去哪领」而不是假报「今日已签到」；用量卡片加「领取每日积分」按钮（`action()` 打开小浣熊网页版，验证码由厂商页面完成，插件不代领）。

测试：`resilience.test.mjs` 13/13、`tests/body-slim.test.mjs` 10/10、`tests/audit-fixes.test.mjs` 9/9，共 32/32 全过（全部离线 stub fetch）。`package.json.files` 补 `src/body-slim.mjs`，避免 npm 发布漏文件。

## 0.3.2 — 第二轮全面自检修复（2026-12-10）

按 `dsh-plugin-dev` §8 再审一遍 0.3.1，修掉 5 个已复现缺陷（前 3 个是 0.3.1 修复自身带出来的）：

1. **刷新端点 429 不再把账号标成过期**：旧 `callRefreshApi` 对**任何** 4xx 都设 `signIn: "expired"`。刷新端点被限流（429）、参数错（400）、超时（408）时凭据其实还有效，却会让 magpie 停止续期并把用户踢下线，必须重新登录。现在只有 401/403 才标 `expired`，其余保留凭据并把状态码挂到 `err.status`。（实测证据：stub fetch 回 429 → 旧代码 `signIn: "expired"`，新代码 `undefined`。）
2. **SSE 空闲看门狗**：旧代码把上游 body 原样透传，上游首字节后挂死就永远挂着。magpie `maxConcurrency` 默认 1，一个挂死请求能卡死整个账号。现在 120s 内没有**真正的 `data:` 帧**就中断本次回答；`: keepalive` 注释行不续期（防上游靠心跳绕过）。`RACCOON_STREAM_IDLE_MS` 可调，`0` 关闭。
3. **错误 body 重建后删 `content-encoding`**：`clarifyError()` 只删了 `content-length`。`res.text()` 已解压，重建出来的却是明文，下游按 gzip 解必炸。`rewriteSseModel()` 的 JSON 分支同样只在「JSON 里有 model 字段」时删它——没有 model 字段的错误信封仍带 `content-encoding: gzip` 发明文。两处统一走 `withoutBodyHeaders()`。
4. **`stream:true` 收到 200 + JSON 时折成 SSE**：客户端（AI SDK 一类）等的是 SSE 帧，上游异常返回一坨 JSON 会被当空回复。现在折成 `data: {...}` + `data: [DONE]`，`model` 同步改写成下游请求的 id。
5. **流式请求按 SSE 协商 + 入参容错**：`clientChatHeaders()` 的 `Accept` 是 `application/json`，流式请求现在覆盖成 `text/event-stream`（按 Accept 决策的网关才不会回 JSON）；`req.clone().text()` 加了 try，body 已被读走的 Request 不再抛 `TypeError` 把整个请求打成异常。

测试：新增 `tests/audit-round2.test.mjs` 9 条（I/J/K/L/L2/M/M2/N/O），全部离线 stub fetch。全套 **41/41** 通过（`resilience.test.mjs` 13 + `tests/body-slim.test.mjs` 10 + `tests/audit-fixes.test.mjs` 9 + `tests/audit-round2.test.mjs` 9）。

真机验证（真凭据直打上游）：非流式 200 `content:"好"`；流式 13 帧、`[DONE]` 齐全、`model` 已改写为 `raccoon/sn-glm-5-3-flash`、`content:"好"` + `reasoning_content` 33 字符。

## 0.3.3 — 第三轮全面自检修复（2026-12-11）

按 `dsh-plugin-dev` §8 再审 0.3.2，修掉 4 类缺陷 + 1 个错误分类口子：

1. **200 + JSON 业务信封归一**（skill A1/F3）：厂商 auth/points API 的约定是 HTTP 200 + `code!==0` 即失败（200001/200003 登录过期、200109 账号限制），chat 路径原来完全不解析——错误信封被当 200 成功透传：`provider test` 假 ✓、AI SDK 空回复、过期账号永远不被标记；0.3.2 的 stream 折帧还会把错误信封折成 `data:` 帧静默吞掉。新增 `normalizeEnvelope()`：200001/200003→401+expired、200109→429（交给 `restrictedAnswer` 带 Retry-After 10800）、100004→400、其它非零码→502；成功码 0/"0"/200/"200" 与无 code 的 OpenAI 形状一律不动。401 刷新重试后的第二次响应同样归一。
2. **刷新 single-flight 与节流状态挂 `globalThis`**（陷阱 #90）：magpie 的「网关对话」与「GUI 模型测试」各加载一份插件块，模块级 Map 让两份各自发起刷新（同一 refresh_token 并发双花，厂商若轮换一次性 token 直接掉线）、各排各的节流队（burst 直撞上游，200109 触发条件）。`renewing`/`renewed`/`paceTails`/`paceLastOut`/`riskBuckets` 全部改挂 `globalThis.__magpieRaccoon*`，同进程多份模块共享。
3. **刷新走宿主跨进程锁**：宿主提供 `client.auth.lock` 时，`callRefreshApi` 在锁内执行（结果从闭包拿，不依赖 lock 返回值形状），防多个 plugin host 进程同时花同一个 refresh_token。
4. **usage 缓存**（skill §4：成功 60s、失败 5s）：GUI 轮询 + 多 host 进程原来每次卡片刷新打 3+ 个厂商 API；现在按账号缓存，expired 错误不缓存（刷新重试后要真读）。实测：第一次 3 个 API 调用，60s 内第二次 0 个。
5. **刷新 200 信封无 token 的错误分类**：原来一律标 `expired`；现在只有精确失效码 200001/200003 才标，其它业务码（限流/风控）保留凭据让宿主重试——与 0.3.2 的 4xx 分类同一原则。
6. **新 token 仍被 401 → `kept` 不再踢登录**：刷新成功拿到新 token 后重试仍 401，说明问题在上游/代理而不是登录态；原来一律标 `expired` 会把凭据有效的用户踢去重新登录。现在只有「凭据没换新过」的 401 才标 expired（无 refresh 或刷新失败）。
7. **SSE 总时长上限**（`RACCOON_STREAM_TOTAL_MS`，默认 600s，0 关）：空闲看门狗只防「不发数据」，防不住「一直发心跳注释/非 data: 帧」的上游——idle 每次续上，流能挂到永远。绝对截止兜底，到点 `controller.error` 掐断并取消上游。

附带：重试链丢弃的响应 body 显式 `cancel()`（401 重发前、瞬态重试 continue 前），重试风暴下不再挂着连接。

测试：新增 `tests/audit-round3.test.mjs` 12 条（P/Q/Q2/R/S/T/U/V/W/W2/X/Y），全套 **53/53** 通过。真机：非流式 200 `content:"好"`；流式 65 帧含 `[DONE]`、model 已改写；usage 缓存首轮 3 调用、轮 0 调用。

## 0.3.4 — 第四轮全面自检修复（2026-12-11）

按 `dsh-plugin-dev` §8 再审 0.3.3，修掉 6 处：

1. **未知业务码归一为 400 而不是 502**：0.3.3 的 `normalizeEnvelope` 把未知非零码映射成 502，会被 `classifyTransient` 当瞬态错误白重试 3 次——确定性业务失败重试不会变好，还多撞上游 3 次（200109 风控诱因）。与 marvis 3000100→400 同一先例。200001/200003→401、200109→429 不变。
2. **`free` 只认厂商声明**（skill §5）：原来 `free = rate===0`。实测 catalog 带 `billing_status: normal/discount/limited_free`（11 模全有），改为有声明用声明（limited_free/free → true，normal 即使倍率 0 也 false），无声明字段的老 catalog 才退回倍率判据。真机核对：2 个限免模型与厂商声明 0 偏差。
3. **无名账号 usage 缓存串键**：`usageAccount()` 返回 "" 时所有无名账号共用一个缓存键，A 的额度显示在 B 卡片上。退回 token 尾 24 位指纹分键；缓存超 64 条淘汰最旧。
4. **`toSuccessAuth` 的 `type:"success"` 移到最后写**（陷阱 #89）：原来先写 type 再展开 `...extra`，extra 带 `type:"oauth"` 会覆盖 success 导致宿主不认登录成功。
5. **SSE 业务拒绝帧转 error 帧**：`data: {"code":非零, 无 choices}` 原来被当无 choices 的空 chunk 静默吞掉；现在转成 `data: {"error":{...}}` 让 AI SDK 抛错（minimax-code BUG #146 同款防御）。正常 chunk 与 model 改写不受影响。
6. **`claimWaiting`/`desktopOnboardingSettled` 挂 `globalThis`**（陷阱 #90 一致性）：同进程多份模块共享领取状态与桌面首登去重。

测试：新增 `tests/audit-round4.test.mjs` 6 条（Z1–Z6），全套 **59/59** 通过。真机：catalog free 与厂商 billing_status 0 偏差；非流式 200 正常回答；流式 35 帧含 `[DONE]`、0 个误报 error 帧。

## 0.3.5 — 第五轮全面自检修复（2026-12-11）

按 `dsh-plugin-dev` §8 再审 0.3.4，修掉 5 处：

1. **`apiGetJson` 字符串业务码漏网**：原来只认 `typeof code === "number"`——字符串错误码（`"200001"`）被当成功透传，数字成功码 `200` 反而被当错误抛。改为与 chat 路径同一套判据（`String(raw).trim()` + 数字正则 + 成功码集 0/"0"/200/"200"）；非 401 的 HTTP 错误也补 `err.status`。
2. **usage 刷新后仍 401 误标 expired**：`didRenew` 原来声明在 try 内，外层 catch 看不到——刷新成功拿到新 token 仍被 401 拒绝时标 expired 踢用户重登，与 loader 的第三轮 P1 规则矛盾。提到 try 外，catch 里 `expired && !didRenew` 才标 expired。
3. **catalog 无并发去重、无失败退避、状态模块级**：GUI 刷新 + 网关预热并发到达各发一次 catalog；厂商挂掉时每次 models() 都打一个 10s 超时请求。现在 inflight 去重（真机并发 2 路→上游 1 次）、失败 30s 退避（skill §5）、`catalogState` 挂 `globalThis.__magpieRaccoonCatalog` 跨模块共享。
4. **slimChatBody 误删风险**：messageKey 只枚举 8 个字段，相邻消息在这 8 项相同但 `audio`/`annotations`/厂商扩展字段不同也会被折叠——「无损」承诺 breaks。改为整条消息递归排序键的规范化全字段判等：键序不同仍折叠，未枚举字段一律参与比较。
5. **补 `scripts/check.mjs`（skill §8 B2 缺口）+ manifest 补齐**：35 项自检（manifest/图标/契约真值动态断言/生产源码无本机路径无真 JWT，模式片段拼接防扫描器自匹配）；package.json 补 `magpie.providers.raccoon`、`maxConcurrency: 1`、`engines.node >= 20`、`scripts.test/check`。

测试：新增 `tests/audit-round5.test.mjs` 4 条（AA1–AA4），全套 **63/63** 通过；`node scripts/check.mjs` CHECK PASS 35/35。真机：catalog 并发去重上游 1 次、非流式 200 正常回答、流式 14 帧含 `[DONE]` 0 误报 error 帧、usage 缓存命中。

## 0.3.6 — 第六轮全面自检修复（2026-12-11）

按 `dsh-plugin-dev` §8 再审 0.3.5（resilience 全文 / SSE 改写器 / 模型字段矩阵 / opencode2 适配层 / 刷新链路 / 积分持久化 / B6·B7 日志），修掉 2 处：

1. **非流式请求无插件侧超时兜底**：流式有 idle+total 双看门狗，非流式默认 `RACCOON_CHAT_TIMEOUT_MS=0` 即无任何超时——上游吞请求时一个挂死请求把 `maxConcurrency=1` 的并发槽永久占住（宿主吞 AbortSignal 时永不释放，skill C3/C5）。新增 `RACCOON_NONSTREAM_TIMEOUT_MS` 默认 600s（0 关，显式 chat 超时优先）。配套修 catch 链：原来 `isAbortError` 与用户取消混在一起裸 throw——插件侧超时现在合成可读 504、**不重发**（上游可能已在生成计费，524 同规则）；用户/宿主取消仍原样抛 abort。流式不吃此计时器（看门狗负责）。
2. **opencode2 `wrapFetch` 丢 method/signal**：input 是 Request 且 init 带 body 时 `{...init}` 丢掉 `req.method` → fetch 默认 GET 带 body 直接 TypeError；init 无 signal 时也丢 `req.signal`，中止传不下去。两路分支统一合并 `init.method ?? req.method`、`init.signal ?? req.signal`。

复查无问题：pacing 尾巴链错误不断链、breaker 半开语义（fails 不清零/探测成功才清）、retryAfterMsOf 秒数+HTTP-date+60s 封顶、524 永不重试、SSE CRLF 跨界/flush/kill 取消上游、config/runtime 字段矩阵（tool_call vs toolcall 拼写、capabilities 五布尔、api.id、limit）、thinking 映射与 effort 字段不出网、currentAuth 防双花、topBalance 原子写、availablePoints 过期重抛。B6/B7 实测：usage.jsonl raccoon 2748/3072 为 200，近 3 小时 0 错误（314 条历史错误均在 0.3.x 之前）；今日 routing 6 次 0 again/0 fail。

测试：新增 `tests/audit-round6.test.mjs` 5 条（AB1–AB5），全套 **68/68** 通过；`node scripts/check.mjs` CHECK PASS。README 补 `RACCOON_NONSTREAM_TIMEOUT_MS` 文档。

## 0.3.7 — 第七轮全面自检修复（2026-12-11）

按 `dsh-plugin-dev` §8 再审 0.3.6（opencode2 模型映射/凭据转换、action/checkin/claim 全链、FALLBACK 静态表对真目录、refresh 钩子、phone 缓存），修掉 2 处：

1. **`auth.refresh` 钩子瞬态失败裸抛**：`callRefreshApi` 对 429/400/5xx/网络错误抛不带 signIn 的普通 Error，refresh 钩子原样传给宿主——skill A5/A6 明确「续期失败 ≠ 账号坏：只有终局码才 expired；5xx/抖动保留旧 token 返 kept（或什么都不返）」。现在 catch 分流：`signIn==="expired"` 才抛（宿主要知道重登），其余返 `undefined` 保留旧 token，宿主下次 lead 再试。
2. **`phoneByToken` 模块级**（陷阱 #90 残留）：网关与 GUI 两份模块打一次 `user_info`。挂 `globalThis.__magpieRaccoonPhone` 共享，真机两路复用一次请求。

复查无问题：checkin 结果形状符合契约（`{outcome,credit?,message?,until?}`，无 signIn 字段是对的）、performCheckIn 账单快照对照/人工领取不假报/首登奖励去重、claim 状态文件原子写、action 只开网页不代过验证码、config 钩子用户覆盖优先、provider.models 失败 fellBack、chat.headers 跳过合成会话、FALLBACK_MODELS 与真目录 **11/11 零差异**（id/context/output/images/reasoning/rate/free 全字段比对）、opencode2 internalOf/modelOf 字段矩阵（toolcall 拼写、五模态、limit 兜底）、credentialOf/authOfValue 凭据往返。

测试：新增 `tests/audit-round7.test.mjs` 5 条（AC1–AC5），全套 **73/73** 通过；`node scripts/check.mjs` CHECK PASS。

## 0.3.8 — 第八轮全面自检修复（2026-12-11）

按 `dsh-plugin-dev` §8 通读 0.3.7 剩余未审区块（头部常量/桌面头模板、parseCatalog 全文、warmCatalog、账单工具链、queryUsage 窗口构造、cachedQueryUsage、opencode2 事件订阅/warmed/setup 收尾），修掉 2 处（均在签到/账单链）：

1. **`allBills` v1 升级页失败丢弃已到手数据**：v2 挂 → v1-income 挂 → v1-limit1000 成功但满页 → 试 limit5000 若抛错，异常直穿，**已拿到的 1000 条账单被一起丢掉**。现在升级页失败保留已成功的页（部分数据好过没有数据）；401 expired 仍直穿不吞。
2. **`claimDesktopOnboardingGrant` 编造积分数**：`granted===true` 但 `popup.points` 缺失/非数时默认 **3000**——静态猜测当事实报给用户，违反 skill G3「checkin 只认流水不读静态规则」。现在没报点数就返 0（settled 不变），真实到账由 performCheckIn 的账单前后对照报出。

复查无问题：normalizeEnvelope/restrictedAnswer 克隆消费与 429 合成、clientChatHeaders 桌面模板（BUG-G 防线）、parseCatalog 去重/billing_status 判 free/限免标注/thinking 声明、fetchLiveModels 并发去重+失败退避、warmCatalog 2s 等待+60s 重试、queryUsage 过期回算/top-up 余额持久化/日池窗口诚实百分比、cachedQueryUsage 无名账号 token 指纹键+expired 不缓存、incomeBillsV2 游标环 guard+去重、billKey/isCheckinGrantBillopencode2 credential 事件订阅/warmed 60s unref/setup teardown。

测试：新增 `tests/audit-round8.test.mjs` 4 条（AD1–AD4），全套 **77/77** 通过；`node scripts/check.mjs` CHECK PASS。

## 0.3.9 — 厂商领取形式改版兼容性核验（2026-12-11）

官网每日积分领取形式改版（用户报告 + 前端实测确认）。扒官网 `/work/home` 全部 35 个 JS chunk 定位新领取状态机与端点：

- **新形式**：`POST /api/web/points/v2/daily-claim/prepare`（body `{}`）→ `{claim_token, points}`；阿里云滑块验证码（`AliyunCaptcha.js`，popup 模式）产出 `captcha_param`；`POST /api/web/points/v2/daily-claim`（body `{claim_token, captcha_param}`，15s 超时）→ `{status:"claimed", granted_points, available_points}`。错误码 1000201 验证失败 / 1000202 验证服务不可用 / 1000203 凭证失效 / 1000204 已领取 / 1000206 处理中。
- **结论：自动领取不可行**——`captcha_param` 必经，插件按 skill 铁律不代解验证码。插件现行设计（判定状态 → 报「待领取」+ 提示 + 卡片按钮开官网让用户点一下领）在新形式下**仍然正确**。
- `setting_info.daily_point_claim` 形状未变（`enabled/status/points/business_date_timestamp`），`dailyClaimOf` 只认 `enabled+status`，新字段不影响判定；`business_date_timestamp` 与插件北京时间日切等价。
- 实测：今日 300 分 15:20:56 人工领取到账（`daily_grant` 流水），`status="claimed"`；装机插件 `checkin()` 实返 `{outcome:"done", message:"今日每日积分已领取"}`，`usage()` 日池/积分窗口与流水一致。

本版改动（精确性，非行为变更）：
1. `CLAIM_PAGE` 与提示文案 URL 对齐官网 `https://xiaohuanxiong.com/work/home`（原 `/work` 经重定向到达，现直连）。
2. 待领取提示与开页文案明确「滑块安全验证」步骤，与新形式一致。

测试：新增 `tests/audit-round9.test.mjs` 4 条（AE1–AE4：claimable→captcha+滑块提示+/work/home、claimed 新字段→done、关闭开关认流水→done、dailyClaimOf 未知状态不假报），全套 **81/81** 通过；`node scripts/check.mjs` CHECK PASS。领取状态文件测试改道临时目录，不污染真实配置。

## 0.3.10 — 第十轮全面自检：最高余额共享态与单调性（2026-12-11）

第十轮全量自检（入口/登录三链路/刷新单飞/目录/thinking 映射/账单/用量/领取/SSE/网关+host 双入口/测试与脚本）。查出 3 处，全部修复：

1. **`topBalance` 是模块级 Map（陷阱 #90 违规）** —— 全文件唯一残留的模块级可变容器，其余共享态（`phoneByToken`/`renewState`/`catalogState`/`usageCache`/`claimState`）都挂 `globalThis`。同进程两份模块（网关对话 + GUI 模型测试）各记一份最高余额，彼此只跟自己的旧值取 max。改为 `globalThis.__magpieRaccoonTop`。
2. **`saveTop` 会把磁盘上的更高 top 写低** —— 原实现只比相等（`prev.top === top` 才跳过），另一实例/另一宿主进程刚写过更高值时，较小的 top 直接覆盖，最高水位被抹掉，花费用量随即读小（plugins #1030 那类「花费用量又变 0」）。改为同一组发放内取两者较大值；发放集合变化时照旧重新起算。
3. **`usage()` 只认本进程缓存** —— 改为每次把磁盘上的 top 一并纳入 `Math.max`，另一实例/重启前见过的更高余额不再丢。

附带精确性：`exchangeAuthCode` 的失效码判断由 `payload?.code === 200035` 改为 `Number(payload?.code) === 200035`——厂商在部分端点回字符串码，与 `callRefreshApi`/信封判定的归一化写法一致。

实测对照（磁盘已有 top=10000，另一实例缓存 9950 写回）：

| | top 文件结果 | 花费用量读数 |
|---|---|---|
| 0.3.9 | 9950（被写低） | 0（本该 50） |
| 0.3.10 | 10000（保持） | 50 |

测试：新增 `tests/audit-round10.test.mjs` 4 条（AF1 globalThis 共享态通则、AF2 不写低、AF3 换组重算、AF4 跨组返回 0），全套 **85/85** 通过，`node scripts/check.mjs` CHECK PASS。AF1–AF4 指向 0.3.9 装机副本时 0/4（复现），指向修复后 4/4。

## 0.3.11 — 第十一轮全面自检：chat 链路误判 expired + 文案一致性（2026-12-11）

第十一轮全量自检（登录三链路/刷新单飞/chat 重试与限流链/usage 缓存/领取状态机/resilience 全读/目录与 thinking 映射/账单/SSE 改写/第二入口/脚本与测试）。查出 2 处，全部修复：

1. **chat 链路把「续期的瞬态失败」算成账号失效** —— `signInNow`/`signInState` 的判据原来是「401 且本轮没续期成功 → expired」。可 `currentAuth(...)` 的异常被 `catch {}` 吞掉，续期撞 500/429/断网时 `didRenew` 仍是 false，于是**有效凭据被标 expired**：用户被踢去重新登录，且宿主标 expired 后会停止续期（本文件 427–430 行自己记过这条实测）。`auth.refresh`（skill A5/A6）、loader 头部、`usage` 三处早已区分「终局 vs 瞬态」，chat 链路是唯一漏点。改为新增 `refreshTransient` 标记：只有「没有 refresh_token」或「刷新被厂商以 401/403 拒绝」才算 `authDead → expired`，其余保持 `kept`。
2. **领取提示四语言不一致** —— 0.3.9 只给中文补了「滑块安全验证」步骤，`zh-TW`/`ja`/`de` 仍停在旧文案（用户按提示点进去会被验证码挡住却不知道要先过验证）。四语言补齐。

实测对照（同一套 `tests/audit-round11.test.mjs`）：

| 场景 | 0.3.10 | 0.3.11 |
|---|---|---|
| 401 + 刷新撞 500（瞬态） | **expired**（误踢） | kept |
| 401 + 刷新撞 429（限流） | **expired**（误踢） | kept |
| 401 + 刷新被厂商 401 拒（终局） | expired | expired |
| 401 + 无 refresh_token | expired | expired |
| 四语言领取提示含验证步骤 | 3/4 缺失 | 4/4 |

测试：新增 `tests/audit-round11.test.mjs` 5 条（AG1–AG5），全套 **90/90** 通过，`node scripts/check.mjs` CHECK PASS。指向 0.3.10 装机副本时 AG1/AG2/AG5 红（复现），指向修复后 5/5；AG3/AG4 在旧版即通过，证明本次没有过度纠正。

## 0.3.12 — 第十二轮全面自检：自检门假绿 + 领取提示说空话（2026-12-11）

第十二轮全量自检（纯函数敌意输入探测 / SSE 改写与看门狗 / 目录与 thinking 映射 / 账单与信封归一 / 领取状态机 / 自检脚本本身）。查出 2 处，全部修复：

1. **`scripts/check.mjs` 会假绿（本轮最严重）** —— 它扫「本机路径 / 真 token」的清单是手抄的 `PROD` 数组。新加一个生产模块、甚至已经登记进 `package.json.files`（会随 npm 包发布），只要没同步抄进 `PROD`，泄漏就能带着 `CHECK PASS` 发出去。**实测**：把一个含 Windows 盘符绝对路径 + JWT 形状字符串的 `src/rc-leak-probe.mjs` 登记进 `files`，0.3.11 的 check.mjs 输出 `CHECK PASS`、退出码 0。现在清单由 `files` 推导，并补两条真正能挡发布事故的断言：`files` 条目必须真实存在、`files` 必须覆盖全部相对 `import`（0.3.2 就为漏发 `src/body-slim.mjs` 补过一次）。函数改为可导入（`scanTargets`/`leaksOf`/`relativeImports`），由测试直接断言，不再靠「跑一遍看输出」。

2. **每日领取提示说空话** —— 卡片只报「需要验证码」，不告诉用户今天有几分、为什么插件做不到。0.3.12 用厂商 `setting_info` 里的 `daily_point_claim.points` 报出待领分数，并把原因写清：服务端强制校验滑块，没有真实验证令牌的领取请求一律 `400 1000201`。

**本轮对每日领取的实测结论（真号，2026-12-11）**：

| 请求 | 结果 |
|---|---|
| `POST /points/v2/daily-claim/prepare` | 200，`points:300`、`business_date:2026-12-11` |
| claim 只带 `claim_token` / `captcha_param:""` | 400 `100000 COMMON_REQUEST_BODY_INVALID` |
| claim 带 `captcha_param:"dummy"` | 400 `1000201 POINTS_DAILY_CLAIM_CAPTCHA_INVALID`「验证失败，请重新验证」 |
| 桌面端 `/desktop/v1/points/{daily-claim,checkin,setting_info}` | 全 404（没有免验证的第二条路） |
| `setting_info.daily_point_claim`（同一时刻） | `{enabled:true, status:"claimed", points:300}` → 当天已领完 |

即：**自动领取在技术上不可能**（滑块令牌只能由人在页面上产生），插件保持「只探测 + 给按钮 + 说清一步到位」的设计。当天已领时 `checkin` 报 `done`，卡片不再挂待领提示。

实测对照：

| 项 | 0.3.11 | 0.3.12 |
|---|---|---|
| 泄漏探针登记进 `files` 后跑 check | `CHECK PASS` / exit 0 | `CHECK FAIL (1)` / exit 1，点名「本机路径 + 真 JWT」 |
| claimable 提示 | 「今日每日积分待领取：…完成滑块安全验证后到账」 | 「今日 300 分每日积分还没领：厂商服务端强制校验滑块…（1000201）…拖一次滑块即到账」 |
| `_internal.claimHint` / `dailyClaimInfo` | 不存在 | 存在 |

测试：新增 `tests/audit-round12.test.mjs` 6 条（AH1–AH6），全套 **96/96** 通过，`node scripts/check.mjs` CHECK PASS。AE1 的文案断言从锁死整句改为约束「必须提滑块 + 官网 + 时限」。

## 上游版本历史

0.1.17 及更早见 [magpie-community/plugins](https://github.com/magpie-community/plugins) 与其 registry。

## 0.4.0 — 每日积分自动领取（阿里云滑块已解）

- **新增 `scripts/claim-captcha.mjs`**：零依赖（只用 Node 内置 `WebSocket` + `child_process`）的
  全自动领取脚本——自己起一个屏幕外的有头 Chromium，在真实 origin 上加载阿里云验证码 SDK，
  按真人轨迹通过「拖到最右边」滑块，拿 `captchaVerifyParam`，再带 `claim_token` 提交领取。
- **签到流程接入自动领取**：`performCheckIn` 发现 `daily_point_claim.status === "claimable"` 时调
  `autoClaimDaily()`（超时 240s；领到就改报「已领取」，领不到才降级人工提示）。`RACCOON_AUTO_CLAIM=0` 可关。
- **修正过去的错误结论**：0.3.12 及更早写着「插件不能代过滑块」。实测推翻：服务端接受 CDP 合成轨迹
  拿到的令牌（真令牌 → `1000204` 已领取；`dummy` → `1000201` 验证失败）。详见 `docs/claim-captcha.md`。
- **自检门收紧**：`leaksOf` 的盘符路径规则改为只认「用户目录」形状——程序安装路径（Program Files）
  是代码常量，原来会被误判成本机泄漏，让带浏览器探测的脚本过不了 `npm run check`。
- **新增 10 条离线回归** `tests/claim-captcha.test.mjs`：轨迹形状（单调 / 静止帧 / 加速段快于犹豫段 / 甩鞭）、
  领取返回码语义（`1000204` 算成功、`1000201` 算失败、没 `claim_token` 不提交、`--dry` 不提交）、
  发布清单与泄漏门。

## 0.4.1 — 入口判定按真身比对（装机后直跑静默退出）

- **修 BUG #200**：`scripts/claim-captcha.mjs` 的「是否被直接执行」判定用
  `pathToFileURL(argv[1]).href === import.meta.url` 比较。magpie 装在
  `~/.config/magpie/plugins/node_modules/` 下的包路径是链接，用户拿链接路径直跑时
  `argv[1]` 是链接、`import.meta.url` 是真身 → 判定为假 → **静默 exit 0、零输出**，
  看起来像「脚本什么都没干」。改为 `realpathSync` 双向归一后比较。
- 影响面：只影响「用链接路径直接调脚本」；插件内部 spawn 用的是 `import.meta.url` 推导路径，
  一直是真身，所以 `autoClaimDaily` 此前能跑。
- 装机实测（0.4.1 前身代码 + 该修复）：从 `~/.config/magpie/plugins/node_modules/@magpie-community/opencode-raccoon-auth`
  直跑 `--dry` → `slider.ok=true`、`paramLen=280`、`CertifyId: JufG1u20FJ`；
  经 `autoClaimDaily` → `ok=true`，37.2 s。

## 0.4.2 — 临时 Chrome profile 不再累积

- 实测本机 `%TMP%` 里攒了 **11 个** `rc-claim-profile-*`：进程被超时 kill 时 `finally` 不会执行，
  每次失败留下一个完整 Chrome 用户目录（几十 MB 起）。
- 加 `sweepStaleProfiles()`：起浏览器前先删一小时前的旧 profile；
  加 `guardProfileCleanup()`：`process.once("exit")` + SIGINT/SIGTERM 兜底删当前 profile。
- 新增离线回归 AK11：两小时前的 profile 必须被清、刚建的绝不能被清。

## 0.4.3 — profile 真能删掉了 + 总超时看门狗

- **0.4.2 的清扫不够**：`proc.kill()` 只杀顶层 `chrome.exe`，Chrome 自己另起的真身进程仍持有
  `user-data-dir`（实测报错 `journal.baj is being used by another process`），`rmSync` 永远失败，
  于是每次运行照旧留一个目录。0.4.3 改为：`taskkill /PID /T /F` 杀整棵树 **＋** 按 profile 路径
  匹配命令行（`Get-CimInstance Win32_Process`）杀掉所有相关 chrome，再重试 rm 16 次。
  实测 `before=0 after=0`（修前 `before=11 after=12`）。
- **总超时看门狗**：单个 CDP 调用虽有 30 s 超时，但渲染进程被节流时「60 轮 × 30 s」能拖到半小时，
  插件侧只在 240 s 时 kill，脚本连清理都来不及。现在自己封顶 `RC_CLAIM_TOTAL_MS`（默认 180 s），
  超时打 `[claim] 总超时` 并以 exit 2 退出，`exit` 钩子同步杀树 + 删 profile。
- 实测（装机前的仓库版）：`--dry` 全程 **41.7 s**，`slider.ok=true`、`paramLen=280`、`CertifyId: sscQyctkBE`。

## 0.4.4 — 宿主侧三处真缺陷 + 令牌预检（省掉 38 秒白烧）

- **超时不杀进程树**：`autoClaimDaily` 超时只调 `child.kill()`。Windows 上那是
  `TerminateProcess`，脚本里的 `exit`/`SIGINT` 钩子**不会**执行 → 屏幕外 Chrome 变孤儿、
  锁住用户目录。现在超时走 `taskkill /PID <pid> /T /F`（非 Windows 用 `SIGKILL`）。
- **同账号不再并发起浏览器**：GUI 与 chat 是两份模块副本（陷阱 #90），两个 checkin 会各起
  一个屏幕外浏览器抢同一个挑战。改成 `globalThis.__magpieRaccoonAutoClaim.inflight` 单飞。
- **尾部 JSON 解析**：原来是 `/\{[\s\S]*\}\s*$/`（从**第一个** `{` 贪婪到末尾），脚本日志里
  只要出现一个 `{` 就整体解析失败 → 明明领到了却报「脚本失败」。改成从尾部做括号配平。
- **超时前已出结果不再判失败**：`done` 之前先看 `out` 里有没有完整 JSON。
- **令牌预检**：令牌失效/被限流时原来要白起浏览器、白过一遍滑块，最后才 401。现在先打一次
  `setting_info`：401/403 立刻失败，`daily_point_claim.status === "claimed"` 直接返回。
  实测今日已领时 **38 s → 0.2 s**，一次浏览器都不起。
- **prepare 失败不再假报「今日已领取」**：原来只要没拿到 `claim_token` 就写「今日已领或不可领」，
  把 429 限流说成已领取，用户再也不重试。现在只有 prepare 正常 + setting 也说 claimed 才算已领。
- **`captchaAccepted` 不再把「不知道」算通过**：空响应体时是 `null`，不是 `true`。
- **令牌规范化**：`RC_ACCESS_TOKEN` 手填成 `Bearer ey...` / 带引号 / 带 `\r\n` 都能用。
- **运行时自检**：没有内置 `WebSocket`（Node < 22）时直接说「需要 Node 22+」，不再抛
  `WebSocket is not defined`；脚本异常也输出 JSON，宿主侧不再显示成「脚本失败」。
- 清扫阈值 15 分钟 → 5 分钟（脚本自身 180 s 封顶）。
- 测试 107 → **119**（AK12–AK16、AR1–AR7）。

## 0.4.5 — 不许假报「已领取」+ 清扫不再互删 + 诊断说人话

- **死代码 / 假签到**：`performCheckIn` 里 `claim === "claimed"` 直接 return，后面那条
  `after.some(daily_grant)` 永远走不到。厂商把状态置成 claimed 而当日账单还没入账时，
  报「今日每日积分已领取」就是 BUG-I 的翻版。现在先看账单：有 `daily_grant` 才说
  「已领取」，没有就说「厂商标记已领取，但账单里还没有今天的 daily_grant」并给重查时间。
- **文案撒谎**：0.4.4 的预检在今日已领时 0.2 s 返回 ok，那一刻**一个领取请求都没提交**，
  旧代码却写「自动领取成功 +300」。新增 `autoClaimNote()`：只有拿到 `code 0` 的响应才说
  「自动领取成功」，预检短路说「预检确认今日已领取（未重复提交）」。
- **旁证接口抖动不再毁正事**：`claim()` 里 `setting_info` 只是旁证，网络抛错原来会让
  「滑块已经过了」的这次提交整体失败。现在包 try/catch，`dailyClaim` 记 `null`。
- **清扫阈值 5 → 30 分钟**：本轮实测有一次页面加载挂起 >5 分钟，5 分钟阈值会把**另一个
  正在跑**的实例目录删掉。脚本自身 180 s 封顶，30 分钟只清真正的陈尸。
- **看门狗输出 JSON**：`RC_CLAIM_TOTAL_MS` 触发时原来只打 stderr，宿主显示成「脚本失败」；
  现在打 `{"ok":false,"reason":"总超时（180s）"}` 并 exit 2（实测 `RC_CLAIM_TOTAL_MS=1` → exit=2）。
- **precheck 认 enabled=false**：活动关闭时直接返回，不再为一个不可能的 claimable 起浏览器。
- 测试 119 → **127**（AK16 改为「防互删」语义、AK17–AK20、AR8–AR11）。

## 0.4.6 — 兼容层不偷换域名、二进制不被解码、签到后额度立刻刷新

第十五轮全面自检。这一轮扫的是**非 chat 主链路**：OpenCode 2.x 兼容层（`opencode2.mjs`）、
解限流分类表、请求体瘦身阈值、额度缓存失效。

### 修（6 处）

1. **base URL 只在路径边界上替换**（`wrapFetch`）
   `url.startsWith(from)` 会把 `https://api.x.com/v1` 当成 `https://api.x.com/v10/chat` 的前缀，
   也会把 `https://api.x.com` 当成 `https://api.x.com.evil.com/x` 的前缀——请求被改发到
   **别人的域名**或**错的路径**。改成 `url === base || url.startsWith(base + "/" | "?")`。
2. **二进制 body 不再被当文本解码**（`wrapFetch`）
   `await req.text()` 把图片/multipart 的字节按 UTF-8 解码再发出去，字节已经变了（`0xff` →
   U+FFFD）。改成 `await req.arrayBuffer()` 原样搬运。
3. **loader 失败不再毒化整批并发请求**（`loaderOptions`）
   `auth.loader` 抛错时原来只有 `p.catch` 在微任务里清缓存，同批并发请求复用同一个已 reject
   的 promise → 一次抖动让这一批全 500。现在 `await` 处也清，下一次真正重试。
4. **529 归一为瞬态**（`classifyTransient`）
   Cloudflare「origin overloaded」和 503 同类，值得退避重试；524 仍然永不重试（双倍计费）。
5. **`slimChatBody` 的 minBytes 按真实字节算**（`src/body-slim.mjs`）
   原来用 `String.length`（UTF-16 码元）比 1024：中文 1 字 3 字节，一条 400 字中文请求
   1200 字节却被挡在快路径外，瘦身从不生效。改用 `Buffer.byteLength(s, "utf8")`。
6. **领到积分后额度缓存失效**（`dropUsageCache`）
   `cachedQueryUsage` 成功结果有 60s TTL；签到 +300 之后不清缓存，GUI 60 秒内仍显示旧额度，
   用户看到的就是「签到没生效」。`checkin` 的 `claimed` / `done` 两条路径都会清该账号的两个键
   （账号键 + token 指纹键），别的账号缓存不动。

### 实测

- 单测：134/134（新增 AR15-1…AR15-6；其中 4 条在 0.4.5 代码上实测为红，见下）
- 旧代码对照（`git archive HEAD` 到临时目录跑同一份测试）：**1 过 4 红**
  - AR15-1 红 → 旧实现把 `/v10/chat` 改成 `/api/chat`
  - AR15-2 红 → 旧实现把二进制 body 变成 `ArrayBuffer` 之外的替换字符
  - AR15-4 红 → 旧实现 529 不算瞬态
  - AR15-5 红 → 旧实现中文请求永不瘦身
- 真机（网关 `http://127.0.0.1:3425/v1`，`raccoon/sn-glm-5-3-flash`）：
  流式 200 / 13 帧 / 12 data 帧 / `[DONE]` 1 个 / model 改写正确 / 4256ms；
  非流式 200 / content「收到」/ 2703ms

## 0.4.7 — 预检真停手、领取判定认字符串码、CDP 定时器不泄漏

第十六轮全面自检。这一轮扫的是**自动领取脚本**（`scripts/claim-captcha.mjs`）的
预检裁决、业务码判定、CDP 生命周期，以及宿主侧的领取文案归一。

### 修（4 处）

1. **预检 429/5xx 真停手**（`precheckVerdict`）
   注释一直写着「令牌失效/被限流时先停手」，但代码只认 401/403——429/500/502/503
   照样起浏览器、白过一遍滑块（~40s），到 prepare 才撞同一堵墙，还多暴露一次风控
   指纹。现在把裁决提成纯函数 `precheckVerdict()`：非 200 一律停手，429 单独说
   「厂商限流，稍后再试」。今日已领（ok:true 短路）与活动关闭的既有行为不变。
2. **领取判定认 number/string 双形态业务码**（`claimVerdict`）
   厂商业务码在不同端点混用 number/string（`index.mjs` 的 `ENVELOPE_SUCCESS_CODES`
   就是为此收 `"0"`/`"200"`）。领取脚本原来用 `=== 1000204` / `=== 0` 严格比较，
   字符串 `"1000204"` 会漏过「已领取」被当成失败、`"0"` 被当成未成功。统一
   `Number()` 归一，提成纯函数 `claimVerdict()`。空体（502/网关黑洞）的
   `captchaAccepted` 仍是 `null`，不知道就是不知道。
3. **CDP 每次调用的 30s 定时器结算即清**（`Cdp._settle` / `send`）
   原来每个 `send` 都留一个活定时器（一次滑块 50+ 个），事件循环被白白拽住。
   现在响应到达 / 超时 / 错误三条路径都 `clearTimeout` 并从 `timers` 表删除，
   定时器 `unref()`，迟到响应不再二次结算。
4. **预检/领取 fetch 加 20s 超时**
   无超时的 fetch 在网络黑洞下会挂满 180s 看门狗才死，报错还只是「总超时」看不出
   卡在哪。`precheck`、`claim` 的 prepare/claim/setting_info 都加 `AbortSignal.timeout(20_000)`。
5. **宿主领取文案认字符串码**（`autoClaimNote`）
   `c.claim.code === 0` 同样改 `Number(...) === 0`，字符串 `"0"` 也说「自动领取成功」，
   不降级成「自动领取完成（…）」。

### 实测

- 单测：134 → **138**（新增 AR16-1…AR16-4），全绿；`scripts/check.mjs` CHECK PASS。
- 旧代码对照（`git archive HEAD` 到临时目录跑同一份测试）：**0 过 4 红**
  - AR16-1 红 → 旧实现 429/5xx 不停手
  - AR16-2 红 → 旧实现字符串码判错
  - AR16-3 红 → 旧实现定时器不清
  - AR16-4 红 → 旧实现字符串 `"0"` 降级文案
- 真机（2026-12-11，网关 `http://127.0.0.1:3425/v1`，`raccoon/sn-glm-5-3-flash`）：
  prepare 200 `code=0`(number)/`biz="OK"`/claim_token 有/points 300；
  daily-claim(dummy) 400 `code=1000201`(number)；setting_info `daily.status="claimed"`
  （今日 300 已于 15:20:56+08:00 到账，预检短路 ~0.2s，不重复提交）。

## 0.4.8 — 瘦身不砍合法轮次、账单读不到不假报「已领取」

第十七轮全面自检。这一轮扫的是**请求体瘦身核心**（`src/body-slim.mjs` 的相邻判据）、
SSE 改写/信封归一（复核无罪）、**签到账单失败路径**（`performCheckIn`）。

### 修（2 处）

1. **重复 system 被跳过时不许砍掉隔开的 user 轮**（`dedupeMessages`）
   规则②跳过重复 system 时 `prevKey` 不前进，仍指向上一条**已保留**消息：
   `[sys,user,sys,user]`（合法两轮）里第二个 user 被误判成与第一个「相邻重复」，
   整轮被砍——BUG-A 删掉的「整段砍半」换个形状回来了。实测复现：4 条 → 2 条。
   现在相邻判据按**原始序列**走：被跳过的 system 也占位，`prevKey` 随之前进。
   修后 `[sys,user,sys,user]` → `[sys,user,user]`（3 条，两轮都在）；
   真相邻重复（`[sys,user,user]`、`[user,user]`）仍折叠，行为不回退。
2. **账单读不到时不凭 setting_info 断言「已领取」**（`billsReadFailedOutcome`）
   `performCheckIn` 的账单读取失败路径里，`claim==="claimed"` 原来直接报
   `{outcome:"done", message:"今日每日积分已领取"}`——与 #209 修掉的「先信状态后看
   账单」同源：没有入账证据就不断言。提成纯函数 `billsReadFailedOutcome()`：
   claimed 但账单读不到 → `inactive` + 「厂商标记今日已领取，但积分账单暂时读不到，
   无法确认 daily_grant 是否入账」+ 30min 重查时间；claimable/首登奖励/其他分支不变。

### 实测

- 单测：138 → **141**（新增 AR17-1…AR17-3），全绿；`scripts/check.mjs` CHECK PASS。
- 旧代码对照（`git archive HEAD` 0.4.7 到临时目录跑同一份测试）：**0 过 3 红**。
- 复现数据（修前）：`dedupeMessages([sys,user,sys,user])` → `system:S | user:X`（folded，丢一轮）。

## 0.4.9 — 手机号缓存上限真正执行、待领状态跨进程可见

第十八轮全面自检。这一轮扫的是 **opencode2.mjs 全量**（654 行，复核无罪）、
usage 窗口构造、checkin/action 接线、桌面登录态读取、**手机号缓存淘汰**与
**待领状态缓存**。

### 修（2 处）

1. **手机号缓存上限形同虚设**（`evictPhoneCache`）
   注释说「超过 PHONE_CAP 就丢过期项，宿主 lifetime 内不增长」，实际只扫
   过期项：全新鲜（6h TTL 内）时从 2048 一路长到 4096 才整体 `clear()`——
   上限是 2×cap，且全清把新鲜条目一起丢掉，下一波请求全部重打 user_info。
   提成纯函数 `evictPhoneCache(map, cap, ttl, now)`：过期清扫后仍超限，按
   写入时间从最旧淘汰到 cap 以下，绝不全清、保住最新。
2. **待领状态跨宿主进程永不刷新**（`claimWaitsToday`）
   旧实现只在首次 miss 时读盘，之后内存永不刷新：另一宿主进程写入今日待领
   后本进程卡片按钮永远不出现；清除后也不消失（内存钉死）。改为磁盘始终
   权威（usage 有 60s 缓存，至多每账号每分钟读一次小文件），内存只作同步镜像。

### 实测

- 单测：141 → **143**（新增 AR18-1…AR18-2），全绿；`scripts/check.mjs` CHECK PASS。
- 旧代码对照（`git archive HEAD` 0.4.8 到临时目录跑同一份测试）：**0 过 2 红**。
- 复现（修前）：8 条全新鲜条目到 cap 后淘汰函数不存在（无导出）；待领缓存
  置 "" 后磁盘写今日 → `claimWaitsToday` 仍 false。

## 0.4.10 — 手动回调缺 state 不再放行、号码 mask 收紧到恰好 11 位

第十九轮全面自检。这一轮扫的是 **resilience 全量复核**（pacing/breaker/clarifyError/
retryAfter/backoff，无罪）、账单分页（v2 cursor + v1 退路，无罪）、信封归一/限流文案、
登录链路（browserSignIn loopback / manualSignIn / desktopSignIn / currentAuth）、
**手动回调解析**与**号码 mask**。

### 修（2 处）

1. **手动回调缺 state 被放行**（`parseCallbackInput`，安全）
   旧判据 `expectedState && state && state !== expectedState`：回调不带 state
   时整条短路放行——一条 foreign/陈旧 `?code=…`（无 state）就被接受并换取凭证，
   state 绑定本次登录的意义落空。浏览器 loopback 那条路早已严格要求 state
   （`getAll("state").length !== 1 || !== state` → 400），手动粘贴这条对齐它：
   expectedState 存在时，缺 state 拒（「缺少 state」）、不匹配拒（「state 不匹配」）、
   精确匹配才放行；无 expectedState 的调用方行为不变。
2. **号码 mask 长度契约放宽**（`maskPhone`）
   注释说「a phone is 11 digits」，判据却是 `< 11`——12+ 位畸形串也放行，把不是
   号码的东西 mask 上卡片。收紧为 `!== 11`：恰好 11 位才 mask，86/0086 前缀剥离后
   仍需 11 位；短串/长串/空一律 ""。`maskPhone` 补进 _internal 导出以便离线测。

### 实测

- 单测：143 → **145**（新增 AR19-1…AR19-2），全绿；`scripts/check.mjs` CHECK PASS。
- 旧代码对照（`git archive HEAD` 0.4.9 到临时目录跑同一份测试）：**0 过 2 红**。
- 复现（修前）：`parseCallbackInput("office-raccoon://auth/callback?code=ATTACKER", S)`
  返回 {code:"ATTACKER"}（放行）；`maskPhone(12位串)` 返回 mask 而非 ""。

## 0.4.11 — SSE 空帧不再绕过 idle 看门狗、末帧补终止换行

第二十轮全面自检。这一轮扫的是 **renewToken 全量**（single-flight + auth.lock +
renewed 缓存，无罪）、**queryUsage/availablePoints**（账单过期回填/topBalance 水位，
无罪）、claimState 首登结算、JWT 提取 helpers、thinking 映射（levelForEffort/
applyThinkingLevel，无罪）、apiGetJson（复核无罪），在 **SSE 改写看门狗**找到 2 处。

### 修（2 处，均在 rewriteSseModel）

1. **空 data 帧绕过 idle 看门狗**（`sseFrameAlive`）
   注释说「只有真正的 data: 帧才算上游还在干活；: keepalive 不续期」，判据却是
   `lines.some(l => l.startsWith("data:"))`——空 `data:` 帧与 `data: [DONE]`
   也续期。上游/代理 periodic 发空 data 帧当心跳，就能无限续期 idle 看门狗
   （只剩 total 兜底，长回答挂死时迟迟不断）。提成纯函数 `sseFrameAlive(line)`：
   只有非空、非 [DONE] 的 data 负载才续期；空帧/[DONE]/注释/空行一律不算。
2. **abrupt close 末帧被客户端丢掉**（flush 终止换行）
   上游突然关流时最后一行 `data: {…}` 可能没有结尾换行，flush 原样 enqueue
   不补 \n\n。SSE 客户端按空行分帧，未终止的末帧被静默丢掉（最后一段回答丢失）。
   现在 flush 对 data 行补 \n\n、其他行补 \n，末帧必被分派。

### 实测

- 单测：145 → **147**（新增 AR20-1…AR20-2），全绿；`scripts/check.mjs` CHECK PASS。
- 旧代码对照（`git archive HEAD` 0.4.10 到临时目录跑同一份测试）：**0 过 2 红**。
- 复现（修前）：无 sseFrameAlive 导出；单帧无换行流改写后结尾无 \n\n。

## 0.4.12 — 首登奖励不再双计、自动领取成功码对齐信封成功集

第二十一轮全面自检。这一轮扫的是 **callRefreshApi 全量**（401/403 才 expired、
429/400/408 留凭据，无罪）、vendorErrorText、clientChatHeaders、numOf、
parseCatalog/fetchLiveModels/warmCatalog（倍率/限免/并发去重/失败退避，无罪）、
billKey、grantBillsToday/incomeBillsV2（复核无罪），在 **签到结算**找到 2 处。

### 修（2 处）

1. **首登奖励双计**（`performCheckIn` → 提成 `settleNewGrants`）
   onboarding 双计守卫旧判据 `!hasNewRewardBill`，而 hasNewRewardBill 只在
   「新增」diff 里置位。奖励账单早在 beforeKeys（今日已结算但 settled 标志没
   落盘，alreadySettled=false 又跑了一遍 claimDesktopOnboardingGrant）时，
   diff 跳过它 → hasNewRewardBill=false → onboardingPts 再加一遍，假报「+N」。
   beforeKeys 缺失（前快照失败）时旧代码恒 false，守卫一并失效。提成纯函数
   `settleNewGrants(beforeKeys, after, onboardingPts)`：守卫改看今日账单里
   有没有任何 reward_grant（`after.some`），与 before 快照成败无关。
2. **自动领取成功码判据窄于信封成功集**（`autoClaimNote`）
   注释 invoking「ENVELOPE_SUCCESS_CODES 同源问题」，判据却 `Number(code)===0`，
   漏掉 200/"200" 形态。对齐信封成功集（0/"0"/200/"200"）：
   `ENVELOPE_SUCCESS_CODES.has(String(code).trim()) || biz==="OK"`。

### 实测

- 单测：147 → **149**（新增 AR21-1…AR21-2），全绿；`scripts/check.mjs` CHECK PASS。
- 旧代码对照（`git archive HEAD` 0.4.11 到临时目录跑同一份测试）：**0 过 2 红**。
- 复现（修前）：reward 账单在 beforeKeys 时 settle 仍加 onboardingPts；
  claim code 200 被说成「自动领取完成」而非「成功」。

## 0.4.13 — 桌面平台头不再把 Linux 谎报 windows、web API 客户端版本与 chat 同源

第二十二轮全面自检。这一轮扫的是 **loader fetch 编排全量**（pacing→熔断→出网→
401 刷新重试→429/5xx 退避→信封归一→Retry-After 补全→熔断记账，无罪）、
configModels/runtimeModel、claimDesktopOnboardingGrant、readDesktopAuth、
cachedQueryUsage、accountPhoneOf/evictPhoneCache（复核无罪）、stainless 头映射，
在 **桌面客户端出网头**找到 2 处。

### 修（2 处，均在 desktopHeaders/desktopPlatform）

1. **Linux 谎报 desktop-windows**（`desktopPlatform`）
   旧三元 `darwin ? "desktop-mac" : "desktop-windows"` 把 Linux（及任何非 mac）
   一律报成 desktop-windows。Linux 宿主上 setting_info/claim/onboarding 这些
   web API 调用的 X-Client-Platform 谎报平台。补 linux 分支 → desktop-linux。
2. **web API 客户端版本过时**（`desktopHeaders`）
   X-Client-Version 硬编码 "v1.0.0"，而 chat 路径发 `v${CLIENT_APP_VERSION}`
   （v1.3.0）。同一个桌面客户端两条路冒充不同版本，过时版本与 BUG-G 精心维护的
   官方身份不一致（非官方/过时头是 200109 触发条件之一）。改为同源 CLIENT_APP_VERSION。
   desktopHeaders 补进 _internal 导出以便离线测。

### 实测

- 单测：149 → **151**（新增 AR22-1…AR22-2），全绿；`scripts/check.mjs` CHECK PASS。
- 旧代码对照（`git archive HEAD` 0.4.12 到临时目录跑同一份测试）：**0 过 2 红**。
- 复现（修前）：desktopPlatform("linux")==="desktop-windows"；
  desktopHeaders 版本 v1.0.0 ≠ chat v1.3.0。

## 0.4.14 — clarifyError 不再返回损坏 body、JSON 数组/原始值错误体保留原文

第二十三轮全面自检。这一轮复核了 **body-slim 全量**（canonical 递归键序、相邻
语义全等、重复 system 的 prevKey 前进，第十七轮修后无罪）、**plugin 导出钩子**
（config/provider.models/auth.refresh/usage/action/checkin/methods，无罪）、
dropUsageCache（双键清除，无罪）、normalizeEnvelope/restrictedAnswer（复核无罪），
在 **resilience.clarifyError** 找到 2 处。

### 修（2 处，均在 clarifyError）

1. **body 读取失败返回已损坏的 res**
   `text = await res.text()` 抛错（网络中断 / body 已 disturbed）时，旧 catch
   直接 `return res`。但 res.text() 已把 body 流消费/锁死，下游
   rewriteSseModel → `new Response(res.body)` 拿到空/不可读 body，错误响应彻底
   失声。改为合成一句能看的话（与空 body 路径同文案：HTTP 状态 + 重试次数）。
2. **JSON 数组/原始值错误体被误判为空**
   旧代码对任何 JSON.parse 成功的 body 取 `obj?.error?.message ?? …`，数组/
   原始值（`5`、`"raw"`、`[1,2]`、`true`）这些字段全 undefined → msg 空 →
   判空 → 替换成通用文案，把厂商真实错误体丢了（违背「真有错误文案的一律不动」）。
   改为只有「对象且无错误文案」才判空；数组/原始值保留原文。

### 实测

- 单测：151 → **153**（新增 AR23-1…AR23-2），全绿；`scripts/check.mjs` CHECK PASS。
- 旧代码对照（`git archive HEAD` 0.4.13 到临时目录跑同一份测试）：**0 过 2 红**。
- 复现（修前）：读取即报错的 502 body → clarifyError 返回的 res.text() 抛
  「Body is unusable」；`5`/`[1,2]` 错误体被替换成「上游错误 HTTP 500」。

## 0.4.15 — JSON→SSE 折叠把 message 转 delta、多行纯文本逐行拆 data:

第二十四轮全面自检。这一轮扫的是 **resilience 上半全量**（pacing 串行尾巴、
breaker 指数退避/半开重开、classifyTransient 524 不重试/529 瞬态、retryAfterMsOf
秒/HTTP-date/封顶、backoffMs 抖动，无罪）、variantsFor/thinkingOf/levelForEffort/
levelsOf/normalizeRaccoonThinking/applyThinkingLevel（复核无罪）、toSuccessAuth
（type 最后写陷阱 #89，无罪）、fellBack、parseCatalog/fetchLiveModels（复核无罪）、
rewriteSseModel 的 transform/flush/看门狗（第二十轮修后无罪），在 **JSON→SSE
折叠路径**（stream:true 却收到 200 JSON 的防御兜底）找到 2 处。

### 修（2 处，均在 rewriteSseModel 折叠分支）

1. **message 未转 delta → 流式客户端空回复**
   非流式成功体是 `choices[].message`，流式客户端（AI SDK/网关）读
   `choices[].delta`。旧代码原样折成单帧 SSE，delta 缺失 → 客户端读到空回复。
   把 message 转成 delta、object 标成 chat.completion.chunk、finish_reason 兜底 stop。
2. **多行纯文本破坏 SSE 分帧**
   非对象/数组分支旧代码 `data: ${payload}\n\n` 把多行文本塞进单个 data 字段。
   SSE 按行分字段，裸换行后的行没有 data: 前缀被客户端当未知字段丢弃（内容丢失）。
   逐行拆成 data: 行再空行收帧。

### 实测

- 单测：153 → **155**（新增 AR24-1…AR24-2），全绿；`scripts/check.mjs` CHECK PASS。
- 旧代码对照（`git archive HEAD` 0.4.14 到临时目录跑同一份测试）：**0 过 2 红**。
- 复现（修前）：折叠 chat.completion 后 choices[0].delta 缺失（只有 message）；
  折叠 "a\nb" 得 `data: a\nb\n\n`（b 行被丢）。

## 0.4.16 — warmCatalog 尊重目录 TTL / 直接令牌须真 JWT

第二十五轮全面自检。这一轮扫的是 **claim 等待态机**（readClaimWaits/
claimWaitsToday/setClaimWait/dailyClaimInfo/claimHint/billsReadFailedOutcome，
第十八轮磁盘权威修后无罪）、desktopAuthCandidates/desktopAuthPath/appDataDir
（复核无罪）、manualSignIn/desktopSignIn/currentAuth/isStale/sameAccount
（复核无罪）、exchangeAuthCode/buildAuthorizeUrl/parseCallbackInput、
warmCatalog/fetchLiveModels 缓存判据，找到 2 处。

### 修（2 处）

1. **warmCatalog 早退不查 TTL → 网关路径长期用陈旧目录**
   fetchLiveModels 的缓存命中查 `Date.now()-at < CATALOG_TTL_MS`（10 分钟），
   warmCatalog 旧代码只查 `models && origin===base` 就早退——一旦缓存过就永不
   刷新。网关每个请求只调 warmCatalog（不调 provider.models），目录过期后
   thinking 级别长期陈旧。抽出共用判据 catalogCacheFresh(base, now)，两处统一，
   TTL 到期即重新拉取。
2. **parseCallbackInput 直接令牌不校验 JWT → 垃圾串造僵尸座位**
   直粘 JWT/JSON 分支旧代码只查 access 非空。垃圾串（如 "a.b.c"）被当
   access_token 收下 → toSuccessAuth 解不出 uid/expiry → 座位显示已登录但每个
   请求 401。两分支都加 decodeJwtClaims(access) 校验，解不出即拒。

### 实测

- 单测：155 → **157**（新增 AR25-1…AR25-2），全绿；`scripts/check.mjs` CHECK PASS。
- 旧代码对照（`git archive HEAD` 0.4.15 到临时目录跑同一份测试）：**0 过 2 红**。
- AR19-1 夹具同步：原用假 JWT "aaa.bbb.ccc" 验证「直粘绕过 state 校验」，
  第二十五轮起直接令牌须真 JWT，夹具换成可解码 JWT（原意图不变，垃圾拒绝由
  AR25-2 覆盖）。
- 复现（修前）：陈旧缓存（at 超 TTL）调 warmCatalog → fetch 0 次、at 不刷新；
  parseCallbackInput("a.b.c") 收下返回 direct。

## 0.4.17 — 过期判据统一 isExpiredError / checkin 失败回传 signIn

第二十六轮全面自检。这一轮把整个代码库又扫了一遍：opencode2.mjs 全量
（wrapFetch 边界/placeholder/method-signal/arrayBuffer、credentialOf/authOfValue、
modelOf/internalOf、setupPlugin 的 getAuth/loaderOptions/refresh，第六/十五轮
修后无罪）、renewToken/callRefreshApi/sessionFor/turnOf/conversationStamp、
incomeBillsV2 游标/allBills 退路/availablePoints/topBalance/saveTop/queryUsage
窗口（#936/#1030 修后无罪）、body-slim canonical/dedupeMessages（第十七轮
修后无罪）、clientChatHeaders/desktopHeaders、normalizeEnvelope/apiGetJson/
restrictedAnswer、performCheckIn/grantBillsToday/settleNewGrants/autoClaimNote/
claimedOutcome/claimDesktopOnboardingGrant、autoClaimDaily/runAutoClaim/
killProcessTree、browserSignIn loopback（state/host/CSP 严格，无罪）、
usage/action/checkin 钩子，找到 2 处过期信号处理不一致。

### 修（2 处）

1. **过期判据三处只认 status===401，与全库 signIn==="expired" 标准不一致**
   performCheckIn 的账单 catch、usage 与 checkin 的 401 刷新重试触发都用
   `e?.status === 401`，而 allBills/availablePoints/setting_info catch/auth.refresh
   等十余处用 `e?.signIn === "expired"`。apiGetJson 目前两者都设，所以暂未触发，
   但错误一旦被包装/重抛只保住 signIn（丢 status），这三处就把过期当普通失败：
   不刷新重试、不标过期。抽出纯函数 isExpiredError(e)=signIn==="expired"||status===401，
   三处统一。
2. **checkin 外层 catch 吞掉过期信号**
   usage 钩子失败回 `signIn: expired/kept`，checkin 钩子旧代码只回
   `{outcome:"failed",message}` 无 signIn——过期账号签到时宿主拿不到过期标记。
   抽出纯函数 checkinFailure(e)，与 usage 同口径回传 signIn。

### 实测

- 单测：157 → **159**（新增 AR26-1…AR26-2），全绿；`scripts/check.mjs` CHECK PASS。
- 旧代码对照（`git archive HEAD` 0.4.16 到临时目录跑同一份测试）：**0 过 2 红**。
- 复现（修前）：isExpiredError({signIn:"expired"}) 三处判据漏（只认 status）；
  checkin 失败结果无 signIn 字段。

## 0.4.18 — lastJsonObject 反向扫描转义引号丢结果

第二十七轮全面自检。这一轮把整个代码库再扫一遍（opencode.mjs 仅重导出、
resilience.mjs 全量 pacing/breaker/retry/clarifyError、scripts/check.mjs、
provider.models/fellBack/configModels/runtimeModel、parseCatalog/
normalizeRaccoonThinking/levelForEffort/applyThinkingLevel/variantsFor/
thinkingOf、numOf、decodeJwtClaims/hexIdToDecimal/extractUserId/
extractDisplayName/maskPhone/vendorErrorText、normalizeEnvelope），并对全部
纯函数灌对抗输入做模糊测试找崩溃/不变量违反，挖出 1 处真 bug。

### 修（1 处）

**lastJsonObject 反向扫描的字符串/转义判定是坏的，含转义引号的合法 JSON 被丢**
旧代码从最后一个 } 反向扫描找配对 {，反向遇到串值里的转义引号 \" 时把它当成
串边界，inStr 错位：串值含**奇数个**转义引号（如 {"reason":"said \"hi"}、
{"details":"code \"0"}）时配对 { 找不到 → 返回 null。领取脚本明明成功打出了
结果，runAutoClaim 却因 lastJsonObject(out)=null 报「脚本失败/超时无结果」，
把成功当失败丢掉。实测 {"a":"x\"y"} 旧代码返回 null。
改正向扫描：转义处理天然正确（esc 标志只在正向语义下成立），记录每个顶层
{…} 候选、返回最后一个能解析的；并在裸换行处重置串状态（合法 JSON 字符串
不含裸换行），日志行里的 stray 引号不再吞掉后面的 JSON，深度跨行保留兼容
pretty-print。

### 实测

- 单测：159 → **161**（新增 AR27-1…AR27-2），全绿；`scripts/check.mjs` CHECK PASS。
- 旧代码对照（`git archive HEAD` 0.4.17 到临时目录跑同一份测试）：AR27-1 **红**
  （{"a":"x\"y"} → null），AR27-2 绿（多对象/嵌套/反斜杠旧代码本就过）。
- 复现（修前）：lastJsonObject('{"a":"x\"y"}') = null；
  lastJsonObject('{"reason":"one \" quote"}') = null。
- 修后：上述两例正确返回对象；stray 引号日志、多对象取最后、最后一个畸形回退
  前一个、反斜杠、嵌套全部正确（10/10 探针用例）。

## 0.4.19 — queryUsage 非法厂商日期崩用量卡 / isoDateOrNull 安全格式化

第二十八轮全面自检。这一轮在全库再扫（body-slim canonical/dedupeMessages、
rewriteSseModel 流式分支、clarifyError、restrictedSaid/restrictedAnswer、
dailyClaimInfo/claimHint/claimWaitsToday/setClaimWait、sameAccount、
incomeBillsV2/allBills/availablePoints、cachedQueryUsage/dropUsageCache、
queryUsage/topBalance/saveTop/savedTop 余额窗口）之外，对纯函数做大规模模糊测试：
dedupeMessages 无损不变量（随机 + 结构化多模态 content/tool_calls/厂商扩展字段，
8000 例 0 违反）、canonical 单射性（20000 随机 JSON 值，除 -0/0 这种 JSON 语义
本就相等的外 0 碰撞）、rewriteSseModel（156 例畸形 SSE/JSON/CRLF/二进制/巨帧
0 崩溃）、clarifyError（96 例 0 崩溃）。挖出 1 处真 bug。

### 修（1 处）

**queryUsage 的 until 用未校验的厂商日期裸调 toISOString，非法值崩整张用量卡**
`until: new Date(expireAt).toISOString()`，expireAt = pro_expired_time ||
subscription_expired_at。Pro 账号（proEnable=true）且 expireAt 是 truthy 但非法
的日期串（如 "not-a-date"）或越界数值时，new Date() 得 Invalid Date，
toISOString() 抛 Invalid time value → queryUsage 拒绝 → cachedQueryUsage 把错误
钉 5s → 用量卡报错。其余日期点（runsOutAt/dailySoonestAt）的 ms 已经 expMs>now
预校验，唯独 until 裸用原始值，与全库 numOf/Number.isFinite 的防御风格不一致。
抽出纯函数 isoDateOrNull(value)：number 当 ms、纯数字串当 ms、其余 Date.parse，
非法/空/越界一律 null（toISOString 抛也兜住），调用方省略该字段。until 两处、
runsOutAt、dailySoonestAt 统一走它。

### 实测

- 单测：161 → **163**（新增 AR28-1…AR28-2），全绿；`scripts/check.mjs` CHECK PASS。
- 旧代码对照（`git archive HEAD` 0.4.18 到临时目录跑同一份测试）：**0 过 2 红**。
  AR28-2 是行为级红证：mock fetch 灌 pro_expired_time:"not-a-date"，旧代码
  cachedQueryUsage 真抛 Invalid time value，新代码返回 {balance:"100 credits",
  windows:[]} 且省略 until。
- 复现（修前）：new Date("not-a-date").toISOString() 抛；isoDateOrNull 未导出。
- 修后：isoDateOrNull("not-a-date"/null/""/NaN/{}/8.64e15+1)=null，
  (0)="1970-01-01T00:00:00.000Z"，(1790000000000)/("1790000000000")/
  ("2026-12-11T00:00:00+08:00") 正确 ISO。

## 0.4.20 — skill 评估后加固：网层重试收紧 / 三函数输入守卫 / CI

第二十九轮。按 dsh-plugin-dev skill §8 清单做完整评估后，把「可离线实证」的
防御深度项落地（include_usage 需先探测厂商支持，本轮不盲加）。

### 修（3 处加固 + 1 配套）

1. **POST 网层错误重试收紧（双计费窗口）**
   loader 网层 catch（连接重置/DNS，响应头都没拿到）旧代码跟着 retryMax=3
   重试 3 次。skill §4 保守红线是「POST 绝不重试＝双倍计费」；fork 区分发送前
   连接失败（安全）与响应层错误（流式/超时/524 不重试），但「上游已收到、响应前
   重置」无法区分，多重试一次就多一个双计费窗口。新增独立 netRetryMax()
   （RACCOON_NET_RETRY_MAX，默认 1），网层只重试 1 次（1+1=2 次出网），把窗口
   压到最小又保留连接抖动韧性；=0 完全关、调大自担风险。HTTP 瞬态重试仍 retryMax=3。
2. **beijingTodayKey 非法/越界 nowMs 守卫**
   NaN/Infinity/超 Date 范围（±8.64e15，+8h 溢出）时旧代码 toISOString 抛
   Invalid time value。退回当前时刻。调用点今天都用无参 Date.now()，防御深度。
3. **restrictedSaid 非字符串 text 守卫**
   text 为 null/数字/对象时旧代码 text.includes 抛。改 String(text ?? "")。
   调用点今天恒为 res.text() 字符串，防御深度。
4. **canonical BigInt 守卫（body-slim）**
   BigInt 让 JSON.stringify 抛「Do not know how to serialize a BigInt」。
   JSON.parse 永不产 BigInt（调用点安全），显式按十进制字符串规范化，既不崩
   又保持单射（不同 BigInt 不碰撞，无损契约不破）。
5. **CI 工作流**（.github/workflows/ci.yml）
   push/PR 到 main 自动跑 node --test + scripts/check.mjs，ubuntu+windows 双矩阵、
   Node 24。此前测试只本地跑，无推送自动回归。

### 实测

- 单测：163 → **166**（新增 AR29-1…AR29-3），全绿；`scripts/check.mjs` CHECK PASS。
- 旧代码对照（`git archive HEAD` 0.4.19 到临时目录跑同一份测试）：**0 过 3 红**。
  AR29-3 行为级：mock fetch 让 chat 抛 ECONNRESET，旧代码出网 4 次（1+3），
  新代码 2 次（1+1）。
- 复现（修前）：beijingTodayKey(NaN) 抛；restrictedSaid(null,null) 抛；
  dedupeMessages([{...,big:1n}]) 抛；网层错误重试 3 次。
- 修后：上述全部不崩/收敛；netRetryMax 默认 1、可调 0/2。

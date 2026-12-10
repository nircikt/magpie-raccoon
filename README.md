OpenCode & Magpie provider plugin for **SenseTime Raccoon (商汤小浣熊, `xiaohuanxiong.com`)**.

> **fork（nircikt/magpie-raccoon）**：基于 magpie-community/plugins `packages/raccoon` v0.1.17，
> 新增**解限流层**（0.2.0）。原版把上游 429/502 裸透传给宿主（实测 307 条请求 126 条 502 全部
> 原样失败），本 fork 参考 [cat-clash/1111](https://github.com/cat-clash/1111)
> （magpie-marvis 0.9.0）实测有效的方案加了四道防线，见下方「解限流」。

## 解限流（0.2.0 新增）

| 防线 | 行为 | 默认 |
|---|---|---|
| pacing 节流闸 | 同账号相邻两次出网强制最小间隔 + 随机抖动，把请求摊开不撞频率窗口 | 800ms + 0-400ms 抖动 |
| 熔断器 | 连续失败达阈值后本地直接拒绝（不浪费积分也不加重上游过载），指数退避，半开探测失败立即重开，成功即清零 | 阈值 5，退避基数 30s，封顶 8h |
| 瞬态重试 | 429 与 500/502/503/504 按指数退避自动重试；**524 不重试**（防上游已生成、双倍计费）；**流式请求失败不重试**（同因） | 最多 3 次，退避 2s→4s→8s 封顶 15s |
| Retry-After 归一 | 上游 429 不带 Retry-After 时按退避时长补一个；空 body 的 502/503 补可读错误文案 | 上限 60s |

全部可用环境变量调（改完对下一个请求生效，**不用重启宿主**）：

```powershell
$env:RACCOON_MIN_REQUEST_INTERVAL_MS = "800"   # 同账号最小出网间隔（0 关闭）
$env:RACCOON_REQUEST_JITTER_MS       = "400"   # 随机抖动
$env:RACCOON_PACING_SCOPE            = "account" # 或 "global" 全账号共用一条时间轴
$env:RACCOON_RISK_THRESHOLD          = "5"     # 连败几次熔断（0 关闭）
$env:RACCOON_RISK_COOLDOWN_MS        = "30000" # 熔断退避基数
$env:RACCOON_RISK_COOLDOWN_MAX_MS    = "28800000" # 退避封顶（8h）
$env:RACCOON_RISK_SCOPE              = "account" # 或 "global"
$env:RACCOON_RETRY_MAX               = "3"     # 瞬态错误重试次数（0 关闭）
$env:RACCOON_RETRY_BASE_MS           = "2000"  # 退避基数
$env:RACCOON_RETRY_CAP_MS            = "15000" # 退避封顶
$env:RACCOON_RETRY_AFTER_CAP_MS      = "60000" # 上游 Retry-After 采纳上限
$env:RACCOON_CHAT_TIMEOUT_MS         = "0"     # 出网超时（0 = 不限时，流式安全）
$env:RACCOON_NONSTREAM_TIMEOUT_MS    = "600000" # 非流式兜底超时：防挂死请求占满并发槽（0 关闭）
$env:RACCOON_STREAM_IDLE_MS          = "120000" # SSE 空闲看门狗：多久没有 data: 帧就中断��0 关闭）
$env:RACCOON_STREAM_TOTAL_MS         = "600000" # SSE 总时长上限：到点必断，防心跳挂流（0 关闭）
```

`RACCOON_CHAT_TIMEOUT_MS` 管的是**出网总时长**（默认不限，避免掐断长流式回答）；
`RACCOON_STREAM_IDLE_MS` 管的是**首字节之后停摆**——上游挂死时 magpie 的
`maxConcurrency`（默认 1）会被一个请求占满，整个账号卡住。看门狗只认真实的
`data:` 帧，`: keepalive` 注释行不续期，所以上游靠发心跳绕不过去。
`RACCOON_STREAM_TOTAL_MS` 是**绝对截止**兜底：就算上游一直发帧把空闲计时
续上，到总时长也强制掐断（0.3.3 新增）。
`RACCOON_NONSTREAM_TIMEOUT_MS` 是非流式的同类兜底（0.3.6 新增）：流式有双看门狗，
非流式原来默认无任何插件侧超时，上游吞请求时并发槽被永久占住。到点合成可读
504，**不重发**（上游可能已在生成计费，524 同规则）；用户/宿主主动取消仍原样
抛 abort，不被吞成 504。显式 `RACCOON_CHAT_TIMEOUT_MS` 优先于它。

全部参数调用时读取：插件开着的时候改环境变量，下一个请求立刻按新值走。
## 积分与计费（0.3.0 新增）

小浣熊按**输入 token** 计积分（不是按次）。2026-12-07 实测（sn-deepseek-v4-1-flash-1017，倍率 0.25）：

| 请求 | prompt token | 扣分 |
|---|---|---|
| 短问答 | 35 | 约 1 |
| 32k 字符 | 25,030 | 1 |
| 110k 字符 | 80,030 | 4 |
| 无效模型（400） | — | **0**（失败不扣） |

- **按输入 token，约每 2 万 token 1 积分**；预算按 billing_multiplier / 活动 billing_effective_multiplier 折算（0.2~1）。
- **网关无会话记忆**（两轮独立请求，第二轮回空）：历史必须全量携带，不能像 ToDesk 那样「复用会话 + 截断历史」，截断即丢上下文。
- **请求体无损去重**（默认开，插件选项 body_dedupe 可关）：只折叠逐字节相同的重复消息（相邻重复 / 重复 system / 整段重复粘贴），删的是纯重复、不丢信息；<1KB 请求走快路径不解析。
- **限免模型**：sn-sensenova-6-8-flash / -lite 活动限免（billing_effective_multiplier = 0，至 12.30），卡片名带 **（限免）** 标记——按量计费为 0，优先用它做轻任务最省钱。
- 思考档位：accoon_thinking_level 见下方「Thinking levels」；思考 token 计入输出，长思考会多花一点，但实测小请求仍在 1 分档。

## Features

- **Sign-in methods**:
  1. Browser OAuth with automatic loopback return: confirm authorization in the browser; no desktop client or pasted code is needed.
  2. Manual callback URL / token fallback (paste `office-raccoon://auth/callback?code=...`, or raw JWT `access_token` / JSON token pair).
  3. Raccoon desktop live session reuse (strictly read-only, reading the `auth.json` the desktop app keeps — `<profile>/agent/config/auth.json` in current builds, where the profile is `~/Library/Application Support/office-raccoon` on macOS and `%USERPROFILE%\.office-raccoon` on Windows, and `~/.box-agent/config/auth.json` in older ones — without writing or spending desktop refresh tokens). A desktop seat keeps the token it was signed in with on its own record, so it is never answered with, and never reports, another account's credentials or credits; once its own token is refused or runs out it asks to be signed in again. The app's own refresh token is still never spent.
- **Token renewal**: single-flight proactive refresh 5 minutes before expiration for browser logins.
- **Dynamic model catalog & credit rates**: real-time synchronization from `/api/web/llm/v2/model_catalog` with context window, output limit, vision/reasoning tags, credit multipliers, and limited-free markers.
- **Usage & allowances**: reports available credits, unexpired grant bills, daily expiration timestamps, and Pro/Free subscription plans. The **Daily pool** window (`daily_points`: 300 credits granted per day, each slice lasting 7 days, so 2,100 at most) reads used / limit like every other window (`144 / 2,100`) and carries the next expiry date. It is the only balance that lapses, so it is what routing weighs; the aggregate Credits window beside it is display-only (`aside`). When `/points/v1/balance` answers 403 and the balance comes from `setting_info`, there is no `daily_points` there: the card then shows Credits alone, still carrying the routing weight.
- **Daily check-in & desktop onboarding grant**: supports Magpie automatic daily check-in (`+300` credits/day) and one-time desktop onboarding grant (`+3000` credits).
- **SSE model rewrite**: transparently rewrites internal upstream model names back to requested downstream models for client compatibility.
- **Conversation and turn headers**: every chat request names its conversation (`X-RACCOON-Session-ID`) and turn (`X-RACCOON-Turn-ID`) the way the desktop client does. The session is the host's own when it names one; otherwise it is derived from the account and the conversation's first user message, so every turn of that conversation sends the same id.
- **The card's name**: the account's own phone number (`138****8000`), read once per token from `/api/web/auth/v1/user_info` with the JWT the sign-in holds. `accountId` stays the account's identity (the JWT's `Raccoon-pu-<uuid>`, or the desktop app's name) — magpie keys the user's own name for the account, its proxy, model picks and a gateway key's list by it, so it never changes. The card shows usage's `user`, which is the phone once a sign-in or renewal has read it. A failed read changes nothing and never costs a sign-in.

## Thinking levels

The vendor does not read OpenAI's `reasoning_effort`. It reads a private field,
`raccoon_thinking_level`, whose values are `level_1` ... `level_5`, and **each model
publishes only some of them** — `sn-qwen4-max` has `level_1/3/5`,
`sn-sensenova-6-8-flash-lite` has `level_1/2/4/5`. The catalog says which
(`params.raccoon_thinking`, with the vendor's own labels), and this plugin reads
it from there rather than guessing.

An effort name maps to the level of the same number; a level the model does not
publish rounds **up** to the next one it does, and only at the top does it fall
back to the highest available:

| effort | level | 强度 |
|---|---|---|
| `minimal` | `level_1` | Minimal · 最低 |
| `low` | `level_2` | Low · 低 |
| `medium` | `level_3` | Medium · 中 |
| `high` | `level_4` | High · 高 |
| `max` | `level_5` | Max · 最高 |
| `off` | — | off · 关闭（仅当模型 `can_disable`） |

On a model that publishes `level_1/3/5` this becomes `minimal→1`, `low→3`,
`medium→3`, `high→5`, `max→5`; on `level_1/2/4/5` it becomes `1, 2, 4, 4, 5`.
The effort name itself is never forwarded — the vendor reads it as a different
knob and thinks *less* when it sees one.

`off` is not a value the vendor honours: it does not stop a model that thinks by
default (measured on `sn-deepseek-v4-1-flash-1017`: `raccoon_thinking_level: "off"`
gave 452 reasoning tokens against 409 with no field at all). So `off` sends no
level and lets the model's own default stand — that turns thinking off for a model
whose catalog default is `off` (`sn-qwen4-max`, `sn-sensenova-6-8-flash-lite`) and
leaves a model that thinks anyway thinking.

## 中文

商汤小浣熊（SenseTime Raccoon / `xiaohuanxiong.com`）OpenCode & Magpie 提供商插件。

### 功能特性

- **多种登录方式**：
  1. 浏览器 OAuth 授权登录：确认授权后自动返回，无需安装官方桌面客户端，也无需输入短信验证码或粘贴网页地址。
  2. 手动回调 / Token 备用入口：粘贴 `office-raccoon://auth/callback?code=...` 完整回调链接，或 `access_token` / JSON；普通授权网页地址和单独授权码不能代替完整回调。
  3. 直接只读复用本机商汤小浣熊客户端实时登录态（客户端保存的 `auth.json`：新版在客户端配置目录下的 `agent/config/auth.json`（macOS 为 `~/Library/Application Support/office-raccoon`，Windows 为 `%USERPROFILE%\.office-raccoon`），旧版在 `~/.box-agent/config/auth.json`）。桌面端席位会把登录时读到的 token 保存在自己的账号记录里，因此它不会拿到、也不会**上报**另一个账号的凭据或积分；一旦自己的 token 被拒或用尽，就提示重新登录（客户端自身的 refresh token 依旧不会被动用）。
- **Token 自动续期**：浏览器登录账号过期前 5 分钟自动单飞刷新。
- **动态模型目录与积分倍率**：实时同步 `/api/web/llm/v2/model_catalog`，展示模型上下文、最大输出、视觉/思考能力、积分倍率与限免（`Free`）标识。
- **积分余额与套餐查询**：展示可用积分、未过期发放额度、每日积分过期时间与 Pro/Free 套餐状态。**每日池**（2026-12-09 起厂商改手动领取，`daily_points` 常为 0，此窗口可能不显示；历史口径：`Daily pool` 窗口，`daily_points`，每天 300 分、每份存 7 天，上限 2,100）与其余窗口同向显示「已用 / 上限」（`144 / 2100`）并附最近一次过期时间。它是唯一会作废的余额，所以由它承担路由权重；旁边的聚合 Credits 窗口标 `aside` 只显示不参与路由。积分余额接口 `/api/web/points/v1/balance` 拒绝时（403），改从 `/api/web/office/v3/setting_info` 读可用积分——这里读不到 `daily_points`，此时卡片只显示 Credits 且照常参与路由。套餐接口读不到时不显示套餐，而不是当作 Free。余额比账单里未过期的发放额度略多时（10% 以内），以这批发放下见过的最高余额作总额，之后用掉的积分记为已用；有新的发放或发放过期时重新计。
- **每日积分与桌面端登录奖励**：2026-12-09 起厂商改为**手动领取**（验证码由小浣熊客户端/网页版完成，插件不代领）。`setting_info.daily_point_claim.status="claimable"` 时 Magpie 签到报「今日每日积分待领取 + 去哪领」，用量卡片给出「领取每日积分」按钮（`action()` 打开 https://xiaohuanxiong.com/work）；`claimed` 时报「已领取」。首次桌面端 `+3000` 积分登录奖励仍自动领取。
- **SSE 模型名重写**：将上游响应中的内部模型名重写为下游请求的 `model`，确保 Claude Code / Codex / OpenCode 等客户端兼容。
- **会话与轮次请求头**：每个聊天请求按桌面客户端的方式带上会话 id（`X-RACCOON-Session-ID`）和轮次 id（`X-RACCOON-Turn-ID`）。宿主给了会话时直接用宿主给的；没有时由账号和首条用户消息派生，同一会话的每一轮都发同一个 id。


### 思考强度

商汤小浣熊不认 OpenAI 的 `reasoning_effort`，认的是私有字段 `raccoon_thinking_level`，取值为 `level_1` ... `level_5`。**不同模型发布的档位并不相同**：`sn-qwen4-max` 只有 `level_1/3/5`，`sn-sensenova-6-8-flash-lite` 是 `level_1/2/4/5`。这些信息写在目录接口的 `params.raccoon_thinking` 里（带厂商自己的标签），插件直接读它，不再靠猜。

档位按编号一一对应；模型没有该档时**向上取最近的一档**，只有在最高处才回落到它能给的最高档：

| 强度 | 档位 | effort |
|---|---|---|
| 最低 Minimal | `level_1` | `minimal` |
| 低 Low | `level_2` | `low` |
| 中 Medium | `level_3` | `medium` |
| 高 High | `level_4` | `high` |
| 最高 Max | `level_5` | `max` |
| 关闭 off | — | `off`（仅当模型 `can_disable`） |

在 `level_1/3/5` 的模型上实际发的是 `最低→1、低→3、中→3、高→5、最高→5`；在 `level_1/2/4/5` 上是 `1、2、4、4、5`。`reasoning_effort` 字段本身不会被转发——厂商把它当另一个开关，看到它反而会思考得更少。

`off` 不是厂商认的取值：它关不掉本来就默认思考的模型（`sn-deepseek-v4-1-flash-1017` 实测，`raccoon_thinking_level: "off"` 得到 452 个思考 token，完全不传字段是 409）。所以 `off` 的做法是不发档位、交给模型自己的默认值——目录默认是 `off` 的模型（`sn-qwen4-max`、`sn-sensenova-6-8-flash-lite`）会因此不思考，而本来就会思考的模型仍然思考。


### Browser callback lifecycle

The browser flow uses the authorize page's `desktop_callback=loopback` contract, a random 64-character hex state and `http://127.0.0.1:<port>/auth/callback`. The listener accepts only the matching host, GET path and state. Invalid callbacks leave the pending login intact; success, authorization refusal, exchange failure or the ten-minute deadline close it. A browser page says success only after the code exchange succeeds; response pages contain no code or token and disable caching. Closing/cancelling the host UI does not notify this plugin through the OpenCode callback contract, so an abandoned listener expires at that deadline. When a remote browser cannot reach that machine's loopback, Magpie can forward a pasted final callback URL; the separate manual method remains available as well.

### Desktop seats

The desktop app is signed in to one account at a time and keeps only that account's JWT in `auth.json`. A desktop seat therefore saves the token it was signed in with on its own record and uses it for every request, reading the app only to pick up a newer token for that same account. A seat whose account the app no longer holds is never answered with the app's current token: it keeps using its own until that token is refused, and then asks to be signed in again, rather than being billed to an account it does not name. Adding a seat takes only the account the app holds at that moment.

Note that signing in to a second account in the desktop app **revokes the first account's session on the vendor's side**, so the first seat's token stops being accepted then — its `exp` notwithstanding — and is answered `401 {"code":200003}` by the credits and check-in endpoints, with every refresh endpoint answering 404 for it ([#166](https://github.com/magpie-community/plugins/pull/166), measured on a real pair of accounts). Two desktop seats are therefore one live account plus one seat waiting to be signed in again, never two working seats. For two accounts that both work, sign in twice through the browser method.

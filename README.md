# 商汤小浣熊raccoon

商汤小浣熊（SenseTime Raccoon，`xiaohuanxiong.com`）OpenCode & Magpie provider 插件的加固 fork。
Provider id 保持为 `raccoon`（凭据按 id 存储，绝不改动），插件显示名 `商汤小浣熊raccoon`、
提供商名 `商汤小浣熊`。在社区版基础上加入节流、熔断、瞬态重试、积分余额保护、SSE 双看门狗、
请求体无损去重与动态模型目录，用于缓解上游 429/502、空 body 与账号级限制。无 MCP tools。

## 安装

```powershell
magpie plugin add github:nircikt/magpie-raccoon
magpie provider on raccoon
```

安装前建议备份 `plugin-auth.json`、`providers.json`、`plugins.json`、`limit-notices.json`。验证：

```powershell
magpie plugin list
magpie providers
magpie provider test raccoon
magpie models
```

GitHub/npm spec 改名或换 spec 后必须 `plugin rm` + `plugin add`（否则命中旧缓存），
然后执行 `magpie provider on raccoon`（off/on 之后同样要补这一步，否则请求会 404）。

## 登录方式

1. **浏览器 OAuth 自动回环（推荐）**：打开授权页，确认授权后自动回到插件。回调只收
   `127.0.0.1:<port>/auth/callback`、GET、唯一且匹配的 64 位十六进制 `state` 与单一 `code`；
   授权被拒 / 换取失败 / 10 分钟超时都会给出可读结果，页面不含令牌、禁用缓存。
2. **手动粘贴完整回调链接或 Token**：粘贴 `office-raccoon://auth/callback?code=...&state=...`，
   或粘贴完整 JWT `access_token` / JSON 令牌对；`state` 必须与本次授权页一致。
3. **只读复用本机桌面客户端登录态**：读取商汤小浣熊客户端保存的 `auth.json`
   （新版 `<profile>/agent/config/auth.json`，profile 在 Windows 为 `%USERPROFILE%\.office-raccoon`、
   macOS 为 `~/Library/Application Support/office-raccoon`；旧版 `~/.box-agent/config/auth.json`）。
   严格只读：不写桌面端文件、不花客户端 refresh_token；桌面席位用自己登录时读到的 token，
   客户端切到别的账号时不会把别的账号凭据发给本席位。

浏览器登录在到期前 5 分钟单飞自动续期；模型目录、上下文、输出限制、积分倍率与限免标记从上游实时同步。

## 功能特性

- **动态模型目录**：`GET /api/web/llm/v2/model_catalog` 实时同步，展示模型上下文、输出上限、
  视觉/思考标签、积分倍率（`billing_multiplier` / `billing_effective_multiplier`）与限免标记。
  目录失败回退到 `src/fallback-models.mjs` 的离线快照（`scripts/sync-fallback.mjs` 可对照/重生成）。
- **积分与用量**：`/points/v1/balance`（403 时回退 `/office/v3/setting_info`）、积分账单 v2 分页、
  Pro/Free 套餐与订阅到期时间。每日池窗口按厂商 `daily_points` 计算，聚合 Credits 窗口在
  **该账号总余额消耗更快**时保留路由权重（不再一律 `aside`），余额为 0 时必定输出已耗尽窗口。
- **每日积分与桌面首登奖励**：厂商 2026-12-09 起改为手动领取（阿里云滑块）。插件可自动过滑块
  领取（真实有头 Chromium + CDP，见 `docs/claim-captcha.md`），失败降级为用量卡片按钮 + 人工提示；
  桌面端首次登录 `+3000` 奖励自动领取、防双计。
- **SSE 模型名重写**：把上游响应中的内部模型名重写为下游请求的 `model`。流式按行改写，
  带空闲看门狗（默认 120s，只认携带负载的 `data:` 帧）与总时长上限（默认 600s）；
  上游挂死或单行超上限时以错误帧中断，不永久占住 `maxConcurrency=1` 的槽位。
- **请求头**：出网只发桌面客户端自己的头（`AsyncOpenAI/Python`、stainless、`x-client-*` 等），
  入站 `User-Agent` / `X-Forwarded-For` / `X-Magpie-*` 一律不带；流式也保持
  `Accept: application/json`（由响应侧出 SSE）。每轮带 `X-RACCOON-Session-ID` / `X-RACCOON-Turn-ID`
  （宿主给了会话用宿主的，否则由账号 + 首条用户消息派生，同一会话每轮复用）。
- **账号名**：用量卡片显示账号手机号（`138****8000`，恰好 11 位才 mask），一次 per token
  读 `user_info` 缓存，失败不影响登录与路由。
- **无截断历史**：网关无会话记忆，历史必须全量携带；插件不做截断式裁剪。

## Python sidecar 传输架构

主对话出网默认不再走 Node `undici`，而是交给常驻 Python 子进程 `python/box_agent_bridge.py`
（与官方 box-agent 同栈 `openai-python` / `httpx`），把 TLS ClientHello（JA3/JA4）、
HTTP/1.1 头序与压缩行为对齐到抓包基准；Node 侧只保留治理与宿主侧 SSE 语义。

```
宿主 → loader.fetch → 预算闸 / 熔断 / pacing / 并发闸 / seatRotation（index.mjs + governance.mjs）
     → sidecar.mjs（串行队列 + NDJSON 协议 + 超时/崩溃重启 + stderr 脱敏）
     → python/box_agent_bridge.py（httpx / openai-python 出网）
     → 原始 headers/chunk/end 事件 → normalizeEnvelope / sseErrorGate / rewriteSseModel → 宿主
```

协议：`Node → stdin NDJSON` 为
`{"id","url","method","headers":{...},"body":{...},"timeout_s"}`；
`Python → stdout NDJSON` 为 `headers{status,headers:[[k,v],...]}` /
`chunk{data}` / `end` / `error{code,message}`。
`sidecar.mjs` 懒启动子进程、串行队列保证一条 stdin/stdout 上只有一个在途请求、
按 id 匹配响应；崩溃或超时会杀掉并重建进程，未收到 `end` 的响应绝不按完整 200 收尾；
stderr 全程脱敏（Authorization / Bearer / JWT / Cookie 一律打码）。

开关 `RACCOON_TRANSPORT`：

| 值 | 行为 |
|---|---|
| `python-sidecar`（默认；离线测试默认 `stub`） | chat 走常驻 Python sidecar；其他非 chat 路径仍走 hostFetch |
| `undici` | 显式降级回旧 Node undici / 宿主 fetch 路径 |
| `stub` | 不启动子进程，使用 `globalThis.__MAGPIE_BRIDGE_STUB__` 钩子（未注入时沿用 hostFetch） |

**Fail-closed**：Python 缺失、脚本缺失、启动失败、进程异常退出且未拿到完整响应时，
默认返回本地 `429 + Retry-After` 并记 `RACCOON_DEBUG` 事件，**绝不静默降级到 undici**
（避免风控回退到高指纹路径）；仅显式 `RACCOON_TRANSPORT=undici` 才走旧路径。
计费生成 POST 的重试闸门（`RACCOON_POST_RETRY_MAX=0`）对 sidecar 与 undici 两条路径同时生效。

## 解限流与容错

| 防线 | 行为 | 默认 |
|---|---|---|
| pacing 节流闸 | 同账号相邻出网强制最小间隔 + 随机抖动 | 800ms + 0–400ms 抖动 |
| 自适应 pacing | 收到 `200113`/429 后该账号基线翻倍，连续成功后逐级回落 | 起点 1s，封顶 8s，5 次成功回落 ×0.8 |
| 并发闸 | 同账号同时在飞的请求上限，超出的排队等槽位 | 3 个 |
| 熔断器 | 连续失败达阈值本地拒绝，指数退避、半开探测，成功清零 | 阈值 5，基数 30s，封顶 8h |
| 每日预算 | 当日出网达到上限即本地 429，`Retry-After` 指向北京时间次日零点 | 不限（`RACCOON_DAILY_BUDGET=0`） |
| 多凭据轮换 | 当前座位被限制/余额不足/短限流时换另一个可用座位跑完本次 | 开（`RACCOON_SEAT_ROTATION=0` 关），一次请求最多换一次 |
| 瞬态重试 | 429 与 500/502/503/504/529 退避重试 | 最多 3 次，2s→4s→8s 封顶 15s |
| 网层重试 | 连接重置/DNS 等发送前失败重发 | 最多 1 次（独立上限，不挤占 HTTP 重试） |
| Retry-After 归一 | 429 无该头时补退避时长；200 信封 `200113` 也归一为 429 | 上限 60s；短限流默认休息 60s |
| 账号级暂停（落盘） | 积分余额不足 / 厂商临时限制 / 熔断冷却写入 `raccoon-cooldowns.json`，重启后仍生效；跨进程锁内读-合并-写 + 清除墓碑 + mtime 重载，两个宿主进程互相可见 | 余额不足 300s，限制 3h |
| 524 / 流式失败 | 不重试（防上游已生成、重复计费） | — |
| 空 body 错误 | 补可读文案；读取有界（错误体 64KiB）+ 限时（空闲/总时长双上限，超时取消上游流） | — |

熔断只对 429/5xx 计数（400/403/404 是模型级或参数错误，不连败熔断合法账号）。
`maxConcurrency` 保持 `1`，配合本地 pacing 与熔断就是对这个厂商的最快节奏；
宿主侧 `accountConcurrency` 建议保持 1（值过大会让 pacing 防不住并发在途数，触发分钟级限制）。

出网治理的计数按北京时间日切落在 `raccoon-usage.json`（只存账号 sha256 前 8 位，不含令牌）：
`npm run stats` 直接打印当天的请求/成功/重试/`200113`/`200109`/余额不足/换座位/本地拦截，
以及每个账号的明细。想更保守就设 `RACCOON_DAILY_BUDGET`，让插件自己在到量时停手。

## 插件选项

- `body_dedupe`：请求体无损去重，默认开。只折叠逐字节完全相同的重复消息：相邻的全等消息
  （任意角色，含用户连发两条完全一样的内容）与重复出现的相同 system/developer 消息。
  已不再做「整段砍半」；删的是纯重复、不丢信息。小浣熊按输入 token 计积分，重复部分不再重复扣费。
- `proxy`：出网代理，默认空 = 跟随宿主环境变量（`HTTPS_PROXY` 等）；填 `direct` 直连；也可填
   `http://127.0.0.1:7897` 这样的代理 URL。本地代理连接被拒（`proxyconnect ECONNREFUSED`）时
   请求根本没出本机，插件会自动改直连再试一次。
   Node 运行时通过随包 undici 给每个请求指定 dispatcher（显式代理 → `ProxyAgent`；
   `direct` → 不读环境代理的 `Agent`），不改宿主环境变量或全局 dispatcher；Bun 用原生 `init.proxy`。
   领取子进程的厂商请求走同一 dispatcher，Chrome 按选择加 `--proxy-server` / `--no-proxy-server`；
   CDP 本机回环（127.0.0.1）始终直连，不受代理影响。

## 环境变量

全部在调用时读取，修改后对下一个请求生效，无需重启宿主。

**站点与客户端指纹（F16，全部可覆盖）**

| 变量 | 默认 | 说明 |
|---|---|---|
| `RACCOON_MAIN_SITE_URL` | `https://xiaohuanxiong.com` | 站点主域（去掉末尾斜杠） |
| `RACCOON_AUTH_API_BASE` | `<主域>/api/web/auth/v1` | 登录/续期 API 根 |
| `RACCOON_LLM_BASE_URL` | `<主域>/api/web/llm/v2` | 模型目录与对话 API 根 |
| `RACCOON_CLIENT_VERSION` | `1.3.0` | 桌面客户端版本头（厂商升级后可覆盖） |
| `RACCOON_CLIENT_PACKAGE` | `@raccoon/office-desktop` | `x-client-name` 值 |
| `RACCOON_OPENAI_PYTHON` | `2.8.0` | `AsyncOpenAI/Python` 版本 |
| `RACCOON_CPYTHON` | `3.12.13` | stainless CPython 版本 |
| `RACCOON_READ_TIMEOUT_S` | `1200.0` | stainless 读超时 |
| `RACCOON_BOX_AGENT_CONFIG_DIR` | — | 直接指定桌面端 `auth.json` 所在目录（优先） |

**解限流 / 重试**

| 变量 | 默认 | 说明 |
|---|---|---|
| `RACCOON_MIN_REQUEST_INTERVAL_MS` | `800` | 同账号最小出网间隔（0 关闭） |
| `RACCOON_REQUEST_JITTER_MS` | `400` | 随机抖动 |
| `RACCOON_PACING_SCOPE` | `account` | 或 `global` 全账号共用一条时间轴 |
| `RACCOON_RISK_THRESHOLD` | `5` | 连败几次熔断（0 关闭） |
| `RACCOON_RISK_COOLDOWN_MS` | `30000` | 熔断退避基数 |
| `RACCOON_RISK_COOLDOWN_MAX_MS` | `28800000` | 退避封顶（8h） |
| `RACCOON_RISK_SCOPE` | `account` | 或 `global` |
| `RACCOON_RETRY_MAX` | `3` | HTTP 瞬态重试次数（0 关闭）。**只作用于连接层失败（响应头都没拿到）** |
| `RACCOON_POST_RETRY_MAX` | `0` | 非流式**计费生成 POST** 的 5xx/429 重发上限。默认 0：计费请求一经发出就可能已扣费，重发＝双倍计费且形似异常调用；需要时显式放宽 |
| `RACCOON_RETRY_BASE_MS` | `2000` | 退避基数 |
| `RACCOON_RETRY_CAP_MS` | `15000` | 退避封顶 |
| `RACCOON_RETRY_AFTER_CAP_MS` | `60000` | 上游 `Retry-After` 采纳上限 |
| `RACCOON_NET_RETRY_MAX` | `1` | 网层（发送前连接失败）重试上限 |
| `RACCOON_RATE_LIMIT_REST_S` | `60` | `200113` 短限流归一后的休息秒数 |
| `RACCOON_RESTRICTED_REST_S` | `10800` | `200109` 账号限制的休息秒数（默认 3h） |
| `RACCOON_CHAT_TIMEOUT_MS` | `0` | 出网总超时（0 = 不限时，流式安全） |
| `RACCOON_NONSTREAM_TIMEOUT_MS` | `600000` | 非流式兜底超时：防挂死占满并发槽（0 关闭） |
| `RACCOON_STREAM_IDLE_MS` | `120000` | SSE 空闲看门狗：多久无负载 `data:` 帧即中断（0 关闭） |
| `RACCOON_STREAM_TOTAL_MS` | `600000` | SSE 总时长上限：到点必断，防心跳挂流（0 关闭） |
| `RACCOON_SSE_CARRY_MAX` | `1048576` | SSE 单行未终止 carry 上限（1MiB），超限以错误帧中断 |

**请求指纹**

| 变量 | 默认 | 说明 |
|---|---|---|
| `RACCOON_FINGERPRINT` | `official` | 出网头形状：`official`（与官方 Box-Agent 同形，含 openai-python UA 与 `x-client-*`）/ `relay`（只发 `content-type`，同 Electron 中继）/ `legacy`（0.4.27 原样，仅 A/B 对照）/ `minimal`（不带身份头） |

**出网治理：并发闸 / 自适应 pacing / 预算 / 多凭据轮换（0.4.26）**

| 变量 | 默认 | 说明 |
|---|---|---|
| `RACCOON_CHAT_CONCURRENCY` | `3` | 同账号同时在飞的请求上限，超出的排队（0 关闭排队） |
| `RACCOON_PACE_ADAPT` | 开（`0` 关） | 自适应 pacing：收 `200113`/429 后自动抬高该账号基线间隔 |
| `RACCOON_PACE_ADAPT_START_MS` | `1000` | 首次被限流时抬到的起点 |
| `RACCOON_PACE_ADAPT_MAX_MS` | `8000` | 自适应间隔封顶 |
| `RACCOON_PACE_OK_STREAK` | `5` | 连续成功几次后回落一档（×0.8） |
| `RACCOON_DAILY_BUDGET` | `0` | 每日出网请求预算（0 = 不限）；到量本地 429 到北京时间次日零点 |
| `RACCOON_USAGE_FILE` | `<配置目录>/raccoon-usage.json` | 观测计数落盘位置（按北京时间日切，只存账号哈希） |
| `RACCOON_SEAT_ROTATION` | 开（`0` 关） | 多凭据轮换：当前座位被限制/余额不足/短限流时换另一个座位跑完 |
| `RACCOON_SEATS_FILE` | `<配置目录>/plugin-auth.json` | 座位表来源（只读，令牌绝不落盘、不回写宿主） |

运行 `npm run stats`（或 `node scripts/raccoon-stats.mjs`）可看今天的出网数、成功/重试、
`200113` 短限流、`200109` 账号限制、余额不足、换座位、本地预算拦截，以及每个账号哈希的明细。

**积分与签到**

| 变量 | 默认 | 说明 |
|---|---|---|
| `RACCOON_BILLING_COOLDOWN_MS` | `300000` | 积分余额不足后的本地账号级暂停时长 |
| `RACCOON_AUTO_CLAIM` | 开（`0` 关） | 是否自动跑滑块领取；测试环境默认跳过 |
| `RACCOON_CLAIM_TIMEOUT_MS` | `240000` | 单次自动领取的超时（超时杀进程树 + 清 profile） |
| `RACCOON_NODE` | `process.execPath` | 领取脚本用的 Node 路径（需 Node 22+） |
| `RACCOON_CLAIM_ORIGIN` | `<主域>` | 领取脚本访问站点（可单独覆盖） |
| `RACCOON_CLAIM_SCENE_ID` | `1pkmy0x3` | 阿里云验证码场景 ID |
| `RACCOON_CLAIM_PREFIX` | `hk1r5l` | 阿里云验证码前缀 |
| `RACCOON_CLAIM_SDK_URL` | `o.alicdn.com/...AliyunCaptcha.js` | 验证码 SDK 地址 |
| `RACCOON_CLAIM_UA` | 内置 Chrome/158 UA | 领取脚本 API 调用的 UA（浏览器起来后用真实 UA） |
| `RACCOON_CHROME_HEADLESS` | `1` | `1` 用 `--headless=new` 过滑块（桌面零窗口）；`0` 回退有头离屏窗口，仅供肉眼调试 |
| `RACCOON_CHROME_MAX` | `1` | 同一时刻允许的受控 Chrome 数，硬上限 2；另有跨进程文件锁保证全机串行 |
| `RACCOON_RENEW_LEAD_DAYS` | `7` | 提前续期窗口：令牌剩余寿命进入该天数才用「滑块 + 授权码」自动续 30 天 |
| `RACCOON_RENEW_TIMEOUT_MS` | `180000` | 宿主 `refresh` 阻塞等待滑块的上限，超时交回 `undefined` 并保留旧令牌 |
| `RACCOON_RENEW_FORCE` | 空 | `1` 时跳过滑块尝试预算冷却（失败 1 次等 20 min、≥2 次等 60 min），仅供人工复现 |

**调试与落盘**

| 变量 | 默认 | 说明 |
|---|---|---|
| `RACCOON_DEBUG` | 关 | `1/true/yes/on` 时向 stderr 打结构化事件（token/手机号等一律脱敏） |
| `RACCOON_TOP_BALANCE_FILE` | `<magpie 配置目录>/raccoon-top-balance.json` | 最高余额落盘路径 |
| `RACCOON_COOLDOWN_FILE` | `<magpie 配置目录>/raccoon-cooldowns.json` | 熔断/限制/余额暂停落盘路径；`off` 关闭落盘 |
| `RACCOON_LOCK_TIMEOUT_MS` | `1500` | 落盘读改写跨进程锁的等待上限 |
| `RACCOON_CLAIM_PROXY` | （自动） | 插件传给领取子进程与 Chrome 的代理选择（`direct` 或代理 URL），跟随 magpie 代理/选项 `proxy`；一般无需手设 |
| `RACCOON_PROXY` | 空 | 等同插件选项 `proxy`（`direct` 或代理 URL） |

**Python sidecar 传输**

| 变量 | 默认 | 说明 |
|---|---|---|
| `RACCOON_TRANSPORT` | `python-sidecar`（`node --test` 下默认 `stub`） | chat 出网传输：`python-sidecar` / `undici`（显式降级）/ `stub`（测试钩子） |
| `RACCOON_BRIDGE_PYTHON` | 同栈 CPython 3.12.13（找不到则 `python`） | sidecar 用的 Python 解释器路径（需含 `httpx` / `openai` 依赖） |
| `RACCOON_BRIDGE_PYTHONPATH` | （自动发现同栈依赖目录） | 注入子进程的 `PYTHONPATH`，隔离 openai 2.8.0 / httpx 0.28.1 依赖栈 |

**桌面指纹 / 注入覆盖**

| 变量 | 默认 | 说明 |
|---|---|---|
| `RACCOON_DESKTOP_ROOT` | 自动发现 | 桌面客户端安装根目录覆盖（设备身份/凭据定位） |
| `RACCOON_DEVICE_ID_FILE` | 自动发现 | 桌面设备身份 JSON 文件路径覆盖 |
| `RACCOON_CLIENT_DEVICE_ID` | 空 | 显式覆盖出网客户端设备 ID |
| `RACCOON_CHAT_CLIENT_PACKAGE` | `@raccoon/office-desktop` | 出网 `x-client-name` 值覆盖 |
| `RACCOON_CLIENT_CHANNEL` | `official` | 出网 `x-client-channel` 值覆盖 |
| `RACCOON_BRIDGE_SCRIPT` | `<插件目录>/python/box_agent_bridge.py` | sidecar 脚本路径覆盖 |

**其他**：`MAGPIE_CONFIG_DIR` 决定 `top-balance.json` / `cooldowns.json` 与 `plugin-auth.json` 的位置；
领取脚本令牌可由插件经 stdin 传入（不落环境变量），手工运行时用 `RC_ACCESS_TOKEN`，
`RC_CLAIM_TOKEN_STDIN=1` 强制读 stdin，`RC_CLAIM_TOTAL_MS` 为脚本总超时（默认 180s），
`CHROME_PATH` 指定浏览器可执行文件，`RACCOON_OPENCODE2_SDK_VERSION` 覆盖 OpenCode 2.x 兼容层
`@ai-sdk/openai-compatible` 的钉版。

## 思考档位

厂商不认 OpenAI 的 `reasoning_effort`，认私有字段 `raccoon_thinking_level`（`level_1`…`level_5`，
各模型发布的档位不同）。档位来自目录接口 `params.raccoon_thinking`；映射规则：按编号一一对应，
缺档向上取最近一档，最高处回落最高可用档；`off` 只对 `can_disable` 的模型有效，实际不发档位、
交模型默认。请求里的 `reasoning_effort` 字段在已知档位时会被删除（厂商看到它会思考得更少）。

## 错误码

上游错误码与插件的本地分类见 [ERROR-CODES.md](ERROR-CODES.md)：登录失效 `200001`/`200003`、
账号限制 `200109`、短限流 `200113`、模型不支持 `100004`、余额不足、安全审核拒绝、
本地熔断/余额暂停等。

## 开发与测试

```powershell
node scripts/check.mjs        # manifest / 契约真值 / 无本机路径或真令牌 / 编码门 / 文档双向覆盖
node --test                   # 全部离线用例（mock fetch，不碰真网与真凭据）
node scripts/sync-fallback.mjs --check   # 对照活体目录，漂移即 exit 1
node scripts/claim-captcha.mjs --dry    # 手动跑滑块流程（只测滑块不提交）
```

CI（`.github/workflows/ci.yml`）在 ubuntu + windows 双矩阵用 Node 24 跑 `node --test` 与
`node scripts/check.mjs`。

## 发布与装机

发布遵循七项门：`node scripts/verify-release.mjs <repo> <tag>`（工作树干净 / HEAD == tag commit /
版本一致 / Release 非 draft / 远端 tag commit == HEAD / magpie 注册且 on / 装机版本 == 发布版本）。
发布后装机：备份四份配置 → `magpie plugin rm <旧 spec>` → `magpie plugin add github:nircikt/magpie-raccoon#<新 SHA>`
→ `magpie plugin off <spec>` + `on` → `magpie provider on raccoon` → 跑七项门 + `provider test` / 网关 SSE 活体验证。

## 问题排查

- **上游全 502 / `proxyconnect ECONNREFUSED`**：插件出网默认跟随宿主代理。本地代理挂掉时插件会
  自动直连回退一次；若仍失败，给插件设 `proxy: direct`（插件选项）或 `RACCOON_PROXY=direct`。
- **积分余额不足被反复打**：插件把它归为账号级 402 + 本地暂停（`Retry-After`），用量钩子读到
  余额恢复后自动清除暂停；充值/次日发放后可强制 `magpie provider off raccoon` + `on`。
- **账号被限制（200109）**：插件返回 429 + 3 小时 `Retry-After`，并把冷却写进 `raccoon-cooldowns.json`，
  重启后仍生效。
- **看中间过程**：`RACCOON_DEBUG=1` 后查 stderr 的 `[raccoon]` 事件（重试、熔断、限制、余额、刷新）。

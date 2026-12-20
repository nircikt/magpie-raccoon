# ERROR-CODES —— 商汤小浣熊插件错误码与本地分类

本文档是插件对外可见的错误状态与本地分类的单一真源。宿主（magpie / OpenCode）与用户看到的
文案都以这里为准；实现中的判定集中在 `index.mjs` 的 `normalizeEnvelope`、`restrictedSaid`、
`billingExhaustedSaid`、`classifyTransient` 与 loader 的解限流循环。

## 厂商业务码（信封 `code`，可能为数字或字符串）

| 码 | HTTP | 含义 | 插件处理 |
|---|---|---|---|
| `0` / `"0"` / `200` / `"200"` | 200 | 业务成功 | 原样透传，不归一 |
| `200001` / `200003` | 401 | 登录态过期 / token 失效 | 归一 401 + `X-Magpie-Sign-In: expired`，不重试、不标 provider 死亡 |
| `200109` | 429 | 账号被临时限制（异常调用/非官方客户端） | 归一 429 + 厂商原文 + `Retry-After: 10800`（默认 3 小时），本地写账号级 hold（落盘），不本地重试 |
| `200113` | 429 | 短时限流（短时间内使用量较高） | 归一 429 + `Retry-After: 60`（可调 `RACCOON_RATE_LIMIT_REST_S`），按瞬态错误退避重试 |
| `100004` | 400 | 模型不支持（`param model unsupport`） | 归一 400，确定性失败不重试 |
| 其它数字码 | 400 | 未知业务错 | 归一 400（不按 502 白重试 3 次） |
| 200 信封 + 文案「积分余额不足」 | 402 | 账号积分耗尽 | 转 402 + `Retry-After` + 本地 300s 账号暂停（落盘），不重试、不计入模型级错误 |
| 200 信封 + 文案「异常调用 / 暂时受限」 | 429 | 限制文案未带码 | 文案兜底识别，走 `200109` 同款处理（F8） |

## HTTP 状态码分类

| 状态 | 归类 | 处理 |
|---|---|---|
| 429 | 瞬态 / 限流 | 非流式退避重试（最多 `RACCOON_RETRY_MAX`）；补 `Retry-After`；计入熔断 |
| 500/502/503/504/529 | 瞬态 / 上游忙 | 非流式退避重试；计入熔断 |
| 524 | 源站超时，可能已生成 | **不重试**（防双倍计费） |
| 400 | 参数/模型级错误 | 不重试、不计入熔断；若含「积分余额不足」则走账号级 402 暂停 |
| 401 | 登录 | 有 refresh 且未刷新过时刷新重试一次；刷新后仍 401 → `kept`（上游/代理问题）；厂商信封 `200001/200003` 的 `expired` 头不被覆盖 |
| 网层错误（ECONNRESET/DNS） | 发送前失败 | 最多 `RACCOON_NET_RETRY_MAX` 次（默认 1，独立于 HTTP 重试） |
| 本地代理连不上 | 请求未出本机 | 自动直连回退一次（Node 默认按 `HTTP(S)_PROXY`/`NO_PROXY` 选路；显式代理或环境代理的 `proxyconnect`/cause 链 `ECONNREFUSED` 指向代理端点；目标自身被拒不回退） |
| 流式请求失败 | — | 不重试（防已开始生成计费） |

## 本地合成响应

| 状态 | 触发 | 文案/头 |
|---|---|---|
| 429 | 本地熔断（连续失败达阈值） | 「商汤小浣熊请求过于频繁，已本地熔断，请 Ns 后重试」+ `X-Magpie-Rate-Limit-Local: breaker` |
| 429 | 积分余额不足本地暂停 | 「商汤小浣熊积分余额不足，本账号已暂停，请 Ns 后重试」+ `X-Magpie-Rate-Limit-Local: billing` |
| 429 | 账号限制本地暂停 | 「商汤小浣熊账号被厂商临时限制，本账号已暂停，请 Ns 后重试」+ `X-Magpie-Rate-Limit-Local: restricted` |
| 402 | 命中余额不足（原始响应为 400/402/429） | 「商汤小浣熊积分余额不足（本账号已本地暂停 Ns…）」+ `Retry-After` + `type: raccoon_insufficient_credits` |
| 429 | 命中限制（原始响应 429/400/403） | 厂商原文 + `Retry-After: 10800` + `type: raccoon_restricted` |
| 504 | 插件侧超时（非流式兜底 / chat 超时） | 「商汤小浣熊上游未在时限内返回，已中断本次请求…」，不重发 |
| 502 | 401 后刷新成功但重发撞网层错误 | 「商汤小浣熊刷新登录态后重试失败…」+ `kept`，不再重试 |
| 400 | 入参 Request 的 body 已被读取 | `code: raccoon_request_body_unreadable`，绝不发空 body 的 POST |

## 空 body 错误补文案

上游失败但空 body（实测 raccoon 502 多为空 body）时补：
「商汤小浣熊上游错误 HTTP <status>（已重试 N 次）」。真有错误文案、非 JSON、SSE、
数组/原始值错误体一律保留原文。

## 恢复与清除

- 积分恢复：`usage()` 读到余额 > 0 时自动清除该账号的 billing hold。
- 限制解除：`Retry-After` 到期，或 `magpie provider off raccoon` + `on` 重载后本地冷却由
  `raccoon-cooldowns.json` 载入（重启后仍生效，F25）。

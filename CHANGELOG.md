# CHANGELOG — cat-clash/magpie-raccoon

fork of `magpie-community/plugins` `packages/raccoon`（@magpie-community/opencode-raccoon-auth）。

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

## 上游版本历史

0.1.17 及更早见 [magpie-community/plugins](https://github.com/magpie-community/plugins) 与其 registry。

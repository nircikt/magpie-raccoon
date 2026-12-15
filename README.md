# magpie-raccoon

商汤小浣熊 OpenCode & Magpie provider plugin 的加固 fork。Provider id 保持为 `raccoon`，在社区版基础上加入节流、熔断、瞬态重试与请求体无损去重，用于缓解上游 429/502 和空 body 错误。无 MCP tools。

Install (authoritative spec):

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

Development: `node scripts/check.mjs && node --test`

登录方式：浏览器 OAuth 自动回环（推荐）、手动粘贴完整 callback URL / token、只读复用本机桌面客户端登录态。Token 会在到期前 5 分钟自动刷新；模型目录、上下文、输出限制、积分倍率与限免标记从上游实时同步。

插件选项：`body_dedupe` 开启请求体无损去重（默认开，只折叠逐字节完全相同的重复消息）。环境变量见完整说明：<https://github.com/nircikt/magpie-raccoon#解限流020-新增>；全部在调用时读取，修改后下一个请求生效，无需重启宿主。

反限流默认配置：同账号最小出网间隔 800ms + 0–400ms 抖动；连续失败 5 次后熔断，退避 30s 起、上限 8h；429 与 500/502/503/504 最多重试 3 次（2s→4s→8s）；524 与流式请求失败不重试，避免重复计费。非流式兜底超时 10 分钟，SSE 空闲 2 分钟、总时长 10 分钟。

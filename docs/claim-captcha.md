# 小浣熊「每日积分领取」人机验证（阿里云验证码 2.0）逆向记录

> 目标：弄清每日积分领取（`daily claim`）的验证码到底卡在哪、能不能自动过。
> 结论一句话：**验证链路已完全摸清，令牌格式与获取方式已验证；合成轨迹的通过率尚未证明。**

## 1. 归属声明（重要，别被后来的自己骗了）

| 事项 | 结论 | 依据 |
|---|---|---|
| `captchaVerifyParam` 格式、获取路径 | ✅ 已验证 | 2026-12-11 真实通过一次 |
| 第一次通过是谁完成的 | **人工（操作者本人拖的滑块）** | 操作者 2026-12-11 当场说明：「我帮你验证的」 |
| 插件用 CDP 合成轨迹能否过 | ✅ **能，4/4 样本** | 见 §1.1 的自动化样本表；第一次人工样本不计入 |
| 无痕通道（`startTracelessVerification`） | ❌ 被判 F001 | 见 §4 |

**因此：任何「自动化已能签到」的说法，都必须由一次归属明确的自动化通过来支撑，且样本数要写清。**

### 1.1 自动化通过的样本（全部由 CDP 合成轨迹完成，无人碰鼠标）

| # | 时间 | 浏览器 | 挑战 | 结果 | 令牌 |
|---|---|---|---|---|---|
| 1 | 16:47 | 操作者本机 Chrome（browser-use 接管） | `CertifyId: LZEuMbv7Od` | ✅ 验证通过 | 280 字节 |
| 2 | 16:52 | 脚本自带 Chrome（全新 profile，窗口在屏幕外） | `CertifyId: 8Cf7PXcRTX` | ✅ 验证通过 | 280 字节 |
| 3 | 16:54 | 同上 | — | ✅ 验证通过 | 280 字节 |
| 4 | 17:05 | 经插件 `autoClaimDaily` 起脚本 | `CertifyId: kjp85IMQzL` | ✅ 验证通过 | 280 字节 |
| 5 | 17:08 | 装机 0.4.0（链接路径直跑） | `CertifyId: JufG1u20FJ` | ✅ 验证通过 | 280 字节 |
| 6 | 17:11 | 装机 0.4.0 经 `autoClaimDaily` | — | ✅ 验证通过（37.2 s） | 280 字节 |
| 7 | 17:14 | 装机 0.4.1（链接路径，BUG #200 修复后） | `CertifyId: 94utx1G1oT` | ✅ 验证通过 | 280 字节 |
| 8 | 17:24 | 0.4.3 前身，加看门狗后 | `CertifyId: sscQyctkBE` | ✅ 验证通过（41.7 s） | 280 字节 |
| 9 | 17:34 | 装机 0.4.3（链接路径） | `CertifyId: wmhfE356d3` | ✅ 验证通过（38.1 s） | 280 字节 |
| 10 | 17:41 | 0.4.4 前身 `--dry`（预检不短路 dry） | `CertifyId: Vc4pYccDCV` | ✅ 验证通过（44 s） | 280 字节 |

服务端接受度（同一份 `claim_token`，只换参数）：

| 提交的 `captcha_param` | 返回 | 解读 |
|---|---|---|
| 真令牌 | `409 POINTS_DAILY_CLAIM_ALREADY_CLAIMED`（`1000204`） | **验证码已过**，只是当天已领 |
| `"dummy"` | `400 POINTS_DAILY_CLAIM_CAPTCHA_INVALID`（`1000201`） | 对照组，证明差异只来自令牌 |

**结论：滑块这一关已经不存在。** 领不到的唯一原因是「当天已经领过」；0 点后同样流程会真到账。

### 1.2 三个必须知道的实现前提（少一个就复现失败）

1. **必须 `Page.bringToFront` / 激活标签**。后台标签的事件派发会被节流到约 4 秒一笔——
   实测 43 笔拖动耗时 174 秒且滑块纹丝不动（`leftW=0`）；激活后同样 44 笔只用 1.47 秒即成功。
   `--disable-backgrounding-occluded-windows --disable-renderer-backgrounding
   --disable-background-timer-throttling --disable-features=CalculateNativeWinOcclusion`
   四个开关 + `Emulation.setFocusEmulationEnabled` + `Page.setWebLifecycleState:active` 也要一并给。
2. **同一页面只能 `initAliyunCaptcha` 一次**。第二次 init 会静默失效（`getInstance` 不回调，
   内部 `captcha` 只剩 2 个键，弹窗 DOM 永远不建）。要新挑战用 `instance.refresh()`。
3. **`mode:"popup"` 比 `"embed"` 稳**。`initEmbed` 在 `config.immediate`（默认 true）为真时
   根本不给 button 绑点击；POPUP 分支的 `bindEvents` 是无条件绑 `$button.onclick = show`。
   另外 `config.immediate` 为真时 `refresh()` 才会把弹窗 DOM 建出来。

## 2. 前端真值（从线上 bundle 里挖出来的，不是猜的）

领取组件在 `6150-*.js` 里，关键片段：

```js
window.AliyunCaptchaConfig = { region: "cn", prefix: i.$j }   // $j = "hk1r5l"
initAliyunCaptcha({
  SceneId: f.q3,          // q3 = "1pkmy0x3"
  mode: "popup",
  element: "#daily-claim-<id>",
  button:  "#daily-claim-<id>-trigger",
  language: "zh",
  slideStyle: { width: 320, height: 40 },
})
// 成功后：
claimDailyPoints({ claim_token, captcha_param })   // captcha_param = SDK success 回调的 captchaVerifyParam
```

- SDK：`https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js`
- `SceneId = 1pkmy0x3`，`prefix = hk1r5l`，`region = cn`

## 3. 挑战形态：**不是拼图缺口，是「拖到最右边」**

弹出层的 DOM（实测）：

| 节点 | 含义 |
|---|---|
| `#aliyunCaptcha-window-popup` | 弹窗容器（`window-show` / `window-hidden`） |
| `#aliyunCaptcha-sliding-wrapper` | 320×40 轨道 |
| `#aliyunCaptcha-sliding-slider` | 40×40 滑块把手 |
| `#aliyunCaptcha-sliding-left` | 已滑过的填充条，宽度 = 进度 |
| `#aliyunCaptcha-sliding-text` | 「请按住滑块，拖动到最右边」→「验证中...」→「验证通过!」 |
| `#aliyunCaptcha-certifyId` | `CertifyId: ftZiBJdIIO` |

**没有** `#aliyunCaptcha-img` / `#aliyunCaptcha-puzzle`（拼图块），所以不需要图像识别、不需要二次位移映射标定——只要把把手从 `left` 拖到轨道最右端。

## 4. 无痕通道：F001

在真 Chrome（有头、真实 origin、已登录）里调：

```js
window.__capInst.startTracelessVerification()
```

返回：

```json
{ "success": true, "verifyResult": false, "verifyCode": "F001", "certifyId": "GyojURnDyJ" }
```

`F001` = 风控拒绝。与公开研究一致：headless / jsdom / 无痕直取都会被判风险，**必须走滑块**。

## 5. 令牌结构

成功回调拿到的是 base64 的 JSON（字段名已核对，值已脱敏）：

```json
{ "certifyId": "<CertifyId>", "sceneId": "1pkmy0x3", "isSign": true, "securityToken": "<脱敏>" }
```

一次一用、绑定 scene 与会话。

## 6. 接口侧实测（真号，2026-12-11）

| 调用 | 结果 |
|---|---|
| `POST /api/web/points/v2/daily-claim/prepare`（node，`Authorization: Bearer <桌面端 access>`） | 200 `{claim_token, points:300, business_date:"2026-12-11"}` |
| `POST /api/web/points/v2/daily-claim` 只带 `claim_token` 或 `captcha_param:""` | 400 `100000 COMMON_REQUEST_BODY_INVALID` |
| 同上 + `captcha_param:"dummy"` | 400 **`1000201 POINTS_DAILY_CLAIM_CAPTCHA_INVALID`**「验证失败，请重新验证」 |
| 同上 + 真滑块令牌 | 待测（当天已领，见 §7） |
| 浏览器页内 fetch（把桌面端 token 写进 `raccoon_token` cookie） | 200512 `PERMISSION_VISITOR_NO_PERMIT` |
| `POST /api/web/desktop/v1/points/{daily-claim,checkin,setting_info}` | 全 404（桌面端无免验证接口） |

**认证要点**：`/api/web/points/*` 认 **`Authorization: Bearer`**，不认 cookie；页内 fetch 必须自己加头，否则被判 visitor。

## 7. 当前状态与阻塞

`setting_info.daily_point_claim = {enabled:true, status:"claimed", points:300}` —— 当天已领，
所以「真到账 +300」这一步只能在次日 00:00 之后取数。**验证码这一关本身已经不阻塞**：

- 带真令牌 → `409 1000204`「每日积分已领取」（验证码通过，只是当天领过）
- 带 `"dummy"` → `400 1000201`「验证失败，请重新验证」

## 8. 实现：已随包发布 `scripts/claim-captcha.mjs`

```bash
node scripts/claim-captcha.mjs          # 全流程：起浏览器 → 过滑块 → 领取
node scripts/claim-captcha.mjs --dry    # 只过滑块拿令牌，不提交
node scripts/claim-captcha.mjs --attach=127.0.0.1:9222   # 复用已开调试端口的 Chrome
RC_ACCESS_TOKEN=... node scripts/claim-captcha.mjs       # 免读 plugin-auth.json
```

插件侧：`performCheckIn` 发现 `daily_point_claim.status === "claimable"` 时会调
`autoClaimDaily()`（内部 spawn 上面这个脚本，超时 240 秒，`RACCOON_AUTO_CLAIM=0` 可关），
领到就把状态改报「已领取」，领不到才降级成人工提示。

脚本内部的三个硬点（对应 §1.2）：POPUP + button 起挑战、`refresh()` 拿新题、
`Page.bringToFront` 后按「慢逼近→加速→犹豫→静止帧→甩鞭」派发 CDP 真实输入。

## 9. 公开参考

| 项目 | 用得上的一点 |
|---|---|
| [kangleyao/slider-captcha-lab](https://github.com/kangleyao/slider-captcha-lab) | 真人轨迹形态学：峰值速度在 75% 进度、末端甩鞭、y 漂移、静止帧；合成平滑曲线是机器指纹 |
| [xaoLiu1222/aliyun-captcha-v3-inpainting-solver](https://github.com/xaoLiu1222/aliyun-captcha-v3-inpainting-solver) | 拼图型才有二次映射 `puzzle = 0.00355·drag² + 0.0770·drag`；本场景用不上 |
| [hey-yx 阿里云验证码公开研究](https://gist.github.com/hey-yx/511e6e950921d6c5ddb43563b76e683e) | headless 必然 F001，需真实 Chromium |
| [B00H0O/Aliyun-Solver](https://github.com/B00H0O/Aliyun-Solver) | Playwright 真 Chromium 跑官方 SDK 拿令牌的工程化写法 |
| [vsmutok/FuckCaptcha · aliyun.md](https://github.com/vsmutok/FuckCaptcha/blob/main/docs/captchas/aliyun.md) | 令牌结构 V2/V3 之别、`T001` 通过 / `F001` 风控 |
| [clawpaw-beep/captcha-solver](https://github.com/clawpaw-beep/captcha-solver) | 「位置对≠能过」：合成事件 `isTrusted=false` 会被拒，必须 CDP 真实输入 |

## 9. 令牌预检（0.4.4）

每次自动领取前先打一次 `setting_info`：

| 情况 | 行为 | 实测耗时 |
|---|---|---|
| `daily_point_claim.status === "claimed"` | 直接返回「今日已领取」，**不起浏览器** | **0.2 s**（此前要 38 s） |
| 401 / 403 | 直接失败「令牌不可用」，不起浏览器 | < 0.5 s |
| `claimable` | 走完整流程：起浏览器 → 过滑块 → 提交 | 38–44 s |

`--dry` 不做预检，专门用来单独验证滑块链路。

### 9.1 不许假报「已领取」（0.4.5）

预检短路时**没有提交任何领取请求**，所以文案必须分开：

| 情况 | 文案 |
|---|---|
| 拿到 `code 0` 的提交响应 | `自动领取成功` |
| 预检说 claimed（本次没提交） | `预检确认今日已领取（未重复提交）` |
| 预检说 claimed 但当日账单无 `daily_grant` | outcome 降级 `inactive`：「厂商标记今日已领取，但账单里还没有今天的 daily_grant」 |
| 超时/失败 | `自动领取未成（原因）` |

当日账单实测（2026-12-11）：`biz_type=daily_grant`、`event_name=每日积分发放`、`points=300`
—— 判据就是 `biz_type === "daily_grant"`。

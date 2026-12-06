// src/body-slim.mjs —— 请求体无损瘦身（默认开，可关）
//
// 小浣熊按输入 token 计积分（2026-12-07 实测：25k prompt → 1 积分、80k prompt → 4 积分），
// 网关无会话记忆（两轮独立请求第二轮回空）→ 历史必须全量携带，不能截断。
// 这里只做「可证明重复字节」的折叠：删除的内容逐字节等于保留的内容，
// 丢的是纯重复，不是信息。规则：
//   ① 相邻消息完全相同（同 role 同 content）→ 只留一条
//   ② 多份完全相同的 system/developer 消息 → 只留一份
//   ③ 消息数组恰好「前半段 == 后半段」（整体重复粘贴，magpie#3654 类）→ 砍半
// 快路径：请求体小于 minBytes（默认 1024 字节）直接返回 null，不解析。

function messageKey(message) {
  const role = String(message?.role ?? "")
  let content = ""
  if (typeof message?.content === "string") content = message.content
  else if (Array.isArray(message?.content) || (message?.content && typeof message.content === "object")) {
    content = JSON.stringify(message.content)
  }
  return role + "\u0000" + content
}

/** 纯函数：折叠可证明重复的消息。返回新数组或原数组（引用相等 = 没改动）。 */
export function dedupeMessages(messages) {
  if (!Array.isArray(messages) || messages.length < 2) return messages

  let changed = false
  const out = []
  const seenSystem = new Set()
  let prevKey = ""

  for (const message of messages) {
    const key = messageKey(message)
    const isSystem = message?.role === "system" || message?.role === "developer"
    if (key === prevKey) {
      changed = true // ① 相邻重复
      continue
    }
    if (isSystem) {
      if (seenSystem.has(key)) {
        changed = true // ② 重复 system
        continue
      }
      seenSystem.add(key)
    }
    out.push(message)
    prevKey = key
  }

  // ③ 整段重复：数组恰好前半 == 后半 → 留前半
  if (out.length >= 4 && out.length % 2 === 0) {
    const half = out.length / 2
    let duplicated = true
    for (let i = 0; i < half; i++) {
      if (messageKey(out[i]) !== messageKey(out[i + half])) {
        duplicated = false
        break
      }
    }
    if (duplicated) {
      out.length = half
      changed = true
    }
  }

  return changed ? out : messages
}

/**
 * 纯函数：对 chat/completions 请求体做无损瘦身。
 * @param {string} bodyText 原始请求体（JSON 文本）
 * @param {{minBytes?:number}} [opts] 低于 minBytes 不解析（快路径）
 * @returns {string|null} 改写过的新文本；没得改返回 null（调用方原样转发）
 */
export function slimChatBody(bodyText, { minBytes = 1024 } = {}) {
  if (typeof bodyText !== "string" || !bodyText) return null
  if (bodyText.length < minBytes) return null

  let body
  try {
    body = JSON.parse(bodyText)
  } catch {
    return null
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  if (!Array.isArray(body.messages)) return null

  const deduped = dedupeMessages(body.messages)
  if (deduped === body.messages) return null
  return JSON.stringify({ ...body, messages: deduped })
}

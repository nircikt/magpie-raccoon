// src/body-slim.mjs —— 请求体"真·无损"瘦身（默认开，可关）
//
// 小浣熊按输入 token 计积分（2026-12-07 实测：25k prompt → 1 积分、80k prompt → 4 积分），
// 网关无会话记忆（两轮独立请求第二轮回空）→ 历史必须全量携带，不能截断。
// 这里只做"可证明重复字节"的折叠：删除的内容逐字节等于保留的内容。
//
// 2026-12-10 修复（审计 BUG-A）：原实现只比较 role + content，漏掉 tool_calls /
// tool_call_id / name / function_call / refusal。两条 content 相同但 tool_call_id
// 不同的 tool 消息被当成重复删掉一条，上游 tool_call_id 找不到结果 → 工具链断裂；
// 整段重复规则（前半==后半）又把合法的两段式对话砍半。现在：
//   ① 相邻消息"语义全等"（所有影响上游行为的字段一致）→ 只留一条
//   ② 多份完全相同的 system/developer 消息 → 只留一份
//   ③ 删掉整段砍半规则：A/B/A/B 是合法的两轮对话，不是可证重复
// 快路径：请求体小于 minBytes（默认 1024 字节）直接返回 null，不解析。

// 全字段规范化 key（递归排序键）：只枚举 role/content/tool_calls 等 8 个
// 字段时，两条相邻消息在这 8 项相同、但 audio/annotations/厂商扩展字段
// 不同也会被误删——「无损」承诺 breaks。现在整条消息语义全等才折叠，
// 键序不同不影响判等，未枚举字段一律参与比较。
function canonical(value) {
  if (value === undefined) return "null"
  // 第二十九轮：BigInt 会让 JSON.stringify 抛「Do not know how to serialize a
  // BigInt」。JSON.parse 永不产 BigInt（调用点今天安全），但防御深度：显式按
  // 其十进制字符串规范化，既不崩又保持单射（不同 BigInt 不碰撞）。
  if (typeof value === "bigint") return JSON.stringify(value.toString())
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]"
  return "{" + Object.keys(value).sort().map((k) => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}"
}

function messageKey(message) {
  if (!message || typeof message !== "object") return JSON.stringify(String(message))
  return canonical(message)
}

const byteLengthOf = (s) => (typeof Buffer !== "undefined" ? Buffer.byteLength(s, "utf8") : new TextEncoder().encode(s).length)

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
      changed = true // ① 相邻语义全等
      continue
    }
    if (isSystem) {
      if (seenSystem.has(key)) {
        changed = true // ② 重复 system
        // 第十七轮：相邻判据必须按「原始序列」走。被跳过的 system 也占一个
        // 位置，prevKey 要跟着前进——否则 [sys,user,sys,user] 里两个 user
        // 被误判成相邻重复，合法的第二轮被砍掉（整段砍半换个形状回来）。
        prevKey = key
        continue
      }
      seenSystem.add(key)
    }
    out.push(message)
    prevKey = key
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
  // 第十五轮：minBytes 名字是字节，原来用 String.length（UTF-16 码元）判断——
  // 中文 1 字 = 3 字节，一条 400 字的中文请求 1200 字节却被 1024「字符」挡在
  // 快路径外，瘦身永远不生效。按真实 UTF-8 字节算。
  if (byteLengthOf(bodyText) < minBytes) return null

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

import assert from "node:assert/strict"
import test from "node:test"

import { dedupeMessages, slimChatBody } from "../src/body-slim.mjs"

test("① 相邻完全相同消息只留一条", () => {
  const m = [
    { role: "user", content: "A" },
    { role: "user", content: "A" },
    { role: "assistant", content: "B" },
  ]
  assert.deepEqual(dedupeMessages(m), [
    { role: "user", content: "A" },
    { role: "assistant", content: "B" },
  ])
})

test("② 多份相同 system 只留一份", () => {
  const m = [
    { role: "system", content: "你是助手" },
    { role: "system", content: "你是助手" },
    { role: "user", content: "hi" },
  ]
  const out = dedupeMessages(m)
  assert.equal(out.length, 2)
  assert.equal(out[0].content, "你是助手")
})

test("③ 整段重复的两轮对话不再被砍半（修复：A/B/A/B 是合法对话）", () => {
  const m = [
    { role: "user", content: "Q1" },
    { role: "assistant", content: "A1" },
    { role: "user", content: "Q1" },
    { role: "assistant", content: "A1" },
  ]
  assert.equal(dedupeMessages(m).length, 4)
})

test("④ tool 结果内容相同但 tool_call_id 不同，绝不折叠（修复）", () => {
  const m = [
    { role: "assistant", content: "", tool_calls: [
      { id: "a", type: "function", function: { name: "read", arguments: "{}" } },
      { id: "b", type: "function", function: { name: "read", arguments: "{}" } },
    ] },
    { role: "tool", tool_call_id: "a", content: "SAME" },
    { role: "tool", tool_call_id: "b", content: "SAME" },
  ]
  assert.equal(dedupeMessages(m).length, 3, "两条 tool 结果都要保留")
})

test("⑤ 相邻 assistant tool_calls 内容相同但 id 不同，绝不折叠", () => {
  const m = [
    { role: "assistant", content: "", tool_calls: [{ id: "a", type: "function", function: { name: "x", arguments: "{}" } }] },
    { role: "assistant", content: "", tool_calls: [{ id: "b", type: "function", function: { name: "x", arguments: "{}" } }] },
  ]
  assert.equal(dedupeMessages(m).length, 2)
})

test("不重复时返回原数组（引用相等）", () => {
  const m = [
    { role: "user", content: "Q1" },
    { role: "assistant", content: "A1" },
    { role: "user", content: "Q2" },
  ]
  assert.equal(dedupeMessages(m), m)
})

test("相邻重复但整体不等长：只折叠相邻", () => {
  const m = [
    { role: "user", content: "Q1" },
    { role: "assistant", content: "A1" },
    { role: "user", content: "Q1" },
    { role: "user", content: "Q1" },
  ]
  assert.equal(dedupeMessages(m).length, 3)
})

test("slimChatBody：无重复/非 JSON/无 messages 都返回 null", () => {
  assert.equal(slimChatBody(JSON.stringify({ model: "x", messages: [{ role: "user", content: "hi" }] }), { minBytes: 1 }), null)
  assert.equal(slimChatBody("hello", { minBytes: 1 }), null)
  assert.equal(slimChatBody('{"model":"x"}', { minBytes: 1 }), null)
})

test("slimChatBody：改写后保留其它字段（model/max_tokens）", () => {
  const body = {
    model: "sn-qwen4-max",
    max_tokens: 1024,
    messages: [
      { role: "system", content: "S" },
      { role: "system", content: "S" },
      { role: "user", content: "hi" },
    ],
  }
  const out = slimChatBody(JSON.stringify(body), { minBytes: 1 })
  const parsed = JSON.parse(out)
  assert.equal(parsed.model, "sn-qwen4-max")
  assert.equal(parsed.max_tokens, 1024)
  assert.equal(parsed.messages.length, 2)
})

test("默认阈值 1024：2KB 重复请求处理，500B 快路径跳过", () => {
  const pad = "长".repeat(600)
  const big = JSON.stringify({
    model: "x",
    messages: [
      { role: "system", content: pad },
      { role: "system", content: pad },
      { role: "user", content: "hi" },
    ],
  })
  assert.ok(big.length > 1024)
  assert.ok(slimChatBody(big) !== null)

  const small = JSON.stringify({
    model: "x",
    messages: [
      { role: "system", content: "S" },
      { role: "system", content: "S" },
      { role: "user", content: "hi" },
    ],
  })
  assert.ok(small.length < 1024)
  assert.equal(slimChatBody(small), null)
})

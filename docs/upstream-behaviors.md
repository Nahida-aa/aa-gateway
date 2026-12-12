# 已知的上游行为与兼容处理

这份文档记录在实际使用中遇到的、**不是网关 bug** 但有影响的上游行为。

## 模型输出 `<｜｜DSML｜｜>` 原始标记

### 现象

网关返回的 `message.content` 里出现类似：

```text
<｜｜DSML｜｜ calls>
<｜｜DSML｜｜ invoke name="shell">
<｜｜DSML｜｜ parameter name="command" string="true">pwd && ls -la ...
```

### 原因

请求里**没有带 `tools`**，但历史消息里含有工具往返记录
（assistant 的 `tool_call.done` + user 的 `tool_result.done`）。

`deepseek-flash` 在这种情况下会把工具调用当作文本续写，而不是产出规范的
`tool_call` 事件。

### 验证

带 `tools` 的同样请求，模型行为正常：

```text
content: "命令跑完了，输出是 `ok`。"
tool_calls: undefined
```

### 处理

- **客户端应始终带上 `tools`**。opencode / T3 Code 等 agent 正常运行时都会带。
- 若在聊天客户端里手动粘贴了含工具往返的历史却没声明工具，可能出现该现象。
- 网关无法自动补全工具定义（不知道客户端有哪些工具），故不做处理。

## 工具结果重复出现

### 现象

客户端把同一次工具结果同时放进两个 item：

```json
{
  "role": "user",
  "content_items": [
    { "type": "text.done", "text": "命令输出..." },
    { "type": "tool_result.done", "text": "命令输出...", "tool_call_id": "call_xxx" }
  ]
}
```

### 影响

同一段文本出现两次，模型可能把 `text.done` 当成新的用户发言，重复回应或
再次调用工具。

### 处理

网关在 `toUniMessages` 里做了去重：`role: "tool"` 的消息如果内容与
`text.done` 完全相同，只保留 `tool_result.done`。

见 `packages/gateway/src/protocols/openai/request.ts` 的 `deduped` 逻辑，
以及 `packages/gateway/test/chat.test.ts` 里的
「工具结果与 text 重复时只保留 tool_result」测试。

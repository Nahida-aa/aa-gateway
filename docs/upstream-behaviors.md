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

## `inline_data.done` 被 DeepSeek 拒绝

### 现象

上游返回 400，提供商日志里能看到：

```text
Unknown item: {"type":"inline_data.done","mime_type":"image/png","data":{...}}
```

### 原因

MMSP 的各家官方客户端支持的 item 类型不同：

| client              | 支持的 item                                                                          |
| ------------------- | ------------------------------------------------------------------------------------ |
| `deepseek-official` | `text.done`、`image_url.done`、`thinking.done`、`tool_call.done`、`tool_result.done` |
| `google-genai`      | 上面全部 + `inline_data.done`、`inline_thinking.done`                                |

`deepseek-official` **不认识 `inline_data.done`**，遇到就抛 `Unknown item`，
上游因此返回 400。图片只能以 `image_url.done` 传入。

### 处理

网关统一把各种图片表示转成 `image_url.done`（data URL 形式），
不使用 `inline_data.done`。`google-genai` 也能解析 data URL 形式的
`image_url.done`，所以这个选择对所有客户端都成立。

实测同一份 2.9 MB、22 张图的请求：

| 图片形态           | 结果     |
| ------------------ | -------- |
| `inline_data.done` | HTTP 400 |
| `image_url.done`   | HTTP 200 |

见 `packages/gateway/src/protocols/openai/request.ts` 的 `imageItem`。

## 连续工具结果必须合并进同一个 user turn

### 现象

上游返回 400：

```text
Please ensure that the number of function response parts is equal to
the number of function call parts of the function call turn.
```

### 原因

Google 要求：一个 model turn 里的所有 `functionCall`，其 `functionResponse`
必须出现在**紧接着的同一个 user turn** 里，数量相等。

但客户端通常把每次工具结果作为独立的 `role:"tool"` 消息发送。网关原本
逐条转成独立的 user 消息，导致 3 个 `functionCall` 后面跟着 3 个各自只含
1 个 `functionResponse` 的 user turn，Google 判定数量不匹配。

### 处理

`toUniMessages` 末尾调用 `mergeConsecutiveToolResults`，把连续的、只含
`tool_result.done` 的 user 消息合并为一条。

实测同一份 3.5 MB、736 条消息的请求：

| 形态                               | 结果     |
| ---------------------------------- | -------- |
| 330 条独立的 tool_result user 消息 | HTTP 400 |
| 合并后 722 条消息                  | HTTP 200 |

见 `packages/gateway/src/protocols/openai/request.ts` 的
`mergeConsecutiveToolResults`。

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

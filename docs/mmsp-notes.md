# MMSP 协议速查

给将来维护网关的人（或 AI agent）准备的要点，避免重新翻源码。

## 端点

MMSP 服务端（如 Penguin Go）通常提供：

| 路径              | 用途                                                             |
| ----------------- | ---------------------------------------------------------------- |
| `GET /v1/models`  | 模型列表，OpenAI 形状（`{"object":"list","data":[{"id":...}]}`） |
| `POST /v1/stream` | **流式对话**，SSE                                                |
| `GET /v1/metrics` | 服务端指标（可选）                                               |

> ⚠️ `POST /v1/chat/completions` 在部分服务上返回 `403 vip_required`，
> 只认 `/v1/stream`。

## 请求

```json
{
  "model": "deepseek-flash",
  "messages": [
    { "role": "user", "content_items": [{ "type": "text.done", "text": "hi" }] }
  ],
  "config": {
    "system_prompt": "...",
    "max_tokens": 1024,
    "temperature": 1.0,
    "tools": [{ "name": "f", "description": "...", "parameters": { "type": "object" } }],
    "tool_choice": "auto",
    "thinking_level": "high",
    "session_id": "uuid"
  }
}
```

### 消息内容项（`content_items`）

请求里用 `.done` 结尾的完整项：

| 类型               | 关键字段                                           |
| ------------------ | -------------------------------------------------- |
| `text.done`        | `text`                                             |
| `image_url.done`   | `image_url`                                        |
| `inline_data.done` | `mime_type`、`data`（**Buffer**）                  |
| `thinking.done`    | `thinking`、`fidelity`                             |
| `tool_call.done`   | `name`、`arguments`（JSON 字符串）、`tool_call_id` |
| `tool_result.done` | `text`、`tool_call_id`                             |

## 响应（SSE）

每条 `data:` 是一个 `UniEvent`：

```json
{"role":"assistant","event_type":"delta","content_items":[{"type":"text.delta","text":"Hi"}],
 "usage_metadata":null,"finish_reason":null}
...
{"role":"assistant","event_type":"stop","content_items":[],
 "usage_metadata":{"cached_tokens":0,"prompt_tokens":12,"thoughts_tokens":0,"response_tokens":8},
 "finish_reason":"stop"}
```

- `delta` 事件携带流式片段（`text.delta` / `thinking.delta` / `tool_call.delta` …）
- 每个内容项先若干 `.delta` 片段，再一个 `.done` 完整项
- 最后一个事件必定是 `stop`，带 `usage_metadata` 和 `finish_reason`

### 用量字段

| 字段              | 含义                 |
| ----------------- | -------------------- |
| `cached_tokens`   | 命中缓存的输入 token |
| `prompt_tokens`   | 未缓存输入 token     |
| `thoughts_tokens` | 思考输出 token       |
| `response_tokens` | 正文输出 token       |

OpenAI 映射：
`prompt_tokens = cached + prompt`，`completion_tokens = thoughts + response`。

## 客户端用法（`@prismshadow/mmsp`）

```js
// 无状态：一次给完整对话（推荐用于网关）
client.streamingResponse({ messages: UniMessage[], config: UniConfig })

// 有状态：逐条推进，服务端按 session_id 记忆
client.streamingResponseStateful({ message: UniMessage, config: UniConfig })
```

### 陷阱

1. **不要在同一个 client 上并发调用 stateful** —— 会抛
   `ConcurrentCallError`（"stateful call in flight"）。每次请求新建 client。
2. **工具调用历史不能拆开发** —— 只有 assistant `tool_call`、缺少对应
   `tool_result` 时会报 `InvalidRequestError`。整段对话一起提交。
3. **`inline_data.done.data` 必须是 Buffer** —— SDK 用 `Buffer.isBuffer`
   判断后 base64 编码，字符串会被错误处理。
4. **`UniConfig` 无 `top_p`** —— 只有 `max_tokens`、`temperature` 等。
5. **`thinking_level` 永不抛错** —— 模型不支持时会映射到最近的档位。

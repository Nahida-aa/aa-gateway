# aa-gateway

把 [MMSP](https://mmsp.penguin.ooo/)（Model Message Stream Protocol）服务翻译成
**标准 OpenAI Chat Completions 接口**的网关。

> 项目按「源协议 → 目标协议」的通用网关来设计，MMSP 是第一个源协议实现。
> 后续可加入 Anthropic、Gemini 等源协议，或 OpenAI Responses 等目标协议，
> 不需要改动现有模块命名。

## 为什么存在

部分 MMSP 服务商（例如 [Penguin Go](https://go.penguin.ooo)）对非 VIP 账号只开放
MMSP 协议端点：

```text
POST /api/v1/chat/completions  → 403 {"error":{"code":"vip_required",
                                        "message":"Please use MMSP with Base URL /api/v1."}}
POST /api/v1/stream            → 正常（SSE）
```

而这套协议不被主流客户端支持。本网关在本地把这些端点转成 OpenAI 兼容接口，
于是**任何** OpenAI 兼容客户端都能用：

- OpenCode、Claude Code、Cursor、Continue 等编码 agent
- [Cherry Studio](https://cherry-ai.com/)、[Chatbox](https://chatboxai.app/) 等聊天客户端
- 自己写的脚本（`openai` SDK、`curl`）

## 快速开始

```bash
bun install

# Penguin Go
PENGUIN_API_KEY=ep_xxx bun run start
# 或任意 MMSP 服务
MMSP_API_KEY=sk-xxx MMSP_BASE_URL=https://example.com/api/v1 bun run start
```

启动后：

```bash
curl http://127.0.0.1:25753/v1/models

curl http://127.0.0.1:25753/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-flash","messages":[{"role":"user","content":"hi"}],"stream":true}'
```

## 目录结构

```
packages/
├─ gateway/                    @aa/gateway          协议转换核心（lib）
│  └─ src/
│     ├─ index.ts              导出入口
│     ├─ protocols/            每种协议一个目录
│     │  ├─ mmsp/              MMSP 源协议：调用上游、产出 UniEvent
│     │  └─ openai/            OpenAI 目标协议：请求解析、分块、HTTP 处理
│     └─ shared/               跨协议共用工具（JSON Schema 清洗等）
└─ apps/
   └─ server/                  @aa/gateway-server   可执行网关服务（app）
      └─ src/
         ├─ index.ts           Bun.serve 组装与启动
         └─ config.ts          环境变量
```

**分层原则**

- `protocols/` 只做协议本身，不关心 HTTP 或进程。
- `apps/` 负责组装、配置、启动。
- 加新协议：新增 `protocols/<name>/`，在 `packages/gateway/src/index.ts` 里导出。
- 加新 app（如桌面端、CLI）：新增 `packages/apps/<name>/`。

## 环境变量

| 变量              | 默认值                          | 说明                                                |
| ----------------- | ------------------------------- | --------------------------------------------------- |
| `PENGUIN_API_KEY` | —                               | Penguin Go 的 key（与 `MMSP_API_KEY` 二选一，必需） |
| `MMSP_API_KEY`    | —                               | 其他 MMSP 服务的 key                                |
| `MMSP_BASE_URL`   | `https://go.penguin.ooo/api/v1` | 上游 MMSP 地址                                      |
| `PORT`            | `25753`                         | 本地监听端口                                        |
| `HOST`            | `127.0.0.1`                     | 本地监听地址（朋友要访问就改成 `0.0.0.0`）          |
| `GATEWAY_MODELS`  | 内置 10 个                      | 逗号分隔的模型 ID，覆盖默认列表                     |
| `GATEWAY_DEBUG`   | 关                              | `1` 时输出调试日志                                  |

## 接入客户端

### OpenCode

```jsonc
// ~/.config/opencode/opencode.json
{
  "provider": {
    "penguin-mmsp": {
      "name": "Penguin Go (MMSP)",
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "http://127.0.0.1:25753/v1",
        "apiKey": "not-needed"
      },
      "models": {
        "deepseek-flash": {},
        "gemini-4-argon": {}
      }
    }
  }
}
```

> 为什么不用 opencode 自定义插件直接对接 MMSP？见
> [`docs/opencode-plugin-notes.md`](docs/opencode-plugin-notes.md)。

### 其他 OpenAI 兼容客户端

把 `baseURL` 指向 `http://127.0.0.1:25753/v1`，`apiKey` 填任意非空字符串
（网关不校验入站 key）。

### OpenAI SDK

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:25753/v1", api_key="not-needed")
resp = client.chat.completions.create(
    model="deepseek-flash",
    messages=[{"role": "user", "content": "hi"}],
)
print(resp.choices[0].message.content)
```

## 架构

```text
客户端 ──OpenAI 协议──▶ aa-gateway ──源协议──▶ 上游服务商
        ◀──SSE────────            ◀──SSE──────

aa-gateway 内部：
  apps/server  ──组装──▶  protocols/openai  ◀──UniMessage/UniEvent──▶  protocols/mmsp
```

| 模块                           | 职责                                   |
| ------------------------------ | -------------------------------------- |
| `protocols/mmsp`               | 调用上游 MMSP，产出 `UniEvent`         |
| `protocols/openai/request.ts`  | OpenAI 请求 → `UniMessage`/`UniConfig` |
| `protocols/openai/response.ts` | `UniEvent` → OpenAI 用量/结束原因      |
| `protocols/openai/handler.ts`  | HTTP 路由、流式/非流式响应             |
| `shared/schema.ts`             | JSON Schema 清洗（Gemini 兼容性）      |
| `apps/server`                  | 环境变量 + `Bun.serve` 启动            |

### 已知兼容性处理

1. **工具调用的历史**必须整段一起发。只发 assistant 的 `tool_call`（不带
   `tool_result`）会被上游拒绝，因此网关把整个对话一次无状态提交，而不是逐条推进。
2. **Gemini 拒绝 `exclusiveMinimum` / `additionalProperties`**，网关把前者转成
   `minimum`，后者丢弃。
3. **思考内容**用 OpenAI 的 `reasoning_content` 字段流出（DeepSeek 风格），
   Cherry Studio 等客户端会显示为思考过程。

## 测试

```bash
bun run test
```

测试用内置的假上游（`packages/gateway/test/fake-upstream.ts`）在随机端口起一个
MMSP 服务端，抓取网关实际发出的请求体，因此不需要真实 API key。

`packages/gateway/test/fixtures.ts` 保存了一次真实请求的结构，用于回归。

已知的上游行为（不是网关 bug）见 [`docs/upstream-behaviors.md`](docs/upstream-behaviors.md)。

## 排查

遇到上游报错时，可以用校验脚本检查一份请求体是否合法：

```bash
bun scripts/check-request.ts /path/to/request.json
```

会检查：

- `inline_data.*` 的 `data` 是否为 base64 字符串（不是序列化 Buffer）
- 工具 schema 是否含 Gemini 拒绝的 `additionalProperties` / `exclusiveMinimum`
- 每条 `tool_call` 是否有配对的 `tool_result`

网关把每个请求的生命周期写到 journal（`[req]` / `[done]` / `[error]` /
`[abort]`，含模型、耗时、chunk 数、错误详情）：

```bash
journalctl --user -u penguin-mmsp-proxy.service --since "10 min ago" --no-pager
```

设置 `GATEWAY_DEBUG=1` 可把最近一次客户端请求写到
`packages/apps/server/../../../tmp/last-request.json`。

**加固行为**：上游调用默认 5 分钟超时；客户端断开或超时后主动收尾，
不会无限等待；SSE 错误路径幂等关闭，避免因二次抛错导致连接被 reset。

## 部署

### systemd 用户服务

见 [`deploy/penguin-mmsp-proxy.service`](deploy/penguin-mmsp-proxy.service)，
密钥放在 `~/.config/aa-gateway.env`（不要提交）。

```bash
mkdir -p ~/.config/systemd/user
cp deploy/penguin-mmsp-proxy.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now penguin-mmsp-proxy
```

### 给朋友用

默认只监听 `127.0.0.1`。如果朋友和你同机或同一内网：

```bash
HOST=0.0.0.0 PENGUIN_API_KEY=... bun run start
```

⚠️ 注意：**不要**把带 key 的服务直接暴露到公网。若确实需要，请在前面加一层
鉴权（反向代理 + Bearer 校验）并限制来源 IP。

## 开发

```bash
bun install
bun run typecheck   # 所有包 tsc --noEmit
bun run lint
bun run format
```

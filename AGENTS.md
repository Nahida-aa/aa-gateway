# AGENTS.md

## 这是什么

`aa-gateway` 把 **MMSP** 协议服务翻译成 **OpenAI Chat Completions** 兼容接口。
它是独立网关，不是 opencode 插件；任何 OpenAI 兼容客户端都能用。

## 技术栈

- **Bun**（运行时 + workspace + `Bun.serve`）
- **TypeScript**，类型检查用 `tsgo`（`@typescript/native-preview`）
- **`@prismshadow/mmsp`**：MMSP 客户端，负责真正的上游调用

## 目录

```
packages/gateway/     @aa/gateway —— 网关本体
  src/
    index.ts          HTTP 路由 + 流式/非流式响应 + 启动
    config.ts         环境变量
    openai.ts         OpenAI ⇄ MMSP 消息/配置转换
    schema.ts         JSON Schema 清洗（Gemini 兼容）
    stream.ts         事件与用量映射
docs/
  opencode-plugin-notes.md   为什么是网关而不是 opencode 插件（重要决策记录）
  mmsp-notes.md              MMSP 协议速查与陷阱
deploy/
  penguin-mmsp-proxy.service  systemd 用户服务
  aa-gateway.env.example      环境变量示例
```

## 命令

```bash
bun install
bun run start       # 需要 PENGUIN_API_KEY 或 MMSP_API_KEY
bun run dev         # --watch
bun run typecheck
bun run lint
bun run format
```

## 硬性约定

- **密钥绝不入代码**。只从环境变量读（`config.ts`）。提交前用
  `rg "ep_|sk-" -g '!node_modules'` 扫一遍。
- **工具调用的对话必须整段提交**。不要拆成逐条有状态调用，上游会拒绝
  （详见 `docs/mmsp-notes.md`）。
- **`inline_data.done.data` 必须传 `Buffer`**，不能传 base64 字符串。
- **每次请求新建 `AutoLLMClient`**，同一个实例不支持并发 stateful 调用。
- 未知模型 ID 返回 404，不要静默回退到某个默认模型。

## 工程约定

- 默认自行提交，不主动 push。
- 类型优先，避免 `any`；确实需要时用 `unknown` 加显式收窄。
- Biome 负责格式与 lint。

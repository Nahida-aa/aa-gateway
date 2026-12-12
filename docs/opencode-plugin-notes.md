# OpenCode 接入 MMSP 的探索记录

这份文档记录了我们尝试过的几种方案、每个方案失败的原因，以及最终为什么选择
**本地网关**。目标是在将来 opencode 的插件 API 更完善时，能快速回到「纯插件」
路线。

- 环境：OpenCode **v2.5.1**（`@opencode-ai/plugin` 与 `@opencode/plugin` 两个包并存，
  后者是 2.x 的正式插件 SDK）
- 上游：Penguin Go `https://go.penguin.ooo/api/v1`（仅 MMSP 端点可用）

---

## 结论先行

| 方案                                                              | 结果                    | 原因                                        |
| ----------------------------------------------------------------- | ----------------------- | ------------------------------------------- |
| ① `openai-compatible` 直连 MMSP 端点                              | ❌                      | 上游返回 `403 vip_required`，要求 MMSP 协议 |
| ② 自定义 provider 包（`LanguageModelV3` + `aisdk.language` hook） | ⚠️ 单测通过、运行时卡住 | 模型解析阶段要先加载 `package`，hook 抢不到 |
| ③ 本地网关（当前方案）                                            | ✅                      | 用标准 OpenAI 协议，任何客户端可用          |

方案 ② 并没有「做不到」，只是我们没打通包解析的前置。下面记录细节，方便日后重试。

---

## ① 直接配置 OpenAI 兼容 provider

最初把 Penguin Go 当成普通 OpenAI 兼容服务：

```jsonc
{
  "provider": {
    "penguin": {
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "https://go.penguin.ooo/api/v1",
        "apiKey": "ep_xxx"
      }
    }
  }
}
```

实测：

```bash
curl -H "Authorization: Bearer ep_xxx" \
     https://go.penguin.ooo/api/v1/chat/completions \
     -d '{"model":"deepseek-flash","messages":[...]}'
# HTTP 403
# {"error":{"type":"permission_error","code":"vip_required",
#           "message":"Please use MMSP with Base URL /api/v1."}}
```

`GET /v1/models` 却正常返回，容易误判。MMSP 的真实端点是 `POST /v1/stream`
（SSE），返回 `UniEvent` 而不是 OpenAI chunk。

**教训**：`/v1/models` 可用不代表 `/v1/chat/completions` 可用。

---

## ② 自定义 provider 包

### MMSP SDK 本身很好用

`@prismshadow/mmsp` 的 `AutoLLMClient` 直接可以调通：

```js
import { AutoLLMClient } from "@prismshadow/mmsp";

const client = new AutoLLMClient({
  model: "deepseek-flash",
  clientType: "mmsp",
  baseUrl: "https://go.penguin.ooo/api/v1",
  apiKey: "ep_xxx",
});

for await (const event of client.streamingResponse({
  messages: [{ role: "user", content_items: [{ type: "text.done", text: "hi" }] }],
  config: {},
})) {
  // event.event_type: "delta" | "stop"
  // event.content_items: text.delta / thinking.delta / tool_call.done ...
}
```

工具调用、思考流、用量都正常。

### 把它包成 `LanguageModelV3`

opencode 2.x 的插件 SDK 提供了正确的注入点：

```ts
import { define } from "@opencode/plugin/v2/promise"; // 旧包
// 或
import { Plugin } from "@opencode/plugin"; // 2.5.1 正式包

export default Plugin.define({
  id: "penguin-mmsp",
  async setup(ctx) {
    await ctx.aisdk.hook(
      "language",
      (input) => {
        if (input.model.providerID !== "penguin-mmsp") return;
        input.language = myLanguageModel(input.model.id); // 实现 LanguageModelV3
      },
      { providerID: "penguin-mmsp" },
    );
  },
});
```

`LanguageModelV3` 的关键形状（`@ai-sdk/provider` v4）：

```ts
{
  specificationVersion: "v3",
  provider: "penguin-mmsp",
  modelId: "deepseek-flash",
  supportedUrls: {},
  doGenerate(options) { /* 非流式 */ },
  doStream(options) {
    // 返回 ReadableStream<LanguageModelV3StreamPart>
    // part 类型：stream-start / text-delta / reasoning-delta / tool-call / finish
  },
}
```

**单测通过**：我们用一个假的 `ctx` 调用 `setup()`，确认 `language` hook 能把模型
挂上去，且 `doStream` 能产出正确的 part 序列（含工具调用、用量）。

### 运行时失败链

真跑 `opencode run --model penguin-mmsp/deepseek-flash "..."` 时依次遇到：

1. **`Unsupported package for penguin-mmsp/deepseek-flash: (空)`**
   模型条目没有 `package` 字段。

2. **把 `model.package` 指向本地文件**（`./provider.mts` 或绝对路径）：

   ```
   Cannot initialize penguin-mmsp/deepseek-flash:
   Failed to install /path/to/provider.mts:
   Could not read package.json: ENOTDIR: not a directory,
   open '/path/to/provider.mts/package.json'
   ```

   opencode 把 `package` 当 npm 包去 `install`，本地文件不是目录 → 失败。

3. **改指 `aisdk:@ai-sdk/openai-compatible`** 骗过解析：

   ```
   Cannot initialize penguin-mmsp/deepseek-flash:
   OpenAI-compatible providers require a baseURL
   ```

   它真的去实例化 openai-compatible provider 了，**「」hook 没被调用**。

### 根因推断

`ModelResolver.resolveCatalogModel → loadCatalogPackage` 在
`SessionRunnerModel.resolve` 阶段就要把 `package` 加载成一个 **AI SDK provider
实例**，然后才可能触发 `aisdk` hook。也就是说：

- `package` 必须是**能被正常 import 的 npm 包（或目录）**，导出 AI SDK provider；
- `aisdk.hook("sdk")` 或许能在**加载之后**替换 `sdk`，但**加载本身**已经失败，
  hook 来不及介入。

### 可能的后续解法

1. **把 `LanguageModelV3` 实现打包成真正的 npm 包**（有 `package.json` /
   `exports`），发布或本地 `file:` 安装，再让 `model.package` 指向它。
   opencode 能 `install` 成功，后续 hook 才有机会。
2. 查 `@opencode/plugin` 源码里 `aisdk.hook("sdk")` 的确切调用点，确认能否在
   `install` 前拦截（例如通过 `package` 别名或 provider 级 `settings`）。
3. 关注 opencode 后续版本，看是否提供「自定义 transport」而非完整 provider 包。

---

## ③ 本地网关（当前方案）

把 MMSP 翻译成 OpenAI 协议，opencode 用**内置**的 `@ai-sdk/openai-compatible`
接网关，完全不需要自定义代码。

```text
opencode ──OpenAI──▶ aa-gateway ──MMSP──▶ Penguin Go
```

好处：

- opencode 侧零自定义代码，跟着官方升级走；
- 朋友不用 opencode 也能用（Cherry Studio、脚本、其他 agent）；
- 网关可独立测试、独立部署。

代价：

- 多一个本地进程（systemd 用户服务托管）；
- 需要维护协议转换（本项目就是）。

### 实现中的坑（已解决）

1. **工具调用历史必须整段提交**
   - `streamingResponse({ messages })`（无状态、整段）✅
   - 逐条 `streamingResponseStateful({ message })` 推进历史 → 在只有 assistant
     `tool_call` 的中间消息上会被上游拒绝（`InvalidRequestError`）
   - 结论：网关用一个请求发完整对话。

2. **Gemini 的 JSON Schema 限制**
   - `exclusiveMinimum` / `exclusiveMaximum` → 上游拒绝
   - `additionalProperties` → 上游拒绝
   - 处理：前者转 `minimum` / `maximum`，后者丢弃（见 `packages/gateway/src/schema.ts`）

3. **`inline_data.done.data` 必须是 Buffer**
   - MMSP SDK 内部用 `Buffer.isBuffer` 判断后再 base64 编码；
   - 传字符串会原样当对象 JSON.stringify，导致图片失效。

4. **`UniConfig` 没有 `top_p`**
   - 只支持 `max_tokens` / `temperature` 等；网关忽略客户端的 `top_p`。

5. **并发调用限制**
   - 同一个 `AutoLLMClient` 实例不支持并发 `stateful` 调用
     （`MmspClient has a stateful call in flight`）；
   - 网关每次请求新建 client 规避。

---

## 参考资料

- MMSP 文档：<https://mmsp.penguin.ooo/zh/docs/introduction/>
- MMSP GitHub：<https://github.com/Prism-Shadow/model-message-stream-protocol>
- OpenCode 插件（2.x）：<https://opencode.ai/docs/build/plugins/>
- OpenCode Provider 配置：<https://opencode.ai/docs/providers/>
- AI SDK `LanguageModelV3`：`@ai-sdk/provider` 包内 `index.d.ts`

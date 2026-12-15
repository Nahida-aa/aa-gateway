/**
 * MMSP 源协议：调用上游并产出 `UniEvent`。
 *
 * 设计要点：
 * - 每次请求新建 `AutoLLMClient`。同一实例不支持并发 stateful 调用
 *   （`ConcurrentCallError`），而网关天然会并发。
 * - 整个对话一次无状态提交。逐条推进历史时，只带 assistant `tool_call`
 *   的中间消息会被上游拒绝；完整对话一起发才被接受。
 */

import {
  AutoLLMClient,
  type UniConfig,
  type UniEvent,
  type UniMessage,
} from "@prismshadow/mmsp";

export interface MmspSourceOptions {
  /** 上游 MMSP 地址，例如 https://go.penguin.ooo/api/v1 */
  baseUrl: string;
  /** 上游 API key */
  apiKey: string;
}

export interface MmspSource {
  /** 流式请求：产出上游的全部 `UniEvent`（delta 直到 stop）。 */
  stream(
    modelID: string,
    messages: UniMessage[],
    config: UniConfig,
    signal?: AbortSignal,
  ): AsyncGenerator<UniEvent>;
}

export function createMmspSource(options: MmspSourceOptions): MmspSource {
  return {
    stream(modelID, messages, config, signal) {
      const client = new AutoLLMClient({
        model: modelID,
        clientType: "mmsp",
        baseUrl: options.baseUrl,
        apiKey: options.apiKey,
      });
      return client.streamingResponse({ messages, config, signal });
    },
  };
}

/**
 * OpenAI 目标协议。
 *
 * 把源协议的中间表示翻译成 OpenAI Chat Completions 的形状：
 * - 请求体（`OpenAIRequestBody`）→ 通用消息/配置
 * - 源协议事件 → OpenAI 分块 / 非流式响应
 */

export type { HandlerEvent } from "./handler";
export { createChatHandler } from "./handler";
export type {
  OpenAIContentPart,
  OpenAIMessage,
  OpenAIRequestBody,
  OpenAIToolCall,
} from "./request";
export {
  extractSystemPrompt,
  normalizeMessages,
  toConfig,
  toUniMessages,
} from "./request";
export type { OpenAIUsage } from "./response";
export { toFinishReason, toUsage } from "./response";

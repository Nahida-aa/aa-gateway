/**
 * 源协议事件 → OpenAI 用量与结束原因。
 */

import type { UsageMetadata } from "@prismshadow/mmsp";

export interface OpenAIToolCallChunk {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface OpenAIUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export function toUsage(usage: UsageMetadata | null | undefined): OpenAIUsage {
  const cached = usage?.cached_tokens ?? 0;
  const prompt = usage?.prompt_tokens ?? 0;
  const thoughts = usage?.thoughts_tokens ?? 0;
  const response = usage?.response_tokens ?? 0;
  return {
    prompt_tokens: cached + prompt,
    completion_tokens: thoughts + response,
    total_tokens: cached + prompt + thoughts + response,
  };
}

export function toFinishReason(
  reason: "stop" | "length" | "tool_call" | "unknown" | null,
): "stop" | "tool_calls" {
  return reason === "tool_call" ? "tool_calls" : "stop";
}

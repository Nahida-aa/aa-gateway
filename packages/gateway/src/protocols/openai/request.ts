/**
 * OpenAI Chat Completions 请求 → 通用消息/配置。
 */

import type { UniConfig, UniMessage } from "@prismshadow/mmsp";
import { sanitizeSchema } from "../../shared/schema";

export interface OpenAITextPart {
  type: "text";
  text: string;
}

export interface OpenAIImagePart {
  type: "image_url";
  image_url: { url: string } | string;
}

export type OpenAIContentPart = OpenAITextPart | OpenAIImagePart;

export interface OpenAIToolCall {
  id: string;
  type?: "function";
  function?: { name: string; arguments: string };
}

export interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | OpenAIContentPart[] | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

export interface OpenAIRequestBody {
  model: string;
  messages: OpenAIMessage[];
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  top_p?: number;
  tools?: Array<{
    type: "function";
    function: { name: string; description?: string; parameters?: unknown };
  }>;
  tool_choice?: unknown;
}

function toContentParts(content: OpenAIMessage["content"]): OpenAIContentPart[] {
  if (typeof content === "string") {
    return content ? [{ type: "text", text: content }] : [];
  }
  return Array.isArray(content) ? content : [];
}

export function toUniMessages(messages: OpenAIMessage[]): UniMessage[] {
  const out: UniMessage[] = [];

  for (const msg of messages) {
    // 系统提示词单独进入 config.system_prompt
    if (msg.role === "system") continue;

    const items: UniMessage["content_items"] = [];

    for (const part of toContentParts(msg.content)) {
      if (part.type === "text") {
        if (part.text) items.push({ type: "text.done", text: part.text });
        continue;
      }

      const url =
        typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
      if (!url) continue;

      if (url.startsWith("data:")) {
        const comma = url.indexOf(",");
        const mime =
          url.slice(0, comma).match(/^data:([^;]+)/)?.[1] ?? "application/octet-stream";
        items.push({
          type: "inline_data.done",
          mime_type: mime,
          // SDK 用 Buffer.isBuffer 判断后再 base64 编码，所以这里必须给 Buffer
          data: Buffer.from(url.slice(comma + 1), "base64"),
        });
      } else {
        items.push({ type: "image_url.done", image_url: url });
      }
    }

    for (const tc of msg.tool_calls ?? []) {
      items.push({
        type: "tool_call.done",
        name: tc.function?.name ?? "",
        arguments: tc.function?.arguments ?? "{}",
        tool_call_id: tc.id,
      });
    }

    if (msg.role === "tool") {
      items.push({
        type: "tool_result.done",
        text:
          typeof msg.content === "string"
            ? msg.content
            : JSON.stringify(msg.content ?? ""),
        tool_call_id: String(msg.tool_call_id ?? ""),
      });
      out.push({ role: "user", content_items: items });
    } else {
      out.push({
        role: msg.role === "user" ? "user" : "assistant",
        content_items: items,
      });
    }
  }

  return out;
}

export function extractSystemPrompt(messages: OpenAIMessage[]): string | undefined {
  const parts = messages
    .filter((m) => m.role === "system")
    .map((m) =>
      typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
    )
    .filter(Boolean);
  return parts.length ? parts.join("\n") : undefined;
}

export function toConfig(
  body: OpenAIRequestBody,
  systemPrompt: string | undefined,
): UniConfig {
  const config: UniConfig = {};

  if (systemPrompt) config.system_prompt = systemPrompt;
  if (body.max_tokens != null) config.max_tokens = body.max_tokens;
  if (body.max_completion_tokens != null) config.max_tokens = body.max_completion_tokens;
  if (body.temperature != null) config.temperature = body.temperature;
  // MMSP 的 UniConfig 没有 top_p；忽略它而不是报错

  if (body.tools?.length) {
    config.tools = body.tools
      .filter((t) => t.type === "function")
      .map((t) => ({
        name: t.function.name,
        description: t.function.description ?? "",
        parameters: sanitizeSchema(
          t.function.parameters ?? { type: "object", properties: {} },
        ) as Record<string, unknown>,
      }));
    if (body.tool_choice != null) {
      config.tool_choice = body.tool_choice as UniConfig["tool_choice"];
    }
  }

  return config;
}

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

/**
 * 把客户端的各种图片表示统一成 MMSP 的 `image_url.done`。
 *
 * 为什么用 `image_url.done` 而不是 `inline_data.done`：
 *
 * MMSP 的各家官方客户端支持的 item 类型不同。`deepseek-official` 只认
 * `text.done` / `image_url.done` / `thinking.done` / `tool_call.done` /
 * `tool_result.done`，遇到 `inline_data.done` 会直接抛
 * `Unknown item`，上游因此返回 400。而 `image_url.done` 在 google_genai、
 * deepseek_official 等客户端都被支持（data URL 会被就地解析），是更通用的形态。
 *
 * 客户端可能给出的形态：
 * - `data:image/png;base64,...` 的 data URL
 * - `http(s)://...` 的远程 URL
 * - 已被 JSON 序列化过的 Buffer：`{ type: "Buffer", data: [137, 80, ...] }`
 * - `{ data: [...] }` / `{ data: "base64" }` / `{ b64_json: "..." }` / `{ url: ... }`
 */
function isSerializedBuffer(v: unknown): v is { type: string; data: number[] } {
  if (v === null || typeof v !== "object") return false;
  const o = v as { type?: unknown; data?: unknown };
  return o.type === "Buffer" && Array.isArray(o.data);
}

function toDataUrl(mime: string, bytes: Uint8Array): string {
  return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
}

function imageItem(url: unknown): UniMessage["content_items"][number] | undefined {
  // 1) 字符串：data URL 或远程 URL，直接用
  if (typeof url === "string") {
    return url ? { type: "image_url.done", image_url: url } : undefined;
  }

  if (!url || typeof url !== "object") return undefined;

  const o = url as Record<string, unknown>;
  const mime =
    (o.mime_type as string | undefined) ??
    (o.mimeType as string | undefined) ??
    "image/png";

  // 2) 形如 { url: ... } —— 递归处理内层，保留外层 mime
  if (o.url !== undefined && o.url !== null) {
    const inner = imageItem(o.url);
    if (inner && o.url !== undefined) {
      // 内层若被转成 data URL 且外层指明了 mime，就用外层的 mime
      if ((o.mime_type || o.mimeType) && inner.type === "image_url.done") {
        const innerUrl = inner.image_url;
        if (typeof innerUrl === "string" && innerUrl.startsWith("data:")) {
          const comma = innerUrl.indexOf(",");
          if (comma > 0) {
            return {
              type: "image_url.done",
              image_url: `data:${mime};base64,${innerUrl.slice(comma + 1)}`,
            };
          }
        }
      }
      return inner;
    }
  }

  // 3) 序列化 Buffer → data URL
  if (isSerializedBuffer(url)) {
    return {
      type: "image_url.done",
      image_url: toDataUrl(mime, Uint8Array.from(url.data)),
    };
  }

  // 4) 其他宽松形态
  if (Array.isArray(o.data)) {
    return {
      type: "image_url.done",
      image_url: toDataUrl(mime, Uint8Array.from(o.data as number[])),
    };
  }
  if (ArrayBuffer.isView(o.data)) {
    const view = o.data as Uint8Array;
    return { type: "image_url.done", image_url: toDataUrl(mime, view) };
  }
  if (typeof o.data === "string") {
    const m = o.data.startsWith("data:") ? o.data : `data:${mime};base64,${o.data}`;
    return { type: "image_url.done", image_url: m };
  }
  if (typeof o.b64_json === "string") {
    return { type: "image_url.done", image_url: `data:${mime};base64,${o.b64_json}` };
  }

  return undefined;
}

function toUniContentItems(
  content: OpenAIMessage["content"],
): UniMessage["content_items"] {
  const items: UniMessage["content_items"] = [];

  for (const raw of toContentParts(content)) {
    const part = raw as unknown as Record<string, unknown>;
    const type = part.type;

    if (type === "text") {
      const text = part.text;
      if (typeof text === "string" && text) items.push({ type: "text.done", text });
      continue;
    }

    // 各种客户端的图片 part：image_url / image / input_image / file
    const candidate =
      part.image_url ?? part.image ?? part.input_image ?? part.source ?? part.file;
    const item = imageItem(candidate) ?? imageItem(part) ?? imageItem(part.data);
    if (item) items.push(item);
  }

  return items;
}

export function toUniMessages(messages: OpenAIMessage[]): UniMessage[] {
  const out: UniMessage[] = [];

  for (const msg of messages) {
    // 系统提示词单独进入 config.system_prompt
    if (msg.role === "system") continue;

    const items = toUniContentItems(msg.content);

    for (const tc of msg.tool_calls ?? []) {
      items.push({
        type: "tool_call.done",
        name: tc.function?.name ?? "",
        arguments: tc.function?.arguments ?? "{}",
        tool_call_id: tc.id,
      });
    }

    if (msg.role === "tool") {
      const text =
        typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
      // 客户端常把工具结果同时塞成 text 和 tool_result。同一段文本出现两次，
      // 模型会把 tool_result 当成新的用户发言、再次发起工具调用（表现为吐出
      // <||DSML||> 之类的原始标记）。这里只保留 tool_result。
      const deduped = items.filter(
        (it) => !(it.type === "text.done" && it.text.trim() === text.trim()),
      );
      deduped.push({
        type: "tool_result.done",
        text,
        tool_call_id: String(msg.tool_call_id ?? ""),
      });
      out.push({ role: "user", content_items: deduped });
    } else {
      out.push({
        role: msg.role === "user" ? "user" : "assistant",
        content_items: items,
      });
    }
  }

  // Google 要求一个 model turn 里的所有 functionCall，其 functionResponse
  // 必须出现在同一个 user turn 里（数量相等）。客户端通常把每次工具结果
  // 作为独立的 role:"tool" 消息发来，这里把连续的纯 tool_result 消息合并。
  return mergeConsecutiveToolResults(out);
}

/**
 * 把连续的、只含 tool_result.done 的 user 消息合并为一条。
 * 这样 google-genai 会把它们放进同一个 user content，functionResponse 数量
 * 才能与前面 assistant turn 的 functionCall 对齐。
 */
function mergeConsecutiveToolResults(messages: UniMessage[]): UniMessage[] {
  const out: UniMessage[] = [];
  for (const msg of messages) {
    const isToolResultOnly =
      msg.role === "user" &&
      msg.content_items.length > 0 &&
      msg.content_items.every((it) => it.type === "tool_result.done");

    const prev = out[out.length - 1];
    const prevIsToolResultOnly =
      prev?.role === "user" &&
      prev.content_items.length > 0 &&
      prev.content_items.every((it) => it.type === "tool_result.done");

    if (isToolResultOnly && prevIsToolResultOnly) {
      // 合并：保留各自的 tool_result item（它们带不同的 tool_call_id）
      prev.content_items = [...prev.content_items, ...msg.content_items];
    } else {
      out.push(msg);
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

/**
 * 兜底清洗：MMSP SDK 的 `encodeWire` 用 `Buffer.isBuffer` 判断是否转 base64。
 * 如果调用方（或任何中间层）把 Buffer 序列化成了 `{type:"Buffer",data:[...]}`，
 * SDK 不会识别，最终上游会报 `Unknown item`。这里统一转回真正的 Buffer。
 */
/**
 * 兜底清洗：MMSP SDK 的 `encodeWire` 用 `Buffer.isBuffer` 判断是否转 base64。
 * 如果调用方（或任何中间层）把 Buffer 序列化成了 `{type:"Buffer",data:[...]}`，
 * SDK 不会识别，最终上游会报 `Unknown item`。这里统一转回真正的 Buffer。
 *
 * 不只处理 `inline_data.done` / `inline_thinking.done`，而是递归扫描每个 item：
 * 任何形如 `{ type: "Buffer", data: number[] }` 的值都还原，避免新增的类型漏掉。
 */
export function normalizeMessages(messages: UniMessage[]): UniMessage[] {
  return messages.map((msg) => ({
    ...msg,
    content_items: msg.content_items.map((item) => deepRestoreBuffers(item)),
  })) as UniMessage[];
}

function looksLikeBuffer(v: unknown): v is { type: "Buffer"; data: number[] } {
  if (v === null || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return o.type === "Buffer" && Array.isArray(o.data);
}

function deepRestoreBuffers<T>(value: T): T {
  if (looksLikeBuffer(value)) {
    return Buffer.from((value as { data: number[] }).data) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((v) => deepRestoreBuffers(v)) as unknown as T;
  }
  if (value !== null && typeof value === "object" && !Buffer.isBuffer(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = deepRestoreBuffers(v);
    }
    return out as T;
  }
  return value;
}

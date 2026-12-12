/**
 * OpenAI Chat Completions 的 HTTP 处理器。
 */

import type { UniConfig, UniEvent, UniMessage } from "@prismshadow/mmsp";
import type { OpenAIRequestBody } from "./request";
import {
  extractSystemPrompt,
  normalizeMessages,
  toConfig,
  toUniMessages,
} from "./request";
import { toFinishReason, toUsage } from "./response";

/** 源协议只需实现这一个方法。 */
export interface Source {
  stream(
    modelID: string,
    messages: UniMessage[],
    config: UniConfig,
  ): AsyncGenerator<UniEvent>;
}

export interface ChatHandlerOptions {
  source: Source;
  models: string[];
  /** `/v1/models` 里 `owned_by` 字段 */
  ownedBy?: string;
  /** 调试：把原始请求体写到这个函数里（只在设置时生效） */
  onBody?: (body: unknown) => void;
}

function json(status: number, body: unknown): Response {
  return Response.json(body, { status });
}

function apiError(
  status: number,
  message: string,
  type = "invalid_request_error",
): Response {
  return json(status, { error: { message, type } });
}

export function createChatHandler(options: ChatHandlerOptions) {
  const { source, models, ownedBy = "aa-gateway", onBody } = options;

  async function streamChat(
    body: OpenAIRequestBody,
    modelID: string,
    messages: UniMessage[],
    config: UniConfig,
  ): Promise<Response> {
    const id = `chatcmpl-${Date.now().toString(36)}`;
    const created = Math.floor(Date.now() / 1000);
    const encoder = new TextEncoder();

    const readable = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (payload: unknown) =>
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));

        const chunk = (
          delta: Record<string, unknown>,
          finishReason: string | null = null,
        ) => ({
          id,
          object: "chat.completion.chunk",
          created,
          model: modelID,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        });

        try {
          send(chunk({ role: "assistant", content: "" }));

          let finishReason: "stop" | "tool_calls" = "stop";
          let usage = toUsage(null);

          for await (const event of source.stream(modelID, messages, config)) {
            for (const item of event.content_items) {
              if (item.type === "text.delta") {
                send(chunk({ content: item.text }));
              } else if (item.type === "thinking.delta") {
                send(chunk({ reasoning_content: item.thinking }));
              } else if (item.type === "tool_call.done") {
                send(
                  chunk({
                    tool_calls: [
                      {
                        index: 0,
                        id: item.tool_call_id,
                        type: "function",
                        function: { name: item.name, arguments: item.arguments },
                      },
                    ],
                  }),
                );
              } else if (item.type === "inline_data.done") {
                // 模型生成的图片：OpenAI Chat 协议没有标准字段，用 images 数组传出
                send(
                  chunk({
                    images: [
                      {
                        mime_type: item.mime_type,
                        b64_json: Buffer.from(item.data).toString("base64"),
                      },
                    ],
                  }),
                );
              }
            }

            if (event.event_type === "stop") {
              finishReason = toFinishReason(event.finish_reason);
              usage = toUsage(event.usage_metadata);
            }
          }

          send({
            ...chunk({}, finishReason),
            ...(body.stream_options?.include_usage ? { usage } : {}),
          });
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          send({ error: { message, type: "server_error" } });
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        } finally {
          controller.close();
        }
      },
    });

    return new Response(readable, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
  }

  async function jsonChat(
    modelID: string,
    messages: UniMessage[],
    config: UniConfig,
  ): Promise<Response> {
    const id = `chatcmpl-${Date.now().toString(36)}`;
    const created = Math.floor(Date.now() / 1000);

    let text = "";
    const toolCalls: Array<{
      id: string;
      type: "function";
      function: { name: string; arguments: string };
    }> = [];
    let finishReason: "stop" | "tool_calls" = "stop";
    let usage = toUsage(null);

    try {
      for await (const event of source.stream(modelID, messages, config)) {
        for (const item of event.content_items) {
          if (item.type === "text.delta") {
            text += item.text;
          } else if (item.type === "tool_call.done") {
            toolCalls.push({
              id: item.tool_call_id,
              type: "function",
              function: { name: item.name, arguments: item.arguments },
            });
          }
        }

        if (event.event_type === "stop") {
          finishReason = toFinishReason(event.finish_reason);
          usage = toUsage(event.usage_metadata);
        }
      }

      const message: Record<string, unknown> = {
        role: "assistant",
        content: text || null,
      };
      if (toolCalls.length) message.tool_calls = toolCalls;

      return json(200, {
        id,
        object: "chat.completion",
        created,
        model: modelID,
        choices: [{ index: 0, message, finish_reason: finishReason }],
        usage,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return apiError(500, message, "server_error");
    }
  }

  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/v1/models" && req.method === "GET") {
      return json(200, {
        object: "list",
        data: models.map((id) => ({ id, object: "model", owned_by: ownedBy })),
      });
    }

    if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
      let body: OpenAIRequestBody;
      try {
        body = (await req.json()) as OpenAIRequestBody;
      } catch {
        return apiError(400, "请求体不是合法 JSON");
      }
      onBody?.(body);

      const modelID = body.model;
      if (!modelID || !models.includes(modelID)) {
        return apiError(404, `未知模型：${modelID}`);
      }

      const systemPrompt = extractSystemPrompt(body.messages ?? []);
      const config = toConfig(body, systemPrompt);
      const messages = normalizeMessages(toUniMessages(body.messages ?? []));

      return body.stream
        ? streamChat(body, modelID, messages, config)
        : jsonChat(modelID, messages, config);
    }

    return apiError(404, `未知路径：${url.pathname}`);
  };
}

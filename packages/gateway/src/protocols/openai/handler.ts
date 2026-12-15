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
    signal?: AbortSignal,
  ): AsyncGenerator<UniEvent>;
}

/**
 * 可观测性事件。server 层把它们写到 journal，便于在 journalctl 里
 * 精确定位请求生命周期、上游错误和客户端断连。
 */
export type HandlerEvent =
  | {
      kind: "request";
      id: string;
      model: string;
      messageCount: number;
      stream: boolean;
      at: number;
    }
  | {
      kind: "done";
      id: string;
      model: string;
      finishReason: string;
      durationMs: number;
      chunks: number;
    }
  | {
      kind: "upstream-error";
      id: string;
      model: string;
      message: string;
      durationMs: number;
      chunks: number;
    }
  | {
      kind: "client-aborted";
      id: string;
      model: string;
      durationMs: number;
      chunks: number;
    };

export interface ChatHandlerOptions {
  source: Source;
  models: string[];
  /** `/v1/models` 里 `owned_by` 字段 */
  ownedBy?: string;
  /** 调试：把原始请求体写到这个函数里（只在设置时生效） */
  onBody?: (body: unknown) => void;
  /** 可观测性：请求生命周期事件 */
  onEvent?: (event: HandlerEvent) => void;
  /** 上游调用超时（毫秒）。默认 5 分钟。 */
  upstreamTimeoutMs?: number;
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
  const {
    source,
    models,
    ownedBy = "aa-gateway",
    onBody,
    onEvent,
    upstreamTimeoutMs = 5 * 60 * 1000,
  } = options;

  async function streamChat(
    req: Request,
    body: OpenAIRequestBody,
    modelID: string,
    messages: UniMessage[],
    config: UniConfig,
  ): Promise<Response> {
    const id = `chatcmpl-${Date.now().toString(36)}`;
    const created = Math.floor(Date.now() / 1000);
    const started = Date.now();
    const encoder = new TextEncoder();

    // 合并客户端断开信号与超时信号。客户端断开时及时中止上游，
    // 超时时也能主动收尾而不是无限等待。
    let chunksSent = 0;
    let finished = false;
    let closing = false; // 主动收尾标记：正常结束时不再上报 abort

    const controllerAbort = new AbortController();
    const timeoutSignal = AbortSignal.timeout(upstreamTimeoutMs);
    const signal = AbortSignal.any([req.signal, timeoutSignal, controllerAbort.signal]);
    signal.addEventListener("abort", () => {
      if (closing) return;
      const timedOut = timeoutSignal.aborted && !req.signal.aborted;
      onEvent?.({
        kind: timedOut ? "upstream-error" : "client-aborted",
        id,
        model: modelID,
        message: timedOut ? `上游超时（${upstreamTimeoutMs}ms）` : "客户端断开连接",
        durationMs: Date.now() - started,
        chunks: chunksSent,
      });
    });

    const readable = new ReadableStream<Uint8Array>({
      async start(controller) {
        let closed = false;
        // enqueue/close 必须幂等：客户端可能已经断开（controller 已关闭），
        // 此时再次 enqueue 会抛错，让 start() 的 Promise reject，进而导致
        // Bun 把连接 reset，客户端看到 ECONNRESET。这里吞掉此类错误。
        const safeEnqueue = (bytes: Uint8Array) => {
          if (closed) return;
          try {
            controller.enqueue(bytes);
            chunksSent++;
          } catch {
            closed = true;
          }
        };
        const safeClose = () => {
          if (closed) return;
          closed = true;
          try {
            controller.close();
          } catch {
            // 已关闭
          }
        };
        const send = (payload: unknown) =>
          safeEnqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));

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

        let finishReason: "stop" | "tool_calls" = "stop";

        try {
          send(chunk({ role: "assistant", content: "" }));

          for await (const event of source.stream(modelID, messages, config, signal)) {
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
              const usage = toUsage(event.usage_metadata);
              send({
                ...chunk({}, finishReason),
                ...(body.stream_options?.include_usage ? { usage } : {}),
              });
              safeEnqueue(encoder.encode("data: [DONE]\n\n"));
              finished = true;
            }
          }

          if (!finished) {
            // 上游流结束但没有 stop 事件：补一个 finish，避免客户端一直等
            send(chunk({}, finishReason));
            safeEnqueue(encoder.encode("data: [DONE]\n\n"));
          }

          onEvent?.({
            kind: "done",
            id,
            model: modelID,
            finishReason,
            durationMs: Date.now() - started,
            chunks: chunksSent,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          onEvent?.({
            kind: "upstream-error",
            id,
            model: modelID,
            message,
            durationMs: Date.now() - started,
            chunks: chunksSent,
          });
          // 客户端已断开时不再写 error chunk（enqueue 会失败，但被 safeEnqueue 吞掉）
          if (!req.signal.aborted) {
            send({ error: { message, type: "server_error" } });
            safeEnqueue(encoder.encode("data: [DONE]\n\n"));
          }
        } finally {
          closing = true;
          controllerAbort.abort();
          safeClose();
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
    req: Request,
    modelID: string,
    messages: UniMessage[],
    config: UniConfig,
  ): Promise<Response> {
    const id = `chatcmpl-${Date.now().toString(36)}`;
    const created = Math.floor(Date.now() / 1000);
    const started = Date.now();
    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(upstreamTimeoutMs)]);

    let text = "";
    const toolCalls: Array<{
      id: string;
      type: "function";
      function: { name: string; arguments: string };
    }> = [];
    let finishReason: "stop" | "tool_calls" = "stop";
    let usage = toUsage(null);
    let chunks = 0;

    try {
      for await (const event of source.stream(modelID, messages, config, signal)) {
        chunks++;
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

      onEvent?.({
        kind: "done",
        id,
        model: modelID,
        finishReason,
        durationMs: Date.now() - started,
        chunks,
      });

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
      const kind = req.signal.aborted ? "client-aborted" : "upstream-error";
      onEvent?.({
        kind,
        id,
        model: modelID,
        message,
        durationMs: Date.now() - started,
        chunks,
      });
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

      onEvent?.({
        kind: "request",
        id: `pending-${Date.now().toString(36)}`,
        model: modelID,
        messageCount: messages.length,
        stream: Boolean(body.stream),
        at: Date.now(),
      });

      return body.stream
        ? streamChat(req, body, modelID, messages, config)
        : jsonChat(req, modelID, messages, config);
    }

    return apiError(404, `未知路径：${url.pathname}`);
  };
}

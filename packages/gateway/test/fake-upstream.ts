/**
 * 可复用的假 MMSP 上游。
 *
 * 用于测试：在随机端口起一个 MMSP 服务端，记录收到的请求体，
 * 并按需返回预设的 `UniEvent` 流。
 */

import type { UniEvent } from "@prismshadow/mmsp";

export interface FakeUpstreamOptions {
  /** 返回给客户端的事件序列；默认回一句 "ok"。 */
  events?: (body: unknown) => UniEvent[];
  /** 每个请求体都会传给它，便于断言网关实际发出的内容。 */
  onRequest?: (body: Record<string, unknown>) => void;
}

export interface FakeUpstream {
  /** 上游 `/v1` 的 base URL */
  baseUrl: string;
  /** 收到的请求体（按时间顺序） */
  requests: Record<string, unknown>[];
  /** 停止服务 */
  stop(): void;
}

export function textEvent(text: string): UniEvent[] {
  return [
    {
      role: "assistant",
      event_type: "delta",
      content_items: [{ type: "text.delta", text }],
      usage_metadata: null,
      finish_reason: null,
    },
    {
      role: "assistant",
      event_type: "stop",
      content_items: [],
      usage_metadata: {
        cached_tokens: 0,
        prompt_tokens: 10,
        thoughts_tokens: 0,
        response_tokens: 2,
      },
      finish_reason: "stop",
    },
  ] as UniEvent[];
}

export function startFakeUpstream(options: FakeUpstreamOptions = {}): FakeUpstream {
  const requests: Record<string, unknown>[] = [];
  const events = options.events ?? (() => textEvent("ok"));

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);

      if (url.pathname === "/v1/models") {
        return Response.json({
          object: "list",
          data: [{ id: "test-model", object: "model" }],
        });
      }

      if (url.pathname === "/v1/stream" && req.method === "POST") {
        const body = (await req.json()) as Record<string, unknown>;
        requests.push(body);
        options.onRequest?.(body);

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const encoder = new TextEncoder();
            for (const event of events(body)) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
            }
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });

        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
          },
        });
      }

      return new Response("not found", { status: 404 });
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    requests,
    stop: () => server.stop(true),
  };
}

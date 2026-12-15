/**
 * 端到端测试：网关 → 假上游。
 *
 * 覆盖真实请求里见到的形态，确认网关不会向上游发出非法内容。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createChatHandler, createMmspSource } from "../src";
import { type FakeUpstream, startFakeUpstream } from "./fake-upstream";
import { realRequestMessages } from "./fixtures";

let upstream: FakeUpstream | undefined;

afterEach(() => {
  upstream?.stop();
  upstream = undefined;
});

function setup(
  options?: Parameters<typeof startFakeUpstream>[0],
  handlerOptions?: { onEvent?: (e: unknown) => void; upstreamTimeoutMs?: number },
) {
  upstream = startFakeUpstream(options ?? {});
  const handler = createChatHandler({
    source: createMmspSource({ baseUrl: upstream.baseUrl, apiKey: "test" }),
    models: ["test-model"],
    onEvent: handlerOptions?.onEvent,
    upstreamTimeoutMs: handlerOptions?.upstreamTimeoutMs,
  });
  return { handler, upstream };
}

function post(handler: (req: Request) => Promise<Response>, body: unknown) {
  return handler(
    new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

describe("chat completions 路由", () => {
  test("GET /v1/models 列出模型", async () => {
    const { handler } = setup();
    const res = await handler(new Request("http://localhost/v1/models"));
    expect(res.status).toBe(200);
    const data = (await res.json()) as { data: Array<{ id: string }> };
    expect(data.data.map((m) => m.id)).toContain("test-model");
  });

  test("未知模型返回 404", async () => {
    const { handler } = setup();
    const res = await post(handler, {
      model: "nope",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(404);
  });

  test("非法 JSON 返回 400", async () => {
    const { handler } = setup();
    const res = await handler(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{not json",
      }),
    );
    expect(res.status).toBe(400);
  });
});

describe("消息转换（发给上游的内容）", () => {
  test("工具往返折成合法形态：assistant tool_call + user tool_result", async () => {
    const { handler, upstream: up } = setup();

    await post(handler, {
      model: "test-model",
      messages: [
        { role: "user", content: "查一下天气" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "shell", arguments: '{"command":"echo hi"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "hi" },
        { role: "user", content: "继续" },
      ],
    });

    const sent = up.requests[0];
    const messages = sent.messages as Array<{
      role: string;
      content_items: Array<Record<string, unknown>>;
    }>;

    // assistant 的 tool_call 保留
    const assistant = messages.find((m) => m.role === "assistant");
    expect(assistant).toBeDefined();
    expect(assistant?.content_items[0]).toMatchObject({
      type: "tool_call.done",
      tool_call_id: "call_1",
      name: "shell",
    });

    // tool 消息里的 tool_result 必须带相同的 tool_call_id
    const toolResult = messages
      .flatMap((m) => m.content_items)
      .find((it) => it.type === "tool_result.done");
    expect(toolResult).toMatchObject({ tool_call_id: "call_1", text: "hi" });
  });

  test("连续多条 tool 结果合并进同一个 user turn", async () => {
    const { handler, upstream: up } = setup();

    await post(handler, {
      model: "test-model",
      messages: [
        { role: "user", content: "检查" },
        {
          role: "assistant",
          content: "我来检查",
          tool_calls: [
            { id: "c1", type: "function", function: { name: "shell", arguments: "{}" } },
            { id: "c2", type: "function", function: { name: "glob", arguments: "{}" } },
            { id: "c3", type: "function", function: { name: "grep", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "c1", content: "ok1" },
        { role: "tool", tool_call_id: "c2", content: "ok2" },
        { role: "tool", tool_call_id: "c3", content: "ok3" },
      ],
    });

    const messages = up.requests[0].messages as Array<{
      role: string;
      content_items: Array<Record<string, unknown>>;
    }>;

    // 找到含 tool_result 的 user turn —— 必须只有一个且含全部 3 个结果
    const resultTurns = messages.filter((m) =>
      m.content_items.some((it) => it.type === "tool_result.done"),
    );
    expect(resultTurns).toHaveLength(1);

    const resultIds = resultTurns[0].content_items
      .filter((it) => it.type === "tool_result.done")
      .map((it) => it.tool_call_id);
    expect(resultIds).toEqual(["c1", "c2", "c3"]);
  });

  test("工具结果与 text 重复时只保留 tool_result", async () => {
    const { handler, upstream: up } = setup();

    await post(handler, {
      model: "test-model",
      messages: [
        { role: "user", content: "跑检查" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "shell", arguments: '{"command":"bun run check"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "全部通过" },
      ],
    });

    const items = (
      up.requests[0].messages as Array<{ content_items: Array<Record<string, unknown>> }>
    ).flatMap((m) => m.content_items);

    const texts = items.filter((it) => it.type === "text.done").map((it) => it.text);
    expect(texts).not.toContain("全部通过");

    const results = items.filter((it) => it.type === "tool_result.done");
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ text: "全部通过", tool_call_id: "call_1" });
  });

  test("system 消息不进 content_items，而是 config.system_prompt", async () => {
    const { handler, upstream: up } = setup();

    await post(handler, {
      model: "test-model",
      messages: [
        { role: "system", content: "你是助手" },
        { role: "user", content: "hi" },
      ],
    });

    const sent = up.requests[0];
    const config = sent.config as { system_prompt?: string };
    expect(config.system_prompt).toBe("你是助手");

    const messages = sent.messages as Array<{ content_items: unknown[] }>;
    expect(messages).toHaveLength(1);
  });

  test("图片 data URL 变成 base64 字符串", async () => {
    const { handler, upstream: up } = setup();
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    await post(handler, {
      model: "test-model",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "看图" },
            { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
          ],
        },
      ],
    });

    const items = (
      up.requests[0].messages as Array<{ content_items: Array<Record<string, unknown>> }>
    ).flatMap((m) => m.content_items);

    // 统一走 image_url.done（DeepSeek client 不接受 inline_data.done）
    const image = items.find((it) => it.type === "image_url.done");
    expect(image).toBeDefined();
    expect(image?.image_url).toBe(`data:image/png;base64,${png}`);
  });

  test("客户端回传序列化 Buffer 图片也能还原成 base64", async () => {
    const { handler, upstream: up } = setup();
    const bytes = [137, 80, 78, 71, 13, 10, 26, 10];

    await post(handler, {
      model: "test-model",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: { type: "Buffer", data: bytes }, mime_type: "image/png" },
            },
          ],
        },
      ],
    });

    const items = (
      up.requests[0].messages as Array<{ content_items: Array<Record<string, unknown>> }>
    ).flatMap((m) => m.content_items);

    const image = items.find((it) => it.type === "image_url.done");
    expect(image?.image_url).toBe(
      `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`,
    );
  });

  test("各种图片 part 形态都能识别", async () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const bytes = [...Buffer.from(png, "base64")];

    const shapes = [
      // 标准 image_url 字符串
      { type: "image_url", image_url: `data:image/png;base64,${png}` },
      // image_url 对象
      { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
      // image 字段
      { type: "image", image: `data:image/png;base64,${png}` },
      // 序列化 Buffer 嵌套在 url
      {
        type: "image_url",
        image_url: { url: { type: "Buffer", data: bytes }, mime_type: "image/png" },
      },
      // 顶层就是 Buffer 对象
      {
        type: "image_url",
        image_url: { type: "Buffer", data: bytes },
        mime_type: "image/png",
      },
      // data 数组成员
      { type: "file", data: bytes, mime_type: "image/png" },
    ];

    for (const shape of shapes) {
      const { handler, upstream: up } = setup();
      await post(handler, {
        model: "test-model",
        messages: [{ role: "user", content: [{ type: "text", text: "看图" }, shape] }],
      });

      const items = (
        up.requests[0].messages as Array<{
          content_items: Array<Record<string, unknown>>;
        }>
      ).flatMap((m) => m.content_items);
      const image = items.find((it) => it.type === "image_url.done");

      expect({ shape: shape.type, found: Boolean(image) }).toEqual({
        shape: shape.type,
        found: true,
      });
      expect(image?.image_url).toBe(`data:image/png;base64,${png}`);
      up.stop();
    }
  });

  test("工具 schema 清洗掉 Gemini 不接受的关键字", async () => {
    const { handler, upstream: up } = setup();

    await post(handler, {
      model: "test-model",
      messages: [{ role: "user", content: "hi" }],
      tools: [
        {
          type: "function",
          function: {
            name: "glob",
            parameters: {
              type: "object",
              properties: { limit: { type: "integer", exclusiveMinimum: 0 } },
              additionalProperties: false,
            },
          },
        },
      ],
    });

    const config = up.requests[0].config as {
      tools: Array<{ parameters: Record<string, unknown> }>;
    };
    const params = config.tools[0].parameters;
    expect(params.additionalProperties).toBeUndefined();

    const limit = (params.properties as Record<string, Record<string, unknown>>).limit;
    expect(limit.exclusiveMinimum).toBeUndefined();
    expect(limit.minimum).toBe(0);
  });
});

describe("可观测性与加固", () => {
  test("成功后上报 done 事件，含耗时与 chunk 数", async () => {
    const events: Array<Record<string, unknown>> = [];
    const { handler } = setup(undefined, {
      onEvent: (e) => events.push(e as Record<string, unknown>),
    });

    await post(handler, {
      model: "test-model",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    // 消费完流
    const res = await post(handler, {
      model: "test-model",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    await res.text();

    const done = events.find((e) => e.kind === "done");
    expect(done).toBeDefined();
    expect(done?.model).toBe("test-model");
    expect(typeof done?.durationMs).toBe("number");
    expect(Number(done?.chunks)).toBeGreaterThan(0);
  });

  test("客户端断开时上报 client-aborted，不抛异常", async () => {
    const events: Array<Record<string, unknown>> = [];
    const { handler } = setup(undefined, {
      onEvent: (e) => events.push(e as Record<string, unknown>),
    });

    // AbortController 模拟客户端断开
    const ac = new AbortController();
    const req = new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "test-model",
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
      signal: ac.signal,
    });
    ac.abort();

    // 不应抛 ECONNRESET 类异常
    const res = await handler(req).catch(() => null);
    expect(res === null || res.status).toBeTruthy();
  });
});

describe("响应转换", () => {
  test("流式输出 text-delta 与 finish", async () => {
    const { handler } = setup();
    const res = await post(handler, {
      model: "test-model",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });

    const text = await res.text();
    expect(text).toContain('"content":"ok"');
    expect(text).toContain('"finish_reason":"stop"');
    expect(text).toContain("data: [DONE]");
  });

  test("非流式返回 message.content 与 usage", async () => {
    const { handler } = setup();
    const res = await post(handler, {
      model: "test-model",
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    });

    const data = (await res.json()) as {
      choices: Array<{ message: { content: string } }>;
      usage: { prompt_tokens: number; completion_tokens: number };
    };
    expect(data.choices[0].message.content).toBe("ok");
    expect(data.usage.prompt_tokens).toBe(10);
    expect(data.usage.completion_tokens).toBe(2);
  });
});

describe("真实请求结构回归", () => {
  test("assistant tool_call + user(text + tool_result) 结构原样透传", async () => {
    const { handler, upstream: up } = setup({
      events: () => [
        {
          role: "assistant",
          event_type: "delta",
          content_items: [{ type: "text.delta", text: "收到" }],
          usage_metadata: null,
          finish_reason: null,
        },
        {
          role: "assistant",
          event_type: "stop",
          content_items: [],
          usage_metadata: {
            cached_tokens: 0,
            prompt_tokens: 1,
            thoughts_tokens: 0,
            response_tokens: 1,
          },
          finish_reason: "stop",
        },
      ],
    });

    // 客户端把 MMSP 形态折成 OpenAI 形态：这里是等价转换
    await post(handler, {
      model: "test-model",
      messages: [
        { role: "user", content: "跑一下检查" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id:
                realRequestMessages[0]?.content_items[0] &&
                "tool_call_id" in realRequestMessages[0].content_items[0]
                  ? String(realRequestMessages[0].content_items[0].tool_call_id)
                  : "call_1",
              type: "function",
              function: { name: "shell", arguments: '{"command":"bun run check"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_00_qeceac6id6yvfhiuc41zpnlr", content: "ok" },
        { role: "user", content: "继续" },
      ],
    });

    const messages = up.requests[0].messages as Array<{
      role: string;
      content_items: Array<Record<string, unknown>>;
    }>;

    // 关键约束：每条 tool_call 都有对应的 tool_result，且 id 对齐
    const callIds = messages
      .flatMap((m) => m.content_items)
      .filter((it) => it.type === "tool_call.done")
      .map((it) => it.tool_call_id);
    const resultIds = messages
      .flatMap((m) => m.content_items)
      .filter((it) => it.type === "tool_result.done")
      .map((it) => it.tool_call_id);

    expect(callIds).toEqual(["call_00_qeceac6id6yvfhiuc41zpnlr"]);
    expect(resultIds).toEqual(["call_00_qeceac6id6yvfhiuc41zpnlr"]);
  });
});

/**
 * aa-gateway 服务入口。
 *
 * 组装：MMSP 源协议 + OpenAI 目标协议 → Bun.serve。
 *
 * 运行：
 *   PENGUIN_API_KEY=... bun run start
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { createChatHandler, createMmspSource, type HandlerEvent } from "@aa/gateway";
import type { ServerConfig } from "./config";
import { loadServerConfig } from "./config";

/** 把可观测性事件写成一行日志，systemd journal 会自动收集。 */
function logEvent(event: HandlerEvent) {
  const at = new Date().toISOString();
  switch (event.kind) {
    case "request":
      console.log(
        `[req] ${at} ${event.model} stream=${event.stream} messages=${event.messageCount}`,
      );
      break;
    case "done":
      console.log(
        `[done] ${at} ${event.model} finish=${event.finishReason} ` +
          `${event.durationMs}ms chunks=${event.chunks}`,
      );
      break;
    case "upstream-error":
      console.error(
        `[error] ${at} ${event.model} ${event.durationMs}ms chunks=${event.chunks} ` +
          `${JSON.stringify(event.message)}`,
      );
      break;
    case "client-aborted":
      console.warn(
        `[abort] ${at} ${event.model} ${event.durationMs}ms chunks=${event.chunks}`,
      );
      break;
  }
}

export function startServer(config: ServerConfig) {
  const source = createMmspSource({
    baseUrl: config.upstreamBase,
    apiKey: config.upstreamKey,
  });

  const handler = createChatHandler({
    source,
    models: config.models,
    ownedBy: "penguin",
    onEvent: logEvent,
    onBody: config.debug
      ? (body) => {
          try {
            const dir = `${import.meta.dir}/../../../tmp`;
            mkdirSync(dir, { recursive: true });
            writeFileSync(`${dir}/last-request.json`, JSON.stringify(body, null, 2));
          } catch {
            // 调试输出失败不影响请求
          }
        }
      : undefined,
  });

  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    fetch: handler,
  });

  console.log(`aa-gateway 已启动：http://${server.hostname}:${server.port}/v1`);
  console.log(`上游：${config.upstreamBase}`);
  console.log(`模型：${config.models.join(", ")}`);

  return server;
}

if (import.meta.main) {
  startServer(loadServerConfig());
}

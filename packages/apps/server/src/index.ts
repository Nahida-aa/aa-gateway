/**
 * aa-gateway 服务入口。
 *
 * 组装：MMSP 源协议 + OpenAI 目标协议 → Bun.serve。
 *
 * 运行：
 *   PENGUIN_API_KEY=... bun run start
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { createChatHandler, createMmspSource } from "@aa/gateway";
import type { ServerConfig } from "./config";
import { loadServerConfig } from "./config";

export function startServer(config: ServerConfig) {
  const source = createMmspSource({
    baseUrl: config.upstreamBase,
    apiKey: config.upstreamKey,
  });

  const handler = createChatHandler({
    source,
    models: config.models,
    ownedBy: "penguin",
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

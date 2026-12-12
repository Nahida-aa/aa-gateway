/**
 * 运行时配置，全部来自环境变量。
 */

export interface ServerConfig {
  /** 上游 MMSP 服务地址，例如 https://go.penguin.ooo/api/v1 */
  upstreamBase: string;
  /** 上游 API key */
  upstreamKey: string;
  /** 本地监听端口 */
  port: number;
  /** 本地监听地址 */
  host: string;
  /** 对外暴露的模型 ID 列表 */
  models: string[];
  /** 是否输出调试日志 */
  debug: boolean;
}

const DEFAULT_MODELS = [
  "deepseek-flash",
  "deepseek-v4-pro",
  "gemini-3.1-flash-lite",
  "gemini-3.1-pro-preview",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.6-flash",
  "gemini-3.8-flash",
  "gemini-4-argon",
  "gemini-4-hydrogen",
];

export function loadServerConfig(
  env: Record<string, string | undefined> = process.env,
): ServerConfig {
  const upstreamKey = env.PENGUIN_API_KEY ?? env.MMSP_API_KEY ?? "";
  if (!upstreamKey) {
    throw new Error(
      "缺少上游 API key：请设置 PENGUIN_API_KEY（Penguin Go）或 MMSP_API_KEY（其他 MMSP 服务）。",
    );
  }

  const models = env.GATEWAY_MODELS
    ? env.GATEWAY_MODELS.split(",")
        .map((m) => m.trim())
        .filter(Boolean)
    : DEFAULT_MODELS;

  return {
    upstreamBase: env.MMSP_BASE_URL ?? "https://go.penguin.ooo/api/v1",
    upstreamKey,
    port: Number(env.PORT ?? 25753),
    host: env.HOST ?? "127.0.0.1",
    models,
    debug: env.GATEWAY_DEBUG === "1" || env.GATEWAY_DEBUG === "true",
  };
}

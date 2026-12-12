/**
 * MMSP 源协议。
 *
 * MMSP（Model Message Stream Protocol）是所有模型服务商之上的统一消息/流式协议。
 * 本目录负责：
 * - 用 `@prismshadow/mmsp` 调通上游
 * - 把 MMSP 的 `UniEvent` 交给 OpenAI 目标协议转换
 */

export type { MmspSource, MmspSourceOptions } from "./source";
export { createMmspSource } from "./source";

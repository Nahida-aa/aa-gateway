/**
 * @aa/gateway 协议转换核心。
 *
 * 分层：
 * - `protocols/<name>/`  每种协议的实现。目前有 MMSP（源）和 OpenAI（目标）。
 * - `shared/`            跨协议共用工具。
 *
 * 加新协议时直接新增 `protocols/<name>/` 目录，不改动现有命名。
 */

export * from "./protocols/mmsp";
export * from "./protocols/openai";
export { sanitizeSchema } from "./shared/schema";

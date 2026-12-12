/**
 * 校验一份 MMSP 请求体是否会被上游接受。
 *
 * 用法：
 *   bun run script/check-request.ts /path/to/q_b.json
 *
 * 检查项：
 * - `inline_data.done` / `inline_thinking.done` 的 data 必须是 base64 字符串
 * - tool schema 不应含 Gemini 拒绝的关键字
 * - 每条 tool_call 都应有对应 tool_result
 */

import { readFileSync } from "node:fs";

interface Item {
  type?: string;
  data?: unknown;
  tool_call_id?: string;
  mime_type?: string;
  [k: string]: unknown;
}

interface Message {
  role?: string;
  content_items?: Item[];
}

interface Body {
  messages?: Message[];
  config?: { tools?: Array<{ name?: string; parameters?: unknown }> };
}

const path = process.argv[2];
if (!path) {
  console.error("用法: bun run script/check-request.ts <request.json>");
  process.exit(1);
}

const body = JSON.parse(readFileSync(path, "utf8")) as Body;
const messages = body.messages ?? [];

const problems: string[] = [];

// 1) inline data 必须是 base64 字符串
let inlineCount = 0;
for (const [i, msg] of messages.entries()) {
  for (const item of msg.content_items ?? []) {
    if (
      !item.type?.startsWith("inline_data") &&
      !item.type?.startsWith("inline_thinking")
    ) {
      continue;
    }
    inlineCount++;
    if (typeof item.data !== "string") {
      problems.push(
        `[${i}] ${item.type} 的 data 不是字符串（${typeof item.data}）—— ` +
          `SDK 不会编码，上游会报 Unknown item`,
      );
    } else if (!/^[A-Za-z0-9+/]*={0,2}$/.test(item.data.slice(0, 200))) {
      problems.push(`[${i}] ${item.type} 的 data 看起来不是合法 base64`);
    }
  }
}

// 2) tool schema 不应含 Gemini 拒绝的关键字
for (const tool of body.config?.tools ?? []) {
  const json = JSON.stringify(tool.parameters ?? {});
  if (json.includes("additionalProperties")) {
    problems.push(`工具 ${tool.name} 的 schema 含 additionalProperties`);
  }
  if (json.includes("exclusiveMinimum") || json.includes("exclusiveMaximum")) {
    problems.push(`工具 ${tool.name} 的 schema 含 exclusiveMinimum/Maximum`);
  }
}

// 3) tool_call 与 tool_result 配对
const callIds = new Set<string>();
const resultIds = new Set<string>();
for (const msg of messages) {
  for (const item of msg.content_items ?? []) {
    if (item.type === "tool_call.done" && item.tool_call_id)
      callIds.add(item.tool_call_id);
    if (item.type === "tool_result.done" && item.tool_call_id)
      resultIds.add(item.tool_call_id);
  }
}
for (const id of callIds) {
  if (!resultIds.has(id)) problems.push(`tool_call ${id} 缺少对应的 tool_result`);
}
for (const id of resultIds) {
  if (!callIds.has(id)) problems.push(`tool_result ${id} 没有对应的 tool_call`);
}

// 汇总
console.log(`消息数: ${messages.length}`);
console.log(`inline data: ${inlineCount} 个`);
console.log(`工具: ${(body.config?.tools ?? []).length} 个`);

if (problems.length === 0) {
  console.log("\n✓ 未发现问题，这份请求会被上游接受");
  process.exit(0);
}

console.log(`\n✗ 发现 ${problems.length} 个问题：`);
for (const p of problems.slice(0, 20)) console.log("  - " + p);
if (problems.length > 20) console.log(`  ... 还有 ${problems.length - 20} 个`);
process.exit(1);

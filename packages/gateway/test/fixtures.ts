/**
 * 真实请求体夹具。
 *
 * 来自 opencode 通过网关的一次真实请求（已裁剪长参数内容，保留结构）。
 * 覆盖以下形态：
 * - assistant 消息只含 `tool_call.done`
 * - user 消息同时含 `text.done` 与相同 tool_call_id 的 `tool_result.done`
 * - 连续多条 user 消息
 * - 系统提示语挂在 user 文本里
 */

import type { UniMessage } from "@prismshadow/mmsp";

export const TOOL_CALL_1 = "call_00_qeceac6id6yvfhiuc41zpnlr";
export const TOOL_CALL_2 = "call_00_jn6u40m10o70uop7r2jew1rj";
export const TOOL_CALL_3 = "call_00_5nlfz7p8qyjm8es8rjoaw43z";

export const realRequestMessages: UniMessage[] = [
  {
    role: "assistant",
    content_items: [
      {
        type: "tool_call.done",
        name: "shell",
        arguments:
          '{"command":"cd /home/aa/repos/studio_ls/aa-image-tool && python3 - <<PY ... PY"}',
        tool_call_id: TOOL_CALL_1,
      },
    ],
    created_at: 1797101422480,
  },
  {
    role: "user",
    content_items: [
      {
        type: "text.done",
        text: "DemoRow: 11\nChecked 44 files in 60ms. Fixed 2 files.",
      },
      {
        type: "tool_result.done",
        text: "DemoRow: 11\nChecked 44 files in 60ms. Fixed 2 files.",
        tool_call_id: TOOL_CALL_1,
      },
    ],
    created_at: 1797101422480,
  },
  {
    role: "assistant",
    content_items: [
      {
        type: "tool_call.done",
        name: "shell",
        arguments:
          '{"command":"cd /home/aa/repos/studio_ls/aa-image-tool && sed -n \'1,45p\' ..."}',
        tool_call_id: TOOL_CALL_2,
      },
    ],
    created_at: 1797101422480,
  },
  {
    role: "user",
    content_items: [
      { type: "text.done", text: "import {\n  Alert,\n  Button,\n  CopyIcon,\n}" },
      {
        type: "tool_result.done",
        text: "import {\n  Alert,\n  Button,\n  CopyIcon,\n}",
        tool_call_id: TOOL_CALL_2,
      },
    ],
    created_at: 1797101422480,
  },
  {
    role: "assistant",
    content_items: [
      {
        type: "tool_call.done",
        name: "shell",
        arguments: '{"command":"... typecheck && build ..."}',
        tool_call_id: TOOL_CALL_3,
      },
    ],
    created_at: 1797101422480,
  },
  {
    role: "user",
    content_items: [
      { type: "text.done", text: "Checked 44 files in 52ms. No fixes applied." },
      {
        type: "tool_result.done",
        text: "Checked 44 files in 52ms. No fixes applied.",
        tool_call_id: TOOL_CALL_3,
      },
    ],
    created_at: 1797101422480,
  },
  {
    role: "user",
    content_items: [
      {
        type: "text.done",
        text: '<system-update>\nThe context under "t3-code" changed and supersedes the previous value:\n...',
      },
    ],
    created_at: 1797101422480,
  },
  {
    role: "user",
    content_items: [{ type: "text.done", text: "继续" }],
    created_at: 1797101422480,
  },
  {
    role: "user",
    content_items: [{ type: "text.done", text: "继续" }],
    created_at: 1797101422480,
  },
];

/** 对应的 OpenAI 形态请求体（客户端视角）。 */
export const realOpenAIRequest = {
  model: "deepseek-flash",
  stream: true,
  stream_options: { include_usage: true },
  messages: [
    // 客户端会把这些工具往返折成 assistant.tool_calls + role:"tool"
    { role: "user" as const, content: "继续" },
  ],
};

/**
 * JSON Schema 清洗。
 *
 * Gemini 等上游拒绝 JSON Schema 的若干关键字，直接透传会导致
 * `Model request failed`：
 * - `exclusiveMinimum` / `exclusiveMaximum` → 转成 `minimum` / `maximum`
 * - `additionalProperties` → 丢弃
 */

type JsonSchema = Record<string, unknown>;

export function sanitizeSchema(schema: unknown): unknown {
  if (schema === null || typeof schema !== "object") return schema;
  if (Array.isArray(schema)) return schema.map(sanitizeSchema);

  const out: JsonSchema = {};
  for (const [key, value] of Object.entries(schema as JsonSchema)) {
    if (key === "additionalProperties") continue;
    if (key === "exclusiveMinimum" || key === "exclusiveMaximum") {
      const bound = key === "exclusiveMinimum" ? "minimum" : "maximum";
      if (typeof value === "number") out[bound] = value;
      continue;
    }
    out[key] = sanitizeSchema(value);
  }
  return out;
}

import { z } from "zod";

import type { McpToolResult } from "@/src/lib/admin/mcp/protocol";

// Claude Code refuses tool output much past 25,000 tokens, so a long result
// (an export) is cut with a note instead of failing there.
export const MAX_RESULT_CHARACTERS = 60_000;

/** A tool's answer. Without extra spaces: a long list then fits further. */
export function toolText(body: unknown, { isError = false, cut = false, notes = [] }: { isError?: boolean; cut?: boolean; notes?: string[] } = {}): McpToolResult {
  const full = typeof body === "string" ? body : JSON.stringify(body);
  const after = notes.map((note) => ({ type: "text" as const, text: `[${note}]` }));
  if (isError) return { isError: true, content: [{ type: "text", text: full.slice(0, MAX_RESULT_CHARACTERS) }] };
  if (full.length <= MAX_RESULT_CHARACTERS && !cut) return { content: [{ type: "text", text: full }, ...after] };
  return {
    content: [
      { type: "text", text: full.slice(0, MAX_RESULT_CHARACTERS) },
      { type: "text", text: `[Cut short: showing the first ${MAX_RESULT_CHARACTERS.toLocaleString("en-US")}${cut ? "" : ` of ${full.length.toLocaleString("en-US")}`} characters. Ask for less at a time.]` },
      ...after,
    ],
  };
}

export function toolInputSchema(schema: z.ZodObject): Record<string, unknown> {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  return rest;
}

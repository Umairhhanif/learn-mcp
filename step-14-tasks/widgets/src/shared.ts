import type { CallToolResult } from "@modelcontextprotocol/server";

// The text part of a tool result, which is where our tools put their summary
// or their error message.
export function textOf(result: CallToolResult): string {
  return result.content
    .filter((block) => block.type === "text")
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("\n");
}

// The structured data a tool returned, or null when the host sent none.
// Widgets treat it as untrusted: it is only ever rendered as text.
export function structuredOf<T>(result: CallToolResult): T | null {
  const value = result.structuredContent as T | undefined;
  return value ?? null;
}

const amount = new Intl.NumberFormat(undefined, {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

// Numbers come from Postgres as strings sometimes (numeric), so accept both.
export function formatAmount(value: number | string): string {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? `PKR ${amount.format(number)}` : String(value);
}

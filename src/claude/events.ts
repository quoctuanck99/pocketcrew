import path from "node:path";

/**
 * The subset of Claude Code's `--output-format stream-json` messages we rely on.
 * Everything is parsed defensively: unknown types/fields are ignored so that new
 * CLI versions don't break us.
 */
export type StreamMessage =
  | { type: "system"; subtype?: string; session_id?: string; model?: string; [k: string]: unknown }
  | {
      type: "assistant";
      message?: { content?: ContentBlock[] };
      parent_tool_use_id?: string | null;
    }
  | { type: "user"; message?: { content?: ContentBlock[] | string } }
  | ResultMessage
  | { type: string; [k: string]: unknown };

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; is_error?: boolean; content?: unknown }
  | { type: string; [k: string]: unknown };

export interface ResultMessage {
  type: "result";
  subtype?: string;
  is_error?: boolean;
  result?: string;
  session_id?: string;
  total_cost_usd?: number;
  duration_ms?: number;
  num_turns?: number;
  permission_denials?: unknown[];
  terminal_reason?: string;
  api_error_status?: number | null;
}

/** Normalised activity events surfaced to the rest of the app. */
export type Activity =
  | { kind: "init"; sessionId: string; model?: string }
  | { kind: "text"; text: string }
  | { kind: "tool"; name: string; summary: string; isSubagent: boolean };

export function parseLine(line: string): StreamMessage | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const obj = JSON.parse(trimmed) as unknown;
    if (obj && typeof obj === "object" && typeof (obj as { type?: unknown }).type === "string") {
      return obj as StreamMessage;
    }
  } catch {
    // not JSON — ignore
  }
  return undefined;
}

export function toActivities(msg: StreamMessage, cwd: string): Activity[] {
  if (msg.type === "system" && (msg as { subtype?: string }).subtype === "init") {
    const m = msg as { session_id?: string; model?: string };
    return m.session_id ? [{ kind: "init", sessionId: m.session_id, model: m.model }] : [];
  }
  if (msg.type !== "assistant") return [];
  const m = msg as { message?: { content?: ContentBlock[] }; parent_tool_use_id?: string | null };
  const isSubagent = Boolean(m.parent_tool_use_id);
  const out: Activity[] = [];
  for (const block of m.message?.content ?? []) {
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      if (!isSubagent) out.push({ kind: "text", text: block.text });
    } else if (block.type === "tool_use" && typeof block.name === "string") {
      const input = (block.input ?? {}) as Record<string, unknown>;
      out.push({
        kind: "tool",
        name: block.name,
        summary: summarizeToolUse(block.name, input, cwd),
        isSubagent,
      });
    }
  }
  return out;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

export function oneLine(s: string, max = 120): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function rel(p: string | undefined, cwd: string): string {
  if (!p) return "?";
  const r = path.relative(cwd, p);
  return r && !r.startsWith("..") && !path.isAbsolute(r) ? r : p;
}

/** Short human-readable description of a tool call, for progress messages. */
export function summarizeToolUse(
  name: string,
  input: Record<string, unknown>,
  cwd: string,
): string {
  switch (name) {
    case "Bash":
      return `$ ${oneLine(str(input.command) ?? "", 100)}`;
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return `${name} ${rel(str(input.file_path) ?? str(input.notebook_path), cwd)}`;
    case "Glob":
    case "Grep":
      return `${name} ${oneLine(str(input.pattern) ?? "", 80)}`;
    case "WebFetch":
      return `WebFetch ${oneLine(str(input.url) ?? "", 80)}`;
    case "WebSearch":
      return `WebSearch ${oneLine(str(input.query) ?? "", 80)}`;
    case "Task":
    case "Agent":
      return `${name}: ${oneLine(str(input.description) ?? str(input.prompt) ?? "", 80)}`;
    case "TodoWrite":
      return "Update todo list";
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
      return mcp ? `${mcp[1]}.${mcp[2]}` : name;
    }
  }
}

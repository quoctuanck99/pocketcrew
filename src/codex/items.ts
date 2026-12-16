import path from "node:path";
import type { Activity } from "../agents/types.js";
import { oneLine } from "../claude/events.js";

/**
 * The parts of `codex app-server` (v2 protocol) that pocketcrew relies on, typed
 * loosely and read defensively so that new Codex versions don't break us.
 */
export interface CodexItem {
  type: string;
  id?: string;
  [k: string]: unknown;
}

export interface CodexTurnInfo {
  id: string;
  status?: "completed" | "interrupted" | "failed" | "inProgress" | (string & {});
  items?: CodexItem[];
  error?: { message?: string; additionalDetails?: string | null } | null;
  durationMs?: number | null;
}

/** What a tool call looks like to pocketcrew's approval flow (same shape as Claude Code's). */
export interface PermissionAsk {
  toolName: string;
  input: Record<string, unknown>;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/**
 * Codex runs commands as `/bin/zsh -lc '<command>'`; show only the command.
 */
export function unwrapShell(command: string): string {
  const m = /^(?:\S*\/)?(?:ba|z|da|k)?sh\s+-l?c\s+([\s\S]+)$/.exec(command.trim());
  if (!m) return command.trim();
  const inner = m[1]!.trim();
  if (inner.length >= 2 && inner.startsWith("'") && inner.endsWith("'")) {
    return inner.slice(1, -1).replace(/'\\''/g, "'");
  }
  if (inner.length >= 2 && inner.startsWith('"') && inner.endsWith('"')) {
    return inner.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
  }
  return inner;
}

function rel(p: string | undefined, cwd: string): string {
  if (!p) return "?";
  const r = path.relative(cwd, p);
  return r && !r.startsWith("..") && !path.isAbsolute(r) ? r : p;
}

function changePaths(item: CodexItem | undefined): string[] {
  const changes = Array.isArray(item?.changes) ? (item.changes as unknown[]) : [];
  return changes
    .map((c) => str((c as { path?: unknown })?.path))
    .filter((p): p is string => Boolean(p));
}

/** Progress activity for an item Codex started (tools) or completed (messages). */
export function itemActivity(
  item: CodexItem,
  phase: "started" | "completed",
  cwd: string,
): Activity | undefined {
  if (phase === "completed") {
    if (item.type === "agentMessage" && str(item.text)?.trim()) {
      return { kind: "text", text: str(item.text)! };
    }
    return undefined;
  }
  const tool = (name: string, summary: string): Activity => ({
    kind: "tool",
    name,
    summary,
    isSubagent: false,
  });
  switch (item.type) {
    case "commandExecution":
      return tool("Bash", `$ ${oneLine(unwrapShell(str(item.command) ?? ""), 100)}`);
    case "fileChange": {
      const paths = changePaths(item).map((p) => rel(p, cwd));
      return tool("Edit", `Edit ${oneLine(paths.join(", ") || "files", 100)}`);
    }
    case "mcpToolCall": {
      const server = str(item.server) ?? "?";
      const name = str(item.tool) ?? "?";
      return tool(`mcp__${server}__${name}`, `${server}.${name}`);
    }
    case "dynamicToolCall":
      return tool(str(item.tool) ?? "tool", str(item.tool) ?? "tool");
    case "webSearch":
      return tool("WebSearch", `WebSearch ${oneLine(str(item.query) ?? "", 80)}`);
    case "imageView":
      return tool("ViewImage", `View ${rel(str(item.path), cwd)}`);
    case "collabAgentToolCall":
      return tool("Agent", `Agent: ${oneLine(str(item.prompt) ?? str(item.tool) ?? "", 80)}`);
    default:
      return undefined;
  }
}

/** The turn's final answer: the last final-phase agent message, else the last message. */
export function finalAnswer(messages: CodexItem[]): string {
  const agent = messages.filter((m) => m.type === "agentMessage" && str(m.text)?.trim());
  const final = agent.filter((m) => m.phase === "final_answer");
  const pick = final.at(-1) ?? agent.at(-1);
  return str(pick?.text)?.trim() ?? "";
}

// ---------------------------------------------------------------- approvals

/** item/commandExecution/requestApproval → a "Bash" (or "Network") permission request. */
export function commandApprovalAsk(p: Record<string, unknown>): PermissionAsk {
  const command = unwrapShell(str(p.command) ?? "");
  const reason = str(p.reason);
  const net = p.networkApprovalContext as { host?: unknown; protocol?: unknown } | null | undefined;
  if (net && str(net.host)) {
    return {
      toolName: "Network",
      input: {
        host: str(net.host),
        protocol: str(net.protocol),
        command: command || undefined,
        description: reason,
      },
    };
  }
  const stdin = p.kind === "writeStdin";
  return {
    toolName: "Bash",
    input: {
      command,
      cwd: str(p.cwd),
      description: stdin ? `Send input to a running command${reason ? `: ${reason}` : ""}` : reason,
    },
  };
}

/**
 * item/fileChange/requestApproval → a "FileChange" permission request, using the
 * item's diff. Codex only asks for edits outside its sandbox, so "always" must stay
 * specific to these files (see alwaysRuleFor), unlike Claude Code's in-project "Edit".
 */
export function fileChangeAsk(
  p: Record<string, unknown>,
  item: CodexItem | undefined,
): PermissionAsk {
  const changes = Array.isArray(item?.changes) ? (item.changes as Record<string, unknown>[]) : [];
  const grantRoot = str(p.grantRoot);
  return {
    toolName: "FileChange",
    input: {
      file_path: changePaths(item).join(", ") || grantRoot || "(files)",
      diff: changes.map((c) => str(c.diff) ?? "").join("\n") || undefined,
      description: str(p.reason) ?? (grantRoot ? `Allow writes under ${grantRoot}` : undefined),
    },
  };
}

/** item/permissions/requestApproval → a "Permissions" request (extra network/file access). */
export function permissionsAsk(p: Record<string, unknown>): PermissionAsk {
  return {
    toolName: "Permissions",
    input: { description: str(p.reason), permissions: p.permissions, cwd: str(p.cwd) },
  };
}

/** Legacy execCommandApproval (v1 protocol), in case a Codex version still sends it. */
export function legacyExecAsk(p: Record<string, unknown>): PermissionAsk {
  const cmd = Array.isArray(p.command) ? (p.command as unknown[]).map(String) : [];
  const shell = cmd.length >= 3 && /sh$/.test(cmd[0] ?? "") && /^-l?c$/.test(cmd[1] ?? "");
  return {
    toolName: "Bash",
    input: {
      command: shell ? cmd.slice(2).join(" ") : cmd.join(" "),
      cwd: str(p.cwd),
      description: str(p.reason),
    },
  };
}

/** Grant exactly what a permissions request asked for (dropping nulls). */
export function grantedPermissions(requested: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (requested && typeof requested === "object") {
    for (const [k, v] of Object.entries(requested)) if (v != null) out[k] = v;
  }
  return out;
}

/** The coding agents pocketcrew can drive. */
export const ENGINES = ["claude", "codex"] as const;
export type Engine = (typeof ENGINES)[number];

export const ENGINE_LABEL: Record<Engine, string> = {
  claude: "Claude Code",
  codex: "Codex",
};

/** Normalised activity events surfaced to the rest of the app. */
export type Activity =
  | { kind: "init"; sessionId: string; model?: string }
  | { kind: "text"; text: string }
  | { kind: "tool"; name: string; summary: string; isSubagent: boolean };

export type TurnSubtype =
  | "success"
  | "error_max_turns"
  | "error_during_execution"
  | "error_max_budget_usd"
  | "aborted"
  | "timeout"
  | "crashed"
  | (string & {});

export interface TurnResult {
  ok: boolean;
  subtype: TurnSubtype;
  /** Final assistant message on success, otherwise a human-readable error. */
  text: string;
  /** The agent's conversation id (Claude Code session id, Codex thread id). */
  sessionId: string;
  costUsd: number;
  durationMs: number;
  numTurns: number;
  stderrTail: string;
  /** Whether the agent got as far as starting or resuming the conversation. */
  initialized: boolean;
  /** Resuming failed because the agent no longer has the conversation. */
  missingConversation?: boolean;
}

/** One running turn of an agent, whatever the engine. */
export interface AgentTurn {
  readonly done: Promise<TurnResult>;
  /** Stop the turn. The conversation itself is kept and can be resumed later. */
  abort(reason?: "aborted" | "timeout"): void;
}

/** True when resuming failed because the conversation is gone, so a fresh one is needed. */
export function isMissingConversation(r: TurnResult): boolean {
  return Boolean(r.missingConversation);
}

export function failedTurn(subtype: TurnSubtype, text: string): TurnResult {
  return {
    ok: false,
    subtype,
    text,
    sessionId: "",
    costUsd: 0,
    durationMs: 0,
    numTurns: 0,
    stderrTail: "",
    initialized: false,
  };
}

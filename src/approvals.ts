import { randomBytes } from "node:crypto";
import type { Logger } from "./logger.js";

/** "window" = allow everything in this session for ALLOW_WINDOW_MS. */
export type ApprovalAnswer = "allow" | "deny" | "always" | "window";

export const ALLOW_WINDOW_MS = 10 * 60_000;
export type ApprovalOutcome = ApprovalAnswer | "timeout" | "cancelled";

export interface ApprovalRequest {
  id: string;
  chatId: number;
  sessionId: string;
  sessionName: string;
  toolName: string;
  input: Record<string, unknown>;
  /** Permission rule added when the user picks "always", e.g. "Edit" or "Bash(npm test)". */
  alwaysRule: string;
  createdAt: number;
}

/** How approval requests are shown to and settled in the chat UI (Telegram). */
export interface ApprovalUi {
  show(req: ApprovalRequest): Promise<void>;
  settle(req: ApprovalRequest, outcome: ApprovalOutcome): Promise<void>;
}

interface Pending {
  req: ApprovalRequest;
  resolve: (o: ApprovalOutcome) => void;
  timer: NodeJS.Timeout;
}

/** Permission rule that "always allow" grants for a given tool call. */
export function alwaysRuleFor(toolName: string, input: Record<string, unknown>): string {
  if (toolName === "Bash" && typeof input.command === "string") {
    const cmd = input.command.trim();
    // Exact-command rule. Multi-line or huge commands, and ones containing rule
    // or list syntax (")", the "*" wildcard, ","), can't be expressed safely as a rule.
    if (cmd && cmd.length <= 300 && !/[\n)*,]/.test(cmd)) {
      return `Bash(${cmd})`;
    }
  }
  // Codex asks for network access per host.
  if (toolName === "Network" && typeof input.host === "string" && /^[\w.:-]+$/.test(input.host)) {
    return `Network(${input.host})`;
  }
  // Codex edits outside its sandbox: always allow those exact files only.
  if (toolName === "FileChange" && typeof input.file_path === "string") {
    return `FileChange(${input.file_path})`;
  }
  // Codex asks for extra sandbox permissions: always allow exactly the same request only.
  if (toolName === "Permissions") {
    return `Permissions(${JSON.stringify(input.permissions ?? null)})`;
  }
  return toolName;
}

/** Does an already-granted rule cover this call? Mirrors alwaysRuleFor. */
export function ruleCovers(
  rules: readonly string[],
  toolName: string,
  input: Record<string, unknown>,
) {
  return rules.includes(toolName) || rules.includes(alwaysRuleFor(toolName, input));
}

/**
 * Brokers tool-permission prompts from worker sessions to the user. A request
 * resolves when the user taps a button, when it times out (→ deny), or when its
 * session is stopped.
 */
export class ApprovalBroker {
  private readonly pending = new Map<string, Pending>();
  /** Recently settled outcomes, for UI races (bounded). */
  private readonly settled = new Map<string, ApprovalOutcome>();
  private ui: ApprovalUi | undefined;

  constructor(
    private readonly timeoutMs: number,
    private readonly log: Logger,
  ) {}

  setUi(ui: ApprovalUi): void {
    this.ui = ui;
  }

  async request(
    params: Omit<ApprovalRequest, "id" | "createdAt" | "alwaysRule">,
  ): Promise<ApprovalOutcome> {
    if (!this.ui) return "deny";
    const req: ApprovalRequest = {
      ...params,
      id: randomBytes(6).toString("base64url"),
      alwaysRule: alwaysRuleFor(params.toolName, params.input),
      createdAt: Date.now(),
    };
    const outcome = new Promise<ApprovalOutcome>((resolve) => {
      const timer = setTimeout(() => this.finish(req.id, "timeout"), this.timeoutMs);
      timer.unref();
      this.pending.set(req.id, { req, resolve, timer });
    });
    try {
      await this.ui.show(req);
    } catch (err) {
      this.log.error({ err, tool: req.toolName }, "failed to show approval request");
      this.finish(req.id, "cancelled");
    }
    return outcome;
  }

  isPending(id: string): boolean {
    return this.pending.has(id);
  }

  outcomeOf(id: string): ApprovalOutcome | undefined {
    return this.settled.get(id);
  }

  /**
   * Called from the UI when the user answers. Returns undefined if the request is
   * gone, or belongs to another chat than the one answering.
   */
  answer(id: string, answer: ApprovalAnswer, fromChatId?: number): ApprovalRequest | undefined {
    const p = this.pending.get(id);
    if (!p) return undefined;
    if (fromChatId !== undefined && fromChatId !== p.req.chatId) return undefined;
    this.finish(id, answer);
    return p.req;
  }

  cancelForSession(sessionId: string): void {
    this.settleSession(sessionId, "cancelled");
  }

  /** Settle every pending request of a session the same way (e.g. after "allow all"). */
  settleSession(sessionId: string, outcome: ApprovalOutcome): void {
    for (const [id, p] of this.pending) {
      if (p.req.sessionId === sessionId) this.finish(id, outcome);
    }
  }

  cancelAll(): void {
    for (const id of [...this.pending.keys()]) this.finish(id, "cancelled");
  }

  private finish(id: string, outcome: ApprovalOutcome): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    this.settled.set(id, outcome);
    if (this.settled.size > 200) this.settled.delete(this.settled.keys().next().value!);
    p.resolve(outcome);
    this.log.info({ session: p.req.sessionId, tool: p.req.toolName, outcome }, "approval settled");
    this.ui
      ?.settle(p.req, outcome)
      .catch((err) => this.log.warn({ err }, "failed to settle approval"));
  }
}

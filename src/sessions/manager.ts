import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  type Activity,
  type AgentTurn,
  ENGINE_LABEL,
  type Engine,
  failedTurn,
  isMissingConversation,
  type TurnResult,
} from "../agents/types.js";
import { ALLOW_WINDOW_MS, type ApprovalBroker, alwaysRuleFor, ruleCovers } from "../approvals.js";
import { ClaudeTurn } from "../claude/runner.js";
import { type CodexApprovalPolicy, type CodexSandbox, CodexTurn } from "../codex/turn.js";
import { type Config, chatEngines, configuredModel, type PermissionMode } from "../config.js";
import type { Logger } from "../logger.js";
import { engineOf, type SessionRecord, type Store } from "../store.js";
import type { Workspace } from "../workspace.js";
import { Semaphore } from "./semaphore.js";

/** Who asked for a turn: the orchestrator agent, or the user directly (attach mode). */
export type TurnOrigin = "orchestrator" | "user";

export interface McpEndpoint {
  url: string;
  token: string;
  headers: Record<string, string>;
}

/** The answer to a worker's permission request. */
export type PermissionDecision = { allow: true } | { allow: false; message: string };

/** How a pocketcrew permission mode translates to Codex's sandbox and approval policy. */
export function codexPolicy(mode: PermissionMode): {
  sandbox: CodexSandbox;
  approvalPolicy: CodexApprovalPolicy;
  autoReview?: boolean;
} {
  switch (mode) {
    case "default":
      return { sandbox: "workspace-write", approvalPolicy: "untrusted" };
    case "auto":
      return { sandbox: "workspace-write", approvalPolicy: "on-request", autoReview: true };
    case "plan":
      return { sandbox: "read-only", approvalPolicy: "on-request" };
    case "bypassPermissions":
      return { sandbox: "danger-full-access", approvalPolicy: "never" };
    default:
      return { sandbox: "workspace-write", approvalPolicy: "on-request" };
  }
}

export interface SessionManagerDeps {
  config: Config;
  store: Store;
  workspace: Workspace;
  logger: Logger;
  /** Environment for spawned agent processes (secrets already stripped). */
  childEnv: NodeJS.ProcessEnv;
  /** Brokers permission prompts to the user. */
  approvals: ApprovalBroker;
  /** Engines whose CLI was found at startup. */
  engines: ReadonlySet<Engine>;
  /** --mcp-config (file path or JSON) a Claude Code worker uses to reach pocketcrew. */
  workerMcp: (sessionId: string) => string;
  /** pocketcrew's MCP endpoint for a Codex worker (send_file). */
  workerMcpEndpoint: (sessionId: string) => McpEndpoint;
  /** Extra directories a worker may access besides its cwd (e.g. its chat's uploads). */
  sharedDirs: (session: SessionRecord) => string[];
}

export interface SessionEvents {
  queued: [session: SessionRecord, prompt: string, origin: TurnOrigin];
  turnStart: [session: SessionRecord, prompt: string, origin: TurnOrigin];
  activity: [session: SessionRecord, activity: Activity];
  turnEnd: [session: SessionRecord, result: TurnResult, prompt: string, origin: TurnOrigin];
}

interface QueuedTurn {
  prompt: string;
  origin: TurnOrigin;
}

interface Runtime {
  queue: QueuedTurn[];
  current?: AgentTurn;
  /** Aborts waiting for a concurrency slot. */
  waitAbort?: AbortController;
  processing: boolean;
  recentActivity: string[];
}

export class SessionError extends Error {
  override name = "SessionError";
}

const MAX_RECENT_ACTIVITY = 40;

export const WORKER_SYSTEM_PROMPT = `
You are running headless as a pocketcrew worker session: the user drives you from Telegram, usually through an orchestrator agent.
- Nobody watches your intermediate output. Only your final message is delivered, so end every turn with a concise, self-contained report: what you did, the outcome, and anything the user must decide or do next. Write it in the language of the request you received.
- Work autonomously. Do not stop to ask for confirmation on routine steps. If you are genuinely blocked or a decision is the user's to make, end your turn with a clear question.
- Tool permissions you lack are requested from the user on Telegram; a denial means "don't", so adapt rather than retry the same call.
- To hand the user a file (screenshot, report, build artifact), call the send_file tool of the pocketcrew MCP server.
`.trim();

/** Added for Codex workers, whose sandbox blocks the network and writes outside the project. */
export const CODEX_WORKER_ADDENDUM = `
- Your commands run in a sandbox. When one fails because of it (no network access, a path that isn't writable), don't give up or report the failure: run it again requesting escalated permissions, with a one-line reason. The request reaches the user on Telegram, who can approve it.
`.trim();

/**
 * Owns the worker sessions (Claude Code or Codex): creation, a per-session FIFO of turns,
 * a global concurrency limit, stop/close, and lifecycle events for the UI.
 */
export class SessionManager extends EventEmitter<SessionEvents> {
  private readonly runtimes = new Map<string, Runtime>();
  private readonly slots: Semaphore;
  private readonly log: Logger;
  private closing = false;
  private readonly allowAllUntil = new Map<string, number>();

  constructor(private readonly d: SessionManagerDeps) {
    super();
    this.slots = new Semaphore(d.config.maxConcurrentTurns);
    this.log = d.logger.child({ mod: "sessions" });
    this.recoverAfterRestart();
  }

  /** Turns that were in flight when the process died are gone; mark them so. */
  private recoverAfterRestart(): void {
    for (const s of this.d.store.listSessions()) {
      if (s.status === "running" || s.status === "queued") {
        this.d.store.updateSession(s.id, {
          status: "idle",
          lastError: "Interrupted: pocketcrew restarted while this session was working.",
        });
      }
    }
  }

  private rt(id: string): Runtime {
    let r = this.runtimes.get(id);
    if (!r) {
      r = { queue: [], processing: false, recentActivity: [] };
      this.runtimes.set(id, r);
    }
    return r;
  }

  create(input: {
    chatId: number;
    name: string;
    cwd: string;
    createDir?: boolean;
    engine?: Engine;
    model?: string;
    permissionMode?: PermissionMode;
  }): SessionRecord {
    const engine = input.engine ?? this.defaultEngine(input.chatId);
    if (!this.d.engines.has(engine)) {
      const bin = engine === "codex" ? "CODEX_BIN" : "CLAUDE_BIN";
      throw new SessionError(
        `${ENGINE_LABEL[engine]} isn't available on this machine (install it, or set ${bin}, and restart pocketcrew).`,
      );
    }
    const cwd = this.d.workspace.ensureDir(input.cwd, input.createDir ?? false);
    const now = Date.now();
    const rec: SessionRecord = {
      id: this.d.store.allocateSessionId(),
      name: input.name.trim().slice(0, 60) || "session",
      chatId: input.chatId,
      cwd,
      engine,
      claudeSessionId: randomUUID(),
      started: false,
      status: "idle",
      model: input.model || configuredModel(this.d.config, engine, "worker"),
      permissionMode: input.permissionMode ?? this.d.config.workerPermissionMode,
      alwaysAllowedTools: [],
      createdAt: now,
      updatedAt: now,
      turns: 0,
      totalCostUsd: 0,
    };
    this.d.store.putSession(rec);
    this.log.info({ session: rec.id, cwd, name: rec.name, engine }, "session created");
    return rec;
  }

  /** Engine for a chat's new sessions: its /engine choice, else the config default. */
  defaultEngine(chatId: number): Engine {
    return chatEngines(this.d.config, this.d.store.getChat(chatId), this.d.engines).worker;
  }

  get(id: string): SessionRecord | undefined {
    return this.d.store.getSession(id);
  }

  /**
   * Find an open session of a chat by id ("s3", "3") or by unique name. Name
   * prefixes are accepted only when `prefix` is set (for humans typing commands).
   */
  find(chatId: number, ref: string, { prefix = false } = {}): SessionRecord | undefined {
    const r = ref.trim().toLowerCase();
    if (!r) return undefined;
    const sessions = this.list(chatId);
    const byId = sessions.find((s) => s.id === r || s.id === `s${r}`);
    if (byId) return byId;
    const byName = sessions.filter((s) => s.name.toLowerCase() === r);
    if (byName.length === 1) return byName[0];
    if (!prefix) return undefined;
    const byPrefix = sessions.filter((s) => s.name.toLowerCase().startsWith(r));
    return byPrefix.length === 1 ? byPrefix[0] : undefined;
  }

  list(chatId: number, includeClosed = false): SessionRecord[] {
    return this.d.store.listSessions({ chatId, includeClosed });
  }

  recentActivity(id: string): string[] {
    return [...(this.runtimes.get(id)?.recentActivity ?? [])];
  }

  queueLength(id: string): number {
    return this.runtimes.get(id)?.queue.length ?? 0;
  }

  /** Queue a message for a session. Returns its position (0 = runs now / next). */
  send(id: string, prompt: string, origin: TurnOrigin): number {
    if (this.closing) throw new SessionError("pocketcrew is shutting down");
    const s = this.d.store.getSession(id);
    if (!s) throw new SessionError(`Unknown session ${id}`);
    if (s.status === "closed") throw new SessionError(`Session ${id} is closed`);
    if (!prompt.trim()) throw new SessionError("Message is empty");
    const r = this.rt(id);
    r.queue.push({ prompt, origin });
    const position = r.queue.length - 1 + (r.processing ? 1 : 0);
    if (!r.processing) void this.process(id);
    return position;
  }

  /** Abort the running turn and drop queued ones. The conversation is kept. */
  stop(id: string): { stopped: boolean; dropped: number } {
    const r = this.runtimes.get(id);
    if (!r) return { stopped: false, dropped: 0 };
    const dropped = r.queue.length;
    r.queue = [];
    let stopped = false;
    if (r.waitAbort) {
      r.waitAbort.abort(new SessionError("stopped"));
      stopped = true;
    }
    if (r.current) {
      r.current.abort("aborted");
      stopped = true;
    }
    return { stopped, dropped };
  }

  close(id: string): SessionRecord {
    const s = this.d.store.getSession(id);
    if (!s) throw new SessionError(`Unknown session ${id}`);
    this.stop(id);
    this.log.info({ session: id }, "session closed");
    return this.d.store.updateSession(id, { status: "closed" });
  }

  /** Let a session run anything without asking until `ms` from now (in memory only). */
  allowAllFor(id: string, ms: number): void {
    this.allowAllUntil.set(id, Date.now() + ms);
  }

  isAllowAll(id: string): boolean {
    const until = this.allowAllUntil.get(id);
    if (until === undefined) return false;
    if (Date.now() < until) return true;
    this.allowAllUntil.delete(id);
    return false;
  }

  /**
   * A worker wants to use a tool that needs permission: allow it if a rule or
   * the session's mode already covers it, otherwise ask the user on Telegram.
   */
  async requestPermission(
    id: string,
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<PermissionDecision> {
    const s = this.d.store.getSession(id);
    if (!s || s.status === "closed") return { allow: false, message: "The session was closed." };
    if (s.permissionMode === "bypassPermissions") return { allow: true };
    if (ruleCovers(s.alwaysAllowedTools, toolName, input)) return { allow: true };
    if (this.isAllowAll(s.id)) return { allow: true };

    const outcome = await this.d.approvals.request({
      chatId: s.chatId,
      sessionId: s.id,
      sessionName: s.name,
      toolName,
      input,
    });
    switch (outcome) {
      case "allow":
        return { allow: true };
      case "always":
        this.allowToolForSession(s.id, alwaysRuleFor(toolName, input));
        return { allow: true };
      case "window":
        this.allowAllFor(s.id, ALLOW_WINDOW_MS);
        // Parallel requests from the same session are covered too.
        this.d.approvals.settleSession(s.id, "window");
        return { allow: true };
      case "deny":
        return {
          allow: false,
          message: "The user denied this action. Do not retry it; adapt or ask the user.",
        };
      case "timeout":
        return {
          allow: false,
          message: "The user did not answer the permission request in time; treat it as denied.",
        };
      default:
        return { allow: false, message: "The permission request was cancelled." };
    }
  }

  allowToolForSession(id: string, tool: string): void {
    const s = this.d.store.getSession(id);
    if (!s || s.alwaysAllowedTools.includes(tool)) return;
    this.d.store.updateSession(id, { alwaysAllowedTools: [...s.alwaysAllowedTools, tool] });
  }

  isBusy(id: string): boolean {
    const r = this.runtimes.get(id);
    return Boolean(r && (r.processing || r.queue.length));
  }

  /** Abort everything (shutdown). Resolves once all running turns have exited. */
  async shutdown(): Promise<void> {
    this.closing = true;
    const running: Promise<unknown>[] = [];
    for (const [id, r] of this.runtimes) {
      if (r.current) running.push(r.current.done);
      this.stop(id);
    }
    await Promise.allSettled(running);
  }

  private async process(id: string): Promise<void> {
    const r = this.rt(id);
    if (r.processing) return;
    r.processing = true;
    try {
      while (r.queue.length) {
        const item = r.queue.shift()!;
        await this.runOne(id, r, item);
      }
    } finally {
      r.processing = false;
    }
  }

  private async runOne(id: string, r: Runtime, item: QueuedTurn): Promise<void> {
    let session = this.d.store.getSession(id);
    if (!session || session.status === "closed") return;

    // Wait for a global slot so we never run more than N agent processes at once.
    let release: (() => void) | undefined;
    if (this.slots.inUse >= this.d.config.maxConcurrentTurns) {
      session = this.d.store.updateSession(id, { status: "queued" });
      this.emit("queued", session, item.prompt, item.origin);
    }
    r.waitAbort = new AbortController();
    try {
      release = await this.slots.acquire(r.waitAbort.signal);
    } catch {
      // Stopped (or closed) while waiting for a slot: report it like any stopped turn.
      const closed = this.d.store.getSession(id)?.status === "closed";
      session = this.d.store.updateSession(id, { status: closed ? "closed" : "idle" });
      this.emit(
        "turnEnd",
        session,
        failedTurn("aborted", "Stopped before it started"),
        item.prompt,
        item.origin,
      );
      return;
    } finally {
      r.waitAbort = undefined;
    }

    try {
      await this.runInSlot(id, r, item);
    } catch (err) {
      // Never leave a session stuck in "running" because of an unexpected error.
      this.log.error({ err, session: id }, "turn failed unexpectedly");
      const closed = this.d.store.getSession(id)?.status === "closed";
      try {
        session = this.d.store.updateSession(id, {
          status: closed ? "closed" : "idle",
          lastError: `Internal error: ${String(err)}`,
        });
      } catch {
        session = { ...session, status: closed ? "closed" : "idle" };
      }
      this.emit(
        "turnEnd",
        session,
        failedTurn("crashed", `Internal error: ${String(err)}`),
        item.prompt,
        item.origin,
      );
    } finally {
      release();
    }
  }

  private async runInSlot(id: string, r: Runtime, item: QueuedTurn): Promise<void> {
    let session: SessionRecord;
    {
      session = this.d.store.updateSession(id, {
        status: "running",
        lastPrompt: item.prompt,
      });
      r.recentActivity = [];
      this.emit("turnStart", session, item.prompt, item.origin);

      let result = await this.execTurn(session, r, item.prompt);
      if (isMissingConversation(result)) {
        // The transcript is gone (e.g. ~/.claude cleaned up): start a fresh conversation.
        this.log.warn({ session: id }, "conversation missing, starting a fresh one");
        session = this.d.store.updateSession(id, {
          claudeSessionId: randomUUID(),
          codexThreadId: undefined,
          started: false,
        });
        result = await this.execTurn(
          session,
          r,
          `(Note: the earlier conversation history of this session was lost.)\n\n${item.prompt}`,
        );
      }

      const latest = this.d.store.getSession(id)!;
      // A first turn that never initialized may have left a half-created transcript
      // under this id; use a fresh id next time so --session-id can't collide.
      const freshId =
        !latest.started && !result.initialized ? { claudeSessionId: randomUUID() } : {};
      session = this.d.store.updateSession(id, {
        ...freshId,
        status: latest.status === "closed" ? "closed" : "idle",
        turns: latest.turns + 1,
        totalCostUsd: latest.totalCostUsd + result.costUsd,
        ...(result.ok
          ? { lastResult: result.text, lastError: undefined }
          : { lastError: result.text }),
      });
      this.log.info(
        { session: id, ok: result.ok, subtype: result.subtype, ms: result.durationMs },
        "turn finished",
      );
      this.emit("turnEnd", session, result, item.prompt, item.origin);
    }
  }

  private async execTurn(session: SessionRecord, r: Runtime, prompt: string): Promise<TurnResult> {
    let started = session.started;
    const onActivity = (a: Activity) => {
      if (a.kind === "init" && !started) {
        started = true;
        this.d.store.updateSession(session.id, {
          started: true,
          ...(engineOf(session) === "codex" ? { codexThreadId: a.sessionId } : {}),
        });
      }
      if (a.kind === "tool") {
        r.recentActivity.push(a.isSubagent ? `  ↳ ${a.summary}` : a.summary);
        if (r.recentActivity.length > MAX_RECENT_ACTIVITY) r.recentActivity.shift();
      }
      const fresh = this.d.store.getSession(session.id);
      if (fresh) this.emit("activity", fresh, a);
    };
    const turn =
      engineOf(session) === "codex"
        ? this.codexTurn(session, prompt, onActivity)
        : this.claudeTurn(session, prompt, onActivity);
    r.current = turn;
    try {
      return await turn.done;
    } finally {
      r.current = undefined;
    }
  }

  private claudeTurn(
    session: SessionRecord,
    prompt: string,
    onActivity: (a: Activity) => void,
  ): AgentTurn {
    const { config } = this.d;
    return new ClaudeTurn({
      bin: config.claudeBin,
      cwd: session.cwd,
      prompt,
      sessionId: session.claudeSessionId,
      resume: session.started,
      model: session.model,
      permissionMode: session.permissionMode,
      permissionPromptTool: "mcp__pocketcrew__approve",
      mcpConfig: this.d.workerMcp(session.id),
      addDirs: this.d.sharedDirs(session),
      allowedTools: ["mcp__pocketcrew__send_file", ...session.alwaysAllowedTools],
      appendSystemPrompt: WORKER_SYSTEM_PROMPT,
      maxBudgetUsd: config.maxBudgetUsdPerTurn,
      timeoutMs: config.turnTimeoutMs,
      env: this.d.childEnv,
      logger: this.log.child({ session: session.id }),
      onActivity,
    });
  }

  private codexTurn(
    session: SessionRecord,
    prompt: string,
    onActivity: (a: Activity) => void,
  ): AgentTurn {
    const { config } = this.d;
    const ep = this.d.workerMcpEndpoint(session.id);
    return new CodexTurn({
      bin: config.codexBin,
      cwd: session.cwd,
      prompt,
      threadId: session.started ? session.codexThreadId : undefined,
      model: session.model,
      ...codexPolicy(session.permissionMode),
      developerInstructions: `${WORKER_SYSTEM_PROMPT}\n${CODEX_WORKER_ADDENDUM}`,
      mcp: { url: ep.url, token: ep.token },
      timeoutMs: config.turnTimeoutMs,
      env: this.d.childEnv,
      logger: this.log.child({ session: session.id }),
      onActivity,
      onApproval: async ({ toolName, input }) =>
        (await this.requestPermission(session.id, toolName, input)).allow,
    });
  }
}

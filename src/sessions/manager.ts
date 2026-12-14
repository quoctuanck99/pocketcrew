import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Activity } from "../claude/events.js";
import { ClaudeTurn, isMissingConversation, type TurnResult } from "../claude/runner.js";
import type { Config, PermissionMode } from "../config.js";
import type { Logger } from "../logger.js";
import type { SessionRecord, Store } from "../store.js";
import type { Workspace } from "../workspace.js";
import { Semaphore } from "./semaphore.js";

/** Who asked for a turn: the orchestrator agent, or the user directly (attach mode). */
export type TurnOrigin = "orchestrator" | "user";

export interface McpEndpoint {
  url: string;
  headers: Record<string, string>;
}

function turnFailure(subtype: "aborted" | "crashed", text: string): TurnResult {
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

export interface SessionManagerDeps {
  config: Config;
  store: Store;
  workspace: Workspace;
  logger: Logger;
  /** Environment for spawned Claude Code processes (secrets already stripped). */
  childEnv: NodeJS.ProcessEnv;
  /** --mcp-config (file path or JSON) a worker uses to reach pocketcrew (approvals, send_file). */
  workerMcp: (sessionId: string) => string;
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
  current?: ClaudeTurn;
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
- To hand the user a file (screenshot, report, build artifact), call the mcp__pocketcrew__send_file tool.
`.trim();

/**
 * Owns the worker Claude Code sessions: creation, a per-session FIFO of turns,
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
    model?: string;
    permissionMode?: PermissionMode;
  }): SessionRecord {
    const cwd = this.d.workspace.ensureDir(input.cwd, input.createDir ?? false);
    const now = Date.now();
    const rec: SessionRecord = {
      id: this.d.store.allocateSessionId(),
      name: input.name.trim().slice(0, 60) || "session",
      chatId: input.chatId,
      cwd,
      claudeSessionId: randomUUID(),
      started: false,
      status: "idle",
      model: input.model || this.d.config.workerModel,
      permissionMode: input.permissionMode ?? this.d.config.workerPermissionMode,
      alwaysAllowedTools: [],
      createdAt: now,
      updatedAt: now,
      turns: 0,
      totalCostUsd: 0,
    };
    this.d.store.putSession(rec);
    this.log.info({ session: rec.id, cwd, name: rec.name }, "session created");
    return rec;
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

    // Wait for a global slot so we never run more than N Claude processes at once.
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
        turnFailure("aborted", "Stopped before it started"),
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
        turnFailure("crashed", `Internal error: ${String(err)}`),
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
        session = this.d.store.updateSession(id, { claudeSessionId: randomUUID(), started: false });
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
    const { config } = this.d;
    let started = session.started;
    const turn = new ClaudeTurn({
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
      onActivity: (a) => {
        if (a.kind === "init" && !started) {
          started = true;
          this.d.store.updateSession(session.id, { started: true });
        }
        if (a.kind === "tool") {
          r.recentActivity.push(a.isSubagent ? `  ↳ ${a.summary}` : a.summary);
          if (r.recentActivity.length > MAX_RECENT_ACTIVITY) r.recentActivity.shift();
        }
        const fresh = this.d.store.getSession(session.id);
        if (fresh) this.emit("activity", fresh, a);
      },
    });
    r.current = turn;
    try {
      return await turn.done;
    } finally {
      r.current = undefined;
    }
  }
}

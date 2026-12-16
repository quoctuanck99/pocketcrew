import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { lastLines, signalGroup, trackGroup, untrackGroup } from "../agents/process.js";
import type { Activity, AgentTurn, TurnResult, TurnSubtype } from "../agents/types.js";
import type { PermissionMode } from "../config.js";
import type { Logger } from "../logger.js";
import { parseLine, type ResultMessage, toActivities } from "./events.js";

export interface ClaudeTurnOptions {
  bin: string;
  cwd: string;
  prompt: string;
  /** Claude Code conversation id. */
  sessionId: string;
  /** false → start the conversation with --session-id, true → --resume it. */
  resume: boolean;
  model?: string;
  permissionMode?: PermissionMode;
  /** MCP tool that answers permission prompts (e.g. mcp__pocketcrew__approve). */
  permissionPromptTool?: string;
  /** --mcp-config value: path to a JSON file (preferred: keeps tokens out of `ps`) or JSON. */
  mcpConfig?: string;
  strictMcpConfig?: boolean;
  /** Extra directories the session may access besides cwd. */
  addDirs?: string[];
  /** Built-in tools to expose; "" disables all of them. Omit for Claude Code's default set. */
  tools?: string;
  allowedTools?: string[];
  systemPrompt?: string;
  appendSystemPrompt?: string;
  maxBudgetUsd?: number;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
  logger: Logger;
  onActivity?: (a: Activity) => void;
}

const STDERR_TAIL_BYTES = 4000;
const KILL_GRACE_MS = 5000;
/** After the process exits, how long to wait for its stdio to drain before giving up. */
const DRAIN_GRACE_MS = 2000;

export function buildArgs(o: ClaudeTurnOptions): string[] {
  const args = ["-p", "--output-format", "stream-json", "--verbose"];
  args.push(o.resume ? "--resume" : "--session-id", o.sessionId);
  if (o.model) args.push("--model", o.model);
  if (o.permissionMode) args.push("--permission-mode", o.permissionMode);
  if (o.permissionPromptTool) args.push("--permission-prompt-tool", o.permissionPromptTool);
  if (o.mcpConfig) args.push("--mcp-config", o.mcpConfig);
  for (const dir of o.addDirs ?? []) args.push("--add-dir", dir);
  if (o.strictMcpConfig) args.push("--strict-mcp-config");
  if (o.tools !== undefined) args.push("--tools", o.tools);
  if (o.allowedTools?.length) args.push("--allowedTools", o.allowedTools.join(","));
  if (o.systemPrompt) args.push("--system-prompt", o.systemPrompt);
  if (o.appendSystemPrompt) args.push("--append-system-prompt", o.appendSystemPrompt);
  if (o.maxBudgetUsd !== undefined) args.push("--max-budget-usd", String(o.maxBudgetUsd));
  return args;
}

/**
 * One headless Claude Code turn: `claude -p` reading the prompt from stdin and
 * streaming JSON events on stdout. Each turn is its own process, so a crash or
 * hang is isolated and conversation state lives in Claude Code's own transcripts.
 */
export class ClaudeTurn implements AgentTurn {
  readonly done: Promise<TurnResult>;
  private child: ChildProcess | undefined;
  private abortReason: "aborted" | "timeout" | undefined;
  private killTimer: NodeJS.Timeout | undefined;
  private settled = false;

  constructor(private readonly o: ClaudeTurnOptions) {
    this.done = this.run();
  }

  /** Stop the turn. The conversation itself is kept and can be resumed later. */
  abort(reason: "aborted" | "timeout" = "aborted"): void {
    if (!this.child || this.settled || this.abortReason) return;
    this.abortReason = reason;
    this.signal("SIGTERM");
    this.killTimer = setTimeout(() => this.signal("SIGKILL"), KILL_GRACE_MS);
    this.killTimer.unref();
  }

  private signal(sig: NodeJS.Signals): void {
    signalGroup(this.child, sig);
  }

  private run(): Promise<TurnResult> {
    const o = this.o;
    const log = o.logger.child({ claudeSession: o.sessionId });
    const started = Date.now();
    let result: ResultMessage | undefined;
    let stderrTail = "";
    let initialized = false;

    return new Promise<TurnResult>((resolve) => {
      let child: ChildProcess;
      try {
        child = spawn(o.bin, buildArgs(o), {
          cwd: o.cwd,
          env: o.env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: true, // own process group, so abort() can kill the whole tree
        });
      } catch (err) {
        resolve(
          this.failure("crashed", `Failed to start ${o.bin}: ${String(err)}`, started, "", false),
        );
        return;
      }
      this.child = child;
      trackGroup(child);
      log.debug({ pid: child.pid, cwd: o.cwd, resume: o.resume }, "claude turn started");

      const timeout = setTimeout(() => this.abort("timeout"), o.timeoutMs);
      timeout.unref();

      child.stdin?.on("error", (err) => log.debug({ err }, "claude stdin error"));
      child.stdin?.end(o.prompt);

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
      });

      const rl = createInterface({ input: child.stdout!, crlfDelay: Number.POSITIVE_INFINITY });
      rl.on("line", (line) => {
        const msg = parseLine(line);
        if (!msg) return;
        if (msg.type === "system" && (msg as { subtype?: string }).subtype === "init") {
          initialized = true;
        }
        if (msg.type === "result") {
          result = msg as ResultMessage;
          return;
        }
        if (!o.onActivity) return;
        for (const a of toActivities(msg, o.cwd)) {
          try {
            o.onActivity(a);
          } catch (err) {
            log.warn({ err }, "activity handler threw");
          }
        }
      });

      let drainTimer: NodeJS.Timeout | undefined;
      const finish = (code: number | null, signal: NodeJS.Signals | null, spawnErr?: Error) => {
        if (this.settled) return;
        this.settled = true;
        clearTimeout(timeout);
        if (drainTimer) clearTimeout(drainTimer);
        if (this.killTimer) clearTimeout(this.killTimer);
        untrackGroup(child);
        rl.close();
        log.debug({ code, signal, hasResult: Boolean(result) }, "claude turn exited");

        if (spawnErr) {
          const hint =
            (spawnErr as NodeJS.ErrnoException).code === "ENOENT"
              ? ` — is Claude Code installed? Set CLAUDE_BIN to its path.`
              : "";
          resolve(
            this.failure(
              "crashed",
              `Failed to run ${o.bin}: ${spawnErr.message}${hint}`,
              started,
              stderrTail,
              initialized,
            ),
          );
          return;
        }
        if (this.abortReason) {
          const what =
            this.abortReason === "timeout"
              ? `Timed out after ${Math.round(o.timeoutMs / 60_000)} min`
              : "Stopped";
          resolve(this.failure(this.abortReason, what, started, stderrTail, initialized, result));
          return;
        }
        if (result) {
          const ok = !result.is_error && (result.subtype ?? "success") === "success";
          resolve({
            ok,
            subtype: result.subtype ?? (ok ? "success" : "error_during_execution"),
            text:
              result.result?.trim() || (ok ? "(no output)" : describeFailure(result, stderrTail)),
            sessionId: result.session_id ?? o.sessionId,
            costUsd: result.total_cost_usd ?? 0,
            durationMs: result.duration_ms ?? Date.now() - started,
            numTurns: result.num_turns ?? 0,
            stderrTail,
            initialized,
          });
          return;
        }
        const reason = signal ? `killed by ${signal}` : `exit code ${code}`;
        const detail = lastLines(stderrTail, 8) || "no output";
        const crash = this.failure(
          "crashed",
          `Claude Code exited without a result (${reason}):\n${detail}`,
          started,
          stderrTail,
          initialized,
        );
        resolve({ ...crash, missingConversation: isMissingClaudeConversation(crash) });
      };

      child.on("error", (err) => finish(null, null, err));
      // 'close' fires once stdio is drained, so the result line has been read. If a
      // leftover descendant keeps the pipes open, 'close' may never come: fall back
      // to 'exit' plus a grace period.
      child.on("close", (code, signal) => finish(code, signal));
      child.on("exit", (code, signal) => {
        drainTimer = setTimeout(() => finish(code, signal), DRAIN_GRACE_MS);
        drainTimer.unref();
      });
    });
  }

  private failure(
    subtype: TurnSubtype,
    text: string,
    started: number,
    stderrTail: string,
    initialized: boolean,
    result?: ResultMessage,
  ): TurnResult {
    return {
      ok: false,
      subtype,
      text,
      sessionId: result?.session_id ?? this.o.sessionId,
      costUsd: result?.total_cost_usd ?? 0,
      durationMs: Date.now() - started,
      numTurns: result?.num_turns ?? 0,
      stderrTail,
      initialized,
    };
  }
}

function describeFailure(r: ResultMessage, stderrTail: string): string {
  const parts = [`Claude Code reported ${r.subtype ?? "an error"}`];
  if (r.api_error_status) parts.push(`(API status ${r.api_error_status})`);
  const tail = lastLines(stderrTail, 5);
  return tail ? `${parts.join(" ")}:\n${tail}` : parts.join(" ");
}

/**
 * True when `--resume` failed because the transcript is gone (Claude Code exits
 * before initializing with "No conversation found with session ID: …").
 */
function isMissingClaudeConversation(r: TurnResult): boolean {
  return (
    r.subtype === "crashed" &&
    !r.initialized &&
    /No conversation found with session ID/i.test(`${r.text}\n${r.stderrTail}`)
  );
}

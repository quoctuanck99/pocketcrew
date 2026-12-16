import { type ChildProcess, spawn } from "node:child_process";
import { lastLines, signalGroup, trackGroup, untrackGroup } from "../agents/process.js";
import type { Activity, AgentTurn, TurnResult, TurnSubtype } from "../agents/types.js";
import type { Logger } from "../logger.js";
import { VERSION } from "../version.js";
import {
  type CodexItem,
  type CodexTurnInfo,
  commandApprovalAsk,
  fileChangeAsk,
  finalAnswer,
  grantedPermissions,
  itemActivity,
  legacyExecAsk,
  type PermissionAsk,
  permissionsAsk,
} from "./items.js";
import { RpcConnection, RpcError } from "./rpc.js";

export type CodexSandbox = "read-only" | "workspace-write" | "danger-full-access";
export type CodexApprovalPolicy = "untrusted" | "on-request" | "never";

/** Env var through which the "pocketcrew" MCP server's bearer token reaches Codex. */
export const MCP_TOKEN_ENV = "POCKETCREW_MCP_TOKEN";

export interface CodexTurnOptions {
  bin: string;
  cwd: string;
  prompt: string;
  /** Codex thread to resume; omit to start a new thread. */
  threadId?: string;
  model?: string;
  sandbox: CodexSandbox;
  approvalPolicy: CodexApprovalPolicy;
  /** Let Codex's automatic reviewer settle approval requests instead of the user. */
  autoReview?: boolean;
  /** Instructions added to Codex's own (pocketcrew's role, how to report). */
  developerInstructions?: string;
  /** pocketcrew's MCP endpoint, added as the "pocketcrew" MCP server. */
  mcp?: { url: string; token: string };
  /**
   * For the lead agent: no shell, no file edits, no web search, and none of the
   * user's own MCP servers, apps or plugins, only pocketcrew's tools.
   */
  lockdown?: boolean;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
  logger: Logger;
  onActivity?: (a: Activity) => void;
  /** Ask the user about a tool call outside the sandbox. Resolves true to allow. */
  onApproval?: (ask: PermissionAsk) => Promise<boolean>;
}

const STDERR_TAIL_BYTES = 4000;
/** After asking Codex to interrupt, how long before the process is killed. */
const INTERRUPT_GRACE_MS = 5000;
/** After the turn ends, how long Codex gets to exit on its own (flushing its rollout). */
const EXIT_GRACE_MS = 3000;

/** Features that give an agent ways to act; all off for the lead agent. */
const LOCKDOWN_FEATURES = [
  "shell_tool",
  "unified_exec",
  "apps",
  "plugins",
  "browser_use",
  "computer_use",
  "in_app_browser",
  "image_generation",
  "multi_agent",
  "goals",
  "tool_suggest",
  "skill_mcp_dependency_install",
];

/** `-c key=value` overrides for `codex app-server`. Values are TOML. */
export function buildArgs(o: Pick<CodexTurnOptions, "mcp" | "lockdown">): string[] {
  const args = ["app-server"];
  const set = (key: string, value: unknown) => args.push("-c", `${key}=${toml(value)}`);
  if (o.mcp) {
    set("mcp_servers.pocketcrew.url", o.mcp.url);
    set("mcp_servers.pocketcrew.bearer_token_env_var", MCP_TOKEN_ENV);
    set("mcp_servers.pocketcrew.enabled", true);
    set("mcp_servers.pocketcrew.default_tools_approval_mode", "approve");
  }
  if (o.lockdown) {
    for (const f of LOCKDOWN_FEATURES) set(`features.${f}`, false);
    set("web_search", "disabled");
  }
  return args;
}

function toml(v: unknown): string {
  // JSON strings, numbers and booleans are valid TOML values.
  return JSON.stringify(v);
}

/** Codex wraps API errors as a JSON string; pull out the readable message. */
export function readableError(message: string | undefined): string {
  if (!message) return "unknown error";
  try {
    const o = JSON.parse(message) as { error?: { message?: string }; message?: string };
    return o.error?.message ?? o.message ?? message;
  } catch {
    return message;
  }
}

// Strip terminal colour codes from Codex's log lines.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching ANSI escapes
const ANSI = /\u001b\[[0-9;]*m/g;

// Only Codex's own "this thread doesn't exist" errors: anything else (a bad model,
// a missing cwd) must not make pocketcrew drop the thread and its history.
const MISSING_THREAD = /no rollout found for thread id|invalid session id/i;

/**
 * One Codex turn: `codex app-server` over stdio, started for this turn and shut
 * down after it, like a Claude Code turn. The conversation lives in Codex's own
 * thread store and is resumed by thread id. Approval requests (commands and
 * edits outside the sandbox) go to `onApproval`.
 */
export class CodexTurn implements AgentTurn {
  readonly done: Promise<TurnResult>;
  private child: ChildProcess | undefined;
  private rpc: RpcConnection | undefined;
  private threadId: string | undefined;
  private turnId: string | undefined;
  private abortReason: "aborted" | "timeout" | undefined;
  private settled = false;
  private readonly timers: NodeJS.Timeout[] = [];

  constructor(private readonly o: CodexTurnOptions) {
    this.threadId = o.threadId;
    this.done = this.run();
  }

  abort(reason: "aborted" | "timeout" = "aborted"): void {
    if (!this.child || this.settled || this.abortReason) return;
    this.abortReason = reason;
    if (this.rpc && this.threadId && this.turnId) {
      this.rpc
        .request("turn/interrupt", { threadId: this.threadId, turnId: this.turnId })
        .catch(() => signalGroup(this.child, "SIGTERM"));
      this.later(INTERRUPT_GRACE_MS, () => signalGroup(this.child, "SIGTERM"));
    } else {
      signalGroup(this.child, "SIGTERM");
    }
    this.later(INTERRUPT_GRACE_MS * 2, () => signalGroup(this.child, "SIGKILL"));
  }

  private later(ms: number, fn: () => void): void {
    const t = setTimeout(fn, ms);
    t.unref();
    this.timers.push(t);
  }

  private run(): Promise<TurnResult> {
    const o = this.o;
    const log = o.logger.child({ codexThread: o.threadId ?? "(new)" });
    const started = Date.now();
    let stderrTail = "";
    let initialized = false;
    const messages: CodexItem[] = [];
    const fileChanges = new Map<string, CodexItem>();
    let lastError: string | undefined;

    return new Promise<TurnResult>((resolve) => {
      let child: ChildProcess;
      try {
        child = spawn(o.bin, buildArgs(o), {
          cwd: o.cwd,
          env: o.mcp ? { ...o.env, [MCP_TOKEN_ENV]: o.mcp.token } : o.env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: true, // own process group, so abort() can kill the whole tree
        });
      } catch (err) {
        resolve(
          this.result("crashed", `Failed to start ${o.bin}: ${String(err)}`, started, "", false),
        );
        return;
      }
      this.child = child;
      trackGroup(child);
      log.debug({ pid: child.pid, cwd: o.cwd, resume: Boolean(o.threadId) }, "codex turn started");

      const timeout = setTimeout(() => this.abort("timeout"), o.timeoutMs);
      timeout.unref();

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderrTail = (stderrTail + chunk.replace(ANSI, "")).slice(-STDERR_TAIL_BYTES);
      });
      child.stdin?.on("error", (err) => log.debug({ err }, "codex stdin error"));

      let outcome: TurnResult | undefined;
      let exited = false;
      const settle = (r: TurnResult) => {
        if (this.settled) return;
        this.settled = true;
        clearTimeout(timeout);
        for (const t of this.timers) clearTimeout(t);
        // A stopped turn takes whatever it started with it, even if Codex exited cleanly.
        if (this.abortReason) signalGroup(child, "SIGTERM");
        untrackGroup(child);
        this.rpc?.close();
        resolve(r);
      };
      /** The turn is over: let Codex exit on its own, then make sure it's gone. */
      const conclude = (r: TurnResult) => {
        if (outcome) return;
        outcome = r;
        if (exited) {
          settle(r);
          return;
        }
        child.stdin?.end();
        const term = setTimeout(() => signalGroup(child, "SIGTERM"), EXIT_GRACE_MS);
        const kill = setTimeout(() => {
          signalGroup(child, "SIGKILL");
          settle(r);
        }, EXIT_GRACE_MS * 2);
        term.unref();
        kill.unref();
        this.timers.push(term, kill);
      };

      const ask = async (a: PermissionAsk): Promise<boolean> => {
        if (!o.onApproval || this.abortReason) return false;
        try {
          return await o.onApproval(a);
        } catch (err) {
          log.warn({ err }, "approval handler threw");
          return false;
        }
      };

      const rpc = new RpcConnection(child.stdout!, child.stdin!, {
        onNoise: (line) => log.debug({ line: line.slice(0, 200) }, "codex: non-JSON output"),
        onNotification: (method, params) => {
          const p = (params ?? {}) as Record<string, unknown>;
          const ownThread = !p.threadId || p.threadId === this.threadId;
          switch (method) {
            case "item/started":
            case "item/completed": {
              const item = p.item as CodexItem | undefined;
              if (!item || typeof item.type !== "string") return;
              const phase = method === "item/started" ? "started" : "completed";
              if (item.type === "fileChange" && item.id) fileChanges.set(item.id, item);
              if (phase === "completed" && item.type === "agentMessage" && ownThread) {
                messages.push(item);
              }
              const a = itemActivity(item, phase, o.cwd);
              if (!a) return;
              if (a.kind === "text" && !ownThread) return;
              this.emit(a.kind === "tool" ? { ...a, isSubagent: !ownThread } : a, log);
              return;
            }
            case "configWarning":
              log.warn({ warning: p.summary ?? p }, "codex config warning");
              return;
            case "error": {
              const e = p.error as { message?: string } | undefined;
              if (ownThread && !p.willRetry) lastError = readableError(e?.message);
              return;
            }
            case "turn/completed": {
              const turn = p.turn as CodexTurnInfo | undefined;
              if (!turn || !ownThread) return;
              if (this.turnId && turn.id !== this.turnId) return;
              conclude(this.fromTurn(turn, messages, lastError, started, stderrTail, initialized));
              return;
            }
            default:
              return;
          }
        },
        onRequest: async (method, params) => {
          const p = (params ?? {}) as Record<string, unknown>;
          switch (method) {
            case "item/commandExecution/requestApproval":
              return { decision: (await ask(commandApprovalAsk(p))) ? "accept" : "decline" };
            case "item/fileChange/requestApproval": {
              const item = fileChanges.get(String(p.itemId));
              return { decision: (await ask(fileChangeAsk(p, item))) ? "accept" : "decline" };
            }
            case "item/permissions/requestApproval": {
              const allowed = await ask(permissionsAsk(p));
              return {
                permissions: allowed ? grantedPermissions(p.permissions) : {},
                scope: "turn",
              };
            }
            case "execCommandApproval":
              return {
                decision: (await ask(legacyExecAsk(p)))
                  ? "approved"
                  : { denied: { rejection: "The user denied this action." } },
              };
            case "applyPatchApproval":
              return {
                decision: (await ask(fileChangeAsk(p, undefined)))
                  ? "approved"
                  : { denied: { rejection: "The user denied this action." } },
              };
            case "item/tool/requestUserInput":
              // Nobody can answer interactively mid-turn; the agent should ask in its report.
              return { answers: {} };
            case "mcpServer/elicitation/request":
              return { action: "decline", content: null, _meta: null };
            default:
              throw new Error(`pocketcrew does not handle ${method}`);
          }
        },
      });
      this.rpc = rpc;

      const fail = (subtype: TurnSubtype, text: string, extra: Partial<TurnResult> = {}) =>
        conclude({ ...this.result(subtype, text, started, stderrTail, initialized), ...extra });

      void (async () => {
        try {
          await rpc.request("initialize", {
            clientInfo: { name: "pocketcrew", title: "pocketcrew", version: VERSION },
            capabilities: null,
          });
          rpc.notify("initialized");

          const config: Record<string, unknown> = {};
          if (o.lockdown) {
            // Turn off the MCP servers from the user's own Codex config.
            const read = await rpc.request<{ config?: { mcp_servers?: Record<string, unknown> } }>(
              "config/read",
              {},
            );
            const names = Object.keys(read?.config?.mcp_servers ?? {}).filter(
              (n) => n !== "pocketcrew",
            );
            // Overrides are dotted paths, so a name with other characters can't be
            // turned off: refuse rather than leave the lead agent with that server.
            const unsafe = names.filter((n) => !/^[\w-]+$/.test(n));
            if (unsafe.length) {
              fail(
                "crashed",
                `Can't run the lead agent on Codex: pocketcrew can't turn off the MCP server(s) ${unsafe.map((n) => `"${n}"`).join(", ")} from your Codex config, because of the characters in their names. Rename them (letters, digits, - and _ only) or remove them from ~/.codex/config.toml.`,
              );
              return;
            }
            for (const name of names) config[`mcp_servers.${name}.enabled`] = false;
          }
          const settings = {
            cwd: o.cwd,
            model: o.model ?? null,
            sandbox: o.sandbox,
            approvalPolicy: o.approvalPolicy,
            ...(o.autoReview ? { approvalsReviewer: "auto_review" } : {}),
            ...(Object.keys(config).length ? { config } : {}),
            ...(o.developerInstructions ? { developerInstructions: o.developerInstructions } : {}),
          };

          let model: string | undefined;
          if (this.threadId) {
            try {
              const r = await rpc.request<{ model?: string }>("thread/resume", {
                threadId: this.threadId,
                excludeTurns: true,
                ...settings,
              });
              model = r?.model;
            } catch (err) {
              if (err instanceof RpcError && MISSING_THREAD.test(err.message)) {
                fail("crashed", `Codex has no thread ${this.threadId}: ${err.message}`, {
                  missingConversation: true,
                });
                return;
              }
              throw err;
            }
          } else {
            const r = await rpc.request<{ thread?: { id?: string }; model?: string }>(
              "thread/start",
              settings,
            );
            if (!r?.thread?.id) throw new Error("Codex did not return a thread id");
            this.threadId = r.thread.id;
            model = r.model;
          }
          initialized = true;
          this.emit({ kind: "init", sessionId: this.threadId, model }, log);
          if (this.abortReason) {
            fail(this.abortReason, this.abortText());
            return;
          }

          const t = await rpc.request<{ turn?: { id?: string } }>("turn/start", {
            threadId: this.threadId,
            input: [{ type: "text", text: o.prompt, text_elements: [] }],
          });
          this.turnId = t?.turn?.id;
          if (this.abortReason && this.turnId) {
            // Stopped while the turn was being started: interrupt it now.
            rpc
              .request("turn/interrupt", { threadId: this.threadId, turnId: this.turnId })
              .catch(() => signalGroup(child, "SIGTERM"));
          }
        } catch (err) {
          if (outcome || this.settled) return;
          if (this.abortReason) {
            fail(this.abortReason, this.abortText());
            return;
          }
          const msg = err instanceof Error ? err.message : String(err);
          fail("crashed", `Codex failed: ${msg}${tailHint(stderrTail)}`);
        }
      })();

      const onExit = (code: number | null, signal: NodeJS.Signals | null, spawnErr?: Error) => {
        exited = true;
        rpc.close(new Error("Codex exited"));
        log.debug({ code, signal, done: Boolean(outcome) }, "codex turn exited");
        if (outcome) {
          settle(outcome);
          return;
        }
        if (spawnErr) {
          const hint =
            (spawnErr as NodeJS.ErrnoException).code === "ENOENT"
              ? " — is Codex installed? Set CODEX_BIN to its path."
              : "";
          settle(
            this.result(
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
          settle(this.result(this.abortReason, this.abortText(), started, stderrTail, initialized));
          return;
        }
        const reason = signal ? `killed by ${signal}` : `exit code ${code}`;
        settle(
          this.result(
            "crashed",
            `Codex exited before the turn finished (${reason}):\n${lastLines(stderrTail, 8) || "no output"}`,
            started,
            stderrTail,
            initialized,
          ),
        );
      };
      child.on("error", (err) => onExit(null, null, err));
      child.on("exit", (code, signal) => onExit(code, signal));
    });
  }

  private emit(a: Activity, log: Logger): void {
    if (!this.o.onActivity) return;
    try {
      this.o.onActivity(a);
    } catch (err) {
      log.warn({ err }, "activity handler threw");
    }
  }

  private abortText(): string {
    return this.abortReason === "timeout"
      ? `Timed out after ${Math.round(this.o.timeoutMs / 60_000)} min`
      : "Stopped";
  }

  private fromTurn(
    turn: CodexTurnInfo,
    messages: CodexItem[],
    lastError: string | undefined,
    started: number,
    stderrTail: string,
    initialized: boolean,
  ): TurnResult {
    const base = this.result("success", "", started, stderrTail, initialized);
    if (turn.durationMs) base.durationMs = turn.durationMs;
    if (turn.status === "completed") {
      const text = finalAnswer(messages.length ? messages : (turn.items ?? []));
      return { ...base, ok: true, text: text || "(no output)" };
    }
    if (turn.status === "interrupted" || this.abortReason) {
      const subtype = this.abortReason ?? "aborted";
      return { ...base, subtype, text: this.abortReason ? this.abortText() : "Interrupted" };
    }
    const why = turn.error?.message ? readableError(turn.error.message) : lastError;
    return {
      ...base,
      subtype: "error_during_execution",
      text: `Codex reported an error: ${why ?? `turn ${turn.status ?? "failed"}`}`,
    };
  }

  private result(
    subtype: TurnSubtype,
    text: string,
    started: number,
    stderrTail: string,
    initialized: boolean,
  ): TurnResult {
    return {
      ok: false,
      subtype,
      text,
      sessionId: this.threadId ?? "",
      costUsd: 0,
      durationMs: Date.now() - started,
      numTurns: 1,
      stderrTail,
      initialized,
    };
  }
}

function tailHint(stderrTail: string): string {
  const tail = lastLines(stderrTail, 5);
  return tail ? `\n${tail}` : "";
}

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  type Activity,
  type AgentTurn,
  ENGINE_LABEL,
  ENGINES,
  type Engine,
  isMissingConversation,
  type TurnResult,
} from "./agents/types.js";
import { ClaudeTurn } from "./claude/runner.js";
import { CodexTurn } from "./codex/turn.js";
import { type Config, chatEngines, configuredModel } from "./config.js";
import type { Logger } from "./logger.js";
import type { McpEndpoint } from "./sessions/manager.js";
import type { ChatRecord, Store } from "./store.js";

export interface OrchestratorUi {
  /** Deliver the orchestrator's reply (Markdown) to the chat. */
  reply(chatId: number, markdown: string): Promise<void>;
  /** Show/hide a "working" indicator. */
  setBusy(chatId: number, busy: boolean): void;
}

export interface OrchestratorDeps {
  config: Config;
  store: Store;
  logger: Logger;
  childEnv: NodeJS.ProcessEnv;
  /** --mcp-config (file path or JSON) for this chat's orchestrator on Claude Code. */
  mcp: (chatId: number) => string;
  /** pocketcrew's MCP endpoint for this chat's orchestrator on Codex. */
  mcpEndpoint: (chatId: number) => McpEndpoint;
  /** Engines workers can run on (found at startup). */
  engines: ReadonlySet<Engine>;
  ui: OrchestratorUi;
}

type Input = { kind: "user"; text: string } | { kind: "event"; text: string };

interface ChatRuntime {
  queue: Input[];
  /** Context to include with the next turn without triggering one by itself. */
  notes: string[];
  current?: AgentTurn;
  running: boolean;
}

/** Replying with exactly this suppresses the message (used for routine events). */
export const SILENT = "[silent]";

export function orchestratorSystemPrompt(
  workspaceRoots: readonly string[],
  engines: readonly Engine[] = ["claude"],
  defaultEngine: Engine = "claude",
): string {
  const agents = engines.map((e) => ENGINE_LABEL[e]).join(" or ");
  const choice =
    engines.length > 1
      ? `\n- Workers run on ${ENGINE_LABEL[defaultEngine]} unless you pass create_session another engine (${engines.map((e) => `'${e}' = ${ENGINE_LABEL[e]}`).join(", ")}). Pick another only when the user asks for it; when they do, say which agent a session runs on.`
      : "";
  return `You are pocketcrew, a personal assistant the user talks to over Telegram. You run on the user's own computer and get real work done by creating and managing ${agents} sessions ("workers") through your pocketcrew tools.

# How you work
- You do not touch files or run commands yourself. Every real task (coding, research in a repo, running scripts, writing files, investigating the machine) goes to a worker session.
- Workers run in the background. create_session and send_to_session return immediately; when a worker finishes a turn you receive a "Session event" message with its result.
- Workers cannot see this chat. Give them complete, self-contained instructions: goal, relevant context from the conversation, constraints, and what to report back.
- Workers may only use directories inside these workspace roots:
${workspaceRoots.map((r) => `  - ${r}`).join("\n")}
  Use list_workspace to find the right project directory before creating a session. If it's ambiguous which project the user means, ask.

# Managing sessions
- Reuse an existing session for follow-ups in the same project or on the same topic: it keeps its full history. Check list_sessions first.
- Create separate sessions for independent tasks so they run in parallel; give them short descriptive names.
- Use get_session to check on progress, stop_session to interrupt, close_session when a session's work is done for good.
- Answer simple questions yourself (general knowledge, planning, conversation); don't spin up a worker for those.${choice}

# Talking to the user
- Reply in the language of the user's most recent chat message, even when worker reports, events or other instructions use another language. Be brief. This is a chat on a phone: short paragraphs, plain Markdown (bold, inline code, code blocks, lists). No tables, no headings beyond bold text.
- After starting work, say in one line what you started and in which session (e.g. "Started s3 (api-fix) in ~/code/api"). Don't promise times.
- When a session event arrives, relay the outcome concisely: what was done, results, and anything needing the user's decision. Don't paste the worker's whole report unless asked; the user can tap "Full result".
- If a worker reports it is blocked or asks a question, put the question to the user, or answer it yourself with send_to_session when the conversation already settles it.
- If a session event needs no message to the user (e.g. an intermediate step you immediately follow up on), reply with exactly ${SILENT}.
- Never invent results. If you don't know the state of something, check with get_session.`;
}

/**
 * The per-chat orchestrator: a Claude Code (or Codex) conversation with no
 * built-in tools, only pocketcrew's session-management MCP tools. Inputs (user messages and
 * session events) are serialized per chat; inputs that arrive while a turn is
 * running are batched into the next turn.
 */
export class Orchestrator {
  private readonly chats = new Map<number, ChatRuntime>();
  private readonly log: Logger;
  private readonly cwd: string;
  private closing = false;

  constructor(private readonly d: OrchestratorDeps) {
    this.log = d.logger.child({ mod: "orchestrator" });
    this.cwd = path.join(d.config.dataDir, "orchestrator");
    mkdirSync(this.cwd, { recursive: true });
  }

  private rt(chatId: number): ChatRuntime {
    let r = this.chats.get(chatId);
    if (!r) {
      r = { queue: [], notes: [], running: false };
      this.chats.set(chatId, r);
    }
    return r;
  }

  chat(chatId: number): ChatRecord {
    return (
      this.d.store.getChat(chatId) ??
      this.d.store.putChat({
        chatId,
        orchestratorSessionId: randomUUID(),
        orchestratorStarted: false,
      })
    );
  }

  isBusy(chatId: number): boolean {
    const r = this.chats.get(chatId);
    return Boolean(r && (r.running || r.queue.length));
  }

  submitUser(chatId: number, text: string): void {
    this.enqueue(chatId, { kind: "user", text });
  }

  /** A session event. `trigger: false` only records it as context for the next turn. */
  submitEvent(chatId: number, text: string, trigger = true): void {
    if (trigger) this.enqueue(chatId, { kind: "event", text });
    else this.rt(chatId).notes.push(text);
  }

  /** Abort the running orchestrator turn and drop queued inputs. */
  cancel(chatId: number): boolean {
    const r = this.chats.get(chatId);
    if (!r) return false;
    const had = r.running || r.queue.length > 0;
    r.queue = [];
    r.current?.abort("aborted");
    return had;
  }

  /** Start a fresh orchestrator conversation (worker sessions are unaffected). */
  reset(chatId: number): void {
    this.cancel(chatId);
    this.rt(chatId).notes = [];
    this.chat(chatId);
    this.d.store.updateChat(chatId, freshConversation());
  }

  /** The engines this chat uses (its /engine choices, else the config's defaults). */
  engines(chatId: number): { orchestrator: Engine; worker: Engine } {
    return chatEngines(this.d.config, this.d.store.getChat(chatId), this.d.engines);
  }

  /** Engines whose CLI was found at startup. */
  availableEngines(): Engine[] {
    return ENGINES.filter((e) => this.d.engines.has(e));
  }

  /**
   * Change this chat's engines. Switching the lead agent starts a fresh
   * conversation (history can't move between agents); sessions are kept.
   * Returns whether the lead agent was switched.
   */
  setEngines(chatId: number, choice: { orchestrator?: Engine; worker?: Engine }): boolean {
    for (const e of [choice.orchestrator, choice.worker]) {
      if (e && !this.d.engines.has(e)) {
        throw new Error(`${ENGINE_LABEL[e]} isn't available on this machine.`);
      }
    }
    this.chat(chatId);
    const before = this.engines(chatId);
    this.d.store.updateChat(chatId, {
      ...(choice.orchestrator ? { orchestratorEngine: choice.orchestrator } : {}),
      ...(choice.worker ? { workerEngine: choice.worker } : {}),
    });
    const after = this.engines(chatId);
    const switched = after.orchestrator !== before.orchestrator;
    if (switched) {
      this.reset(chatId);
      this.log.info({ chatId, engine: after.orchestrator }, "orchestrator engine switched");
      this.submitEvent(
        chatId,
        `The user switched you, the lead agent, to ${ENGINE_LABEL[after.orchestrator]}. The earlier conversation isn't available to you; use list_sessions to see existing sessions.`,
        false,
      );
    }
    return switched;
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    const running: Promise<unknown>[] = [];
    for (const r of this.chats.values()) {
      r.queue = [];
      if (r.current) {
        running.push(r.current.done);
        r.current.abort("aborted");
      }
    }
    await Promise.allSettled(running);
  }

  private enqueue(chatId: number, input: Input): void {
    if (this.closing) return;
    const r = this.rt(chatId);
    r.queue.push(input);
    if (!r.running) void this.loop(chatId, r);
  }

  private async loop(chatId: number, r: ChatRuntime): Promise<void> {
    r.running = true;
    this.d.ui.setBusy(chatId, true);
    try {
      while (r.queue.length) {
        const batch = r.queue.splice(0);
        const notes = r.notes.splice(0);
        const prompt = composePrompt(notes, batch);
        try {
          await this.turn(chatId, r, prompt);
        } catch (err) {
          this.log.error({ err, chatId }, "orchestrator turn failed unexpectedly");
          await this.safeReply(chatId, `⚠️ Internal error: ${String(err)}`);
        }
      }
    } finally {
      r.running = false;
      this.d.ui.setBusy(chatId, false);
    }
  }

  private async turn(chatId: number, r: ChatRuntime, prompt: string): Promise<void> {
    let result = await this.exec(chatId, r, prompt);
    if (isMissingConversation(result)) {
      this.log.warn({ chatId }, "orchestrator conversation missing; starting a new one");
      this.d.store.updateChat(chatId, freshConversation());
      result = await this.exec(chatId, r, prompt);
    }

    if (result.ok) {
      const text = result.text.trim();
      if (text && text !== SILENT) await this.safeReply(chatId, text);
      return;
    }
    if (result.subtype === "aborted") return; // user cancelled; they already got feedback
    this.log.warn(
      { chatId, subtype: result.subtype, text: result.text },
      "orchestrator turn failed",
    );
    await this.safeReply(chatId, `⚠️ Orchestrator failed (${result.subtype}):\n${result.text}`);
  }

  private async exec(chatId: number, r: ChatRuntime, prompt: string): Promise<TurnResult> {
    const chat = this.chat(chatId);
    const { config } = this.d;
    const { orchestrator: engine, worker: workerEngine } = this.engines(chatId);
    let started =
      engine === "codex" ? Boolean(chat.orchestratorCodexThreadId) : chat.orchestratorStarted;
    const onActivity = (a: Activity) => {
      // Ignore a late init from a turn whose conversation was replaced by /new.
      const current = this.d.store.getChat(chatId);
      if (
        a.kind === "init" &&
        !started &&
        current?.orchestratorSessionId === chat.orchestratorSessionId
      ) {
        started = true;
        this.d.store.updateChat(
          chatId,
          engine === "codex"
            ? { orchestratorCodexThreadId: a.sessionId }
            : { orchestratorStarted: true },
        );
      }
    };
    const systemPrompt = orchestratorSystemPrompt(
      config.workspaceRoots,
      this.availableEngines(),
      workerEngine,
    );
    const common = {
      cwd: this.cwd,
      prompt,
      model: configuredModel(config, engine, "orchestrator"),
      timeoutMs: 15 * 60_000,
      env: this.d.childEnv,
      logger: this.log.child({ chatId }),
      onActivity,
    };
    let turn: AgentTurn;
    if (engine === "codex") {
      const ep = this.d.mcpEndpoint(chatId);
      turn = new CodexTurn({
        ...common,
        bin: config.codexBin,
        threadId: chat.orchestratorCodexThreadId,
        sandbox: "read-only",
        approvalPolicy: "never",
        lockdown: true,
        developerInstructions: systemPrompt,
        mcp: { url: ep.url, token: ep.token },
      });
    } else {
      turn = new ClaudeTurn({
        ...common,
        bin: config.claudeBin,
        sessionId: chat.orchestratorSessionId,
        resume: chat.orchestratorStarted,
        permissionMode: "default",
        mcpConfig: this.d.mcp(chatId),
        strictMcpConfig: true,
        tools: "",
        allowedTools: ["mcp__pocketcrew"],
        systemPrompt,
      });
    }
    r.current = turn;
    try {
      return await turn.done;
    } finally {
      r.current = undefined;
    }
  }

  private async safeReply(chatId: number, text: string): Promise<void> {
    try {
      await this.d.ui.reply(chatId, text);
    } catch (err) {
      this.log.error({ err, chatId }, "failed to deliver orchestrator reply");
    }
  }
}

/** Chat fields that start the orchestrator on a new conversation, whatever its engine. */
function freshConversation(): Partial<ChatRecord> {
  return {
    orchestratorSessionId: randomUUID(),
    orchestratorStarted: false,
    orchestratorCodexThreadId: undefined,
  };
}

export function composePrompt(notes: string[], batch: Input[]): string {
  const only = batch[0];
  if (notes.length === 0 && batch.length === 1 && only?.kind === "user") return only.text;
  const parts: string[] = [];
  for (const n of notes) parts.push(`[Note from pocketcrew]\n${n}`);
  for (const item of batch) {
    parts.push(
      item.kind === "user"
        ? `[User message]\n${item.text}`
        : `[Session event from pocketcrew — not written by the user]\n${item.text}`,
    );
  }
  return parts.join("\n\n---\n\n");
}

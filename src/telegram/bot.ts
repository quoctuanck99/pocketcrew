import { createWriteStream, mkdirSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { autoRetry } from "@grammyjs/auto-retry";
import { Bot, type Context, GrammyError, HttpError, InlineKeyboard } from "grammy";
import { ENGINE_LABEL, ENGINES, type Engine, type TurnResult } from "../agents/types.js";
import type { ApprovalBroker, ApprovalOutcome, ApprovalRequest, ApprovalUi } from "../approvals.js";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import type { Orchestrator } from "../orchestrator.js";
import type { SessionManager, TurnOrigin } from "../sessions/manager.js";
import { SessionError } from "../sessions/manager.js";
import type { SessionRecord, Store } from "../store.js";
import { WorkspaceError } from "../workspace.js";
import { CHUNK_LIMIT, escapeHtml, formatDuration, truncateText } from "./format.js";
import { Messenger } from "./messenger.js";
import { ProgressBoards, sessionTitle } from "./progress.js";

/** Per-chat upload directory; only that chat's sessions get access to it. */
export function uploadsDirFor(dataDir: string, chatId: number): string {
  const dir = path.join(dataDir, "uploads", String(chatId));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

const BOT_DOWNLOAD_LIMIT = 20 * 1024 * 1024; // Bot API getFile limit
const EVENT_RESULT_CHARS = 6000;

const HELP = `<b>pocketcrew</b> — Claude Code and Codex on your machine, from Telegram.

Just write what you want done. The orchestrator plans it and runs coding-agent sessions in your workspace, reporting back here. Ask for Codex (or Claude Code) by name to pick the agent.

<b>Sessions</b>
/sessions — list sessions
/open &lt;dir&gt; [name] [--codex|--claude] — new session in a directory, attached
/attach &lt;id&gt; — talk to a session directly
/detach — back to the orchestrator
/stop [id|all] — interrupt work
/close &lt;id&gt; — close a session

<b>Orchestrator</b>
/cancel — cancel the orchestrator's current reply
/new — start a fresh orchestrator conversation
/status — what's running

<b>Agents</b>
/engine — show or switch Claude Code / Codex (buttons)
/engine codex|claude — switch the lead agent and new sessions
/engine lead|sessions codex|claude — switch just one

Tool permissions that need your OK show up here with buttons.`;

export interface TelegramAppDeps {
  config: Config;
  store: Store;
  logger: Logger;
  manager: SessionManager;
  orchestrator: () => Orchestrator;
  approvals: ApprovalBroker;
  /** Called if polling dies for good (bad token, another instance polling, …). */
  onFatal: (err: unknown) => void;
}

/**
 * The Telegram side: authorization, commands, routing of messages to the
 * orchestrator or an attached session, approvals, and live progress.
 */
export class TelegramApp {
  readonly bot: Bot;
  readonly messenger: Messenger;
  private readonly boards: ProgressBoards;
  private readonly log: Logger;
  private readonly startedAt = Date.now();

  constructor(private readonly d: TelegramAppDeps) {
    this.log = d.logger.child({ mod: "telegram" });
    this.bot = new Bot(d.config.telegramToken);
    this.bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 30 }));
    this.messenger = new Messenger(this.bot.api, this.log);
    this.boards = new ProgressBoards(this.messenger, this.log);
    this.wireSessionEvents();
    this.wireHandlers();
  }

  // ------------------------------------------------------------------ lifecycle

  async start(): Promise<void> {
    const me = await this.bot.api.getMe();
    this.log.info({ username: me.username }, "bot authenticated");
    await this.bot.api
      .setMyCommands([
        { command: "sessions", description: "List sessions" },
        { command: "status", description: "What's running" },
        {
          command: "open",
          description: "New session in a directory: /open <dir> [name] [--codex|--claude]",
        },
        { command: "attach", description: "Talk to a session directly: /attach <id>" },
        { command: "detach", description: "Back to the orchestrator" },
        { command: "stop", description: "Interrupt work: /stop [id|all]" },
        { command: "close", description: "Close a session: /close <id>" },
        { command: "cancel", description: "Cancel the orchestrator's reply" },
        { command: "new", description: "Fresh orchestrator conversation" },
        { command: "engine", description: "Switch Claude Code / Codex: /engine [codex|claude]" },
        { command: "help", description: "Help" },
      ])
      .catch((err) => this.log.warn({ err }, "setMyCommands failed"));

    // Long polling. Handlers never block on long work, so sequential processing is fine.
    // grammY retries transient network errors itself; a rejection here is fatal
    // (revoked token, another process polling the same bot → HTTP 409).
    this.bot
      .start({
        allowed_updates: ["message", "callback_query"],
        onStart: () => this.log.info("polling for updates"),
      })
      .catch((err) => this.d.onFatal(err));
    // Tell allowed users the bot is back (helpful after restarts).
    for (const userId of this.d.config.allowedUserIds) {
      const chat = this.d.store.getChat(userId);
      if (chat) {
        await this.messenger
          .sendPlainNotice(userId, "🟢 pocketcrew is online.")
          .catch((err) => this.log.debug({ err }, "online notice failed"));
      }
    }
  }

  async stop(): Promise<void> {
    this.boards.dispose();
    this.messenger.stopAllTyping();
    if (this.bot.isRunning()) await this.bot.stop();
  }

  // ------------------------------------------------------------------ UI adapters

  readonly orchestratorUi = {
    reply: (chatId: number, md: string) => this.messenger.sendMarkdown(chatId, md),
    setBusy: (chatId: number, busy: boolean) => this.messenger.setTyping(chatId, busy),
  };

  readonly fileSender = {
    sendFile: (chatId: number, file: string, caption?: string) =>
      this.messenger.sendFile(chatId, file, caption),
  };

  readonly approvalUi: ApprovalUi = {
    show: async (req: ApprovalRequest) => {
      const kb = new InlineKeyboard()
        .text("✅ Allow", `ap:${req.id}:a`)
        .text("❌ Deny", `ap:${req.id}:d`)
        .row()
        .text(
          req.alwaysRule === req.toolName
            ? `✅ Always allow ${req.toolName} in ${req.sessionId}`
            : `✅ Always allow this command in ${req.sessionId}`,
          `ap:${req.id}:s`,
        )
        .row()
        .text(`⏱ Allow everything in ${req.sessionId} for 10 min`, `ap:${req.id}:t`);
      const id = await this.messenger.sendHtml(req.chatId, renderApproval(req), kb);
      approvalMessages.set(req.id, id);
      // Settled (timed out, cancelled) while the message was being sent: show that now.
      if (!this.d.approvals.isPending(req.id)) {
        await this.approvalUi.settle(req, this.d.approvals.outcomeOf(req.id) ?? "cancelled");
      }
    },
    settle: async (req: ApprovalRequest, outcome: ApprovalOutcome) => {
      const messageId = approvalMessages.get(req.id);
      approvalMessages.delete(req.id);
      if (messageId === undefined) return;
      const label: Record<ApprovalOutcome, string> = {
        allow: "✅ Allowed",
        always: `✅ Always allowed (${req.alwaysRule})`,
        window: `⏱ Everything allowed in ${req.sessionId} for 10 min`,
        deny: "❌ Denied",
        timeout: "⌛ No answer — denied",
        cancelled: "⏹ Cancelled",
      };
      await this.messenger.editHtml(
        req.chatId,
        messageId,
        `${renderApproval(req)}\n\n<b>${escapeHtml(label[outcome])}</b>`,
      );
    },
  };

  // ------------------------------------------------------------------ session events

  private wireSessionEvents(): void {
    const { manager } = this.d;
    manager.on("queued", (s, prompt) => this.boards.queued(s, prompt));
    manager.on("turnStart", (s, prompt) => this.boards.start(s, prompt));
    manager.on("activity", (s, a) => this.boards.activity(s, a));
    manager.on("turnEnd", (s, r, prompt, origin) => {
      this.d.approvals.cancelForSession(s.id);
      void this.onTurnEnd(s, r, prompt, origin).catch((err) =>
        this.log.error({ err, session: s.id }, "turn end handling failed"),
      );
    });
  }

  private async onTurnEnd(
    s: SessionRecord,
    r: TurnResult,
    prompt: string,
    origin: TurnOrigin,
  ): Promise<void> {
    // The progress message is cosmetic: never let it block delivering the result.
    await this.boards
      .end(s, r)
      .catch((err) => this.log.warn({ err, session: s.id }, "progress finalize failed"));

    if (origin === "user") {
      // Direct (attached) conversation: deliver the worker's answer verbatim.
      if (r.ok) {
        await this.messenger.sendMarkdown(s.chatId, r.text, { fileName: `${s.id}-result.md` });
      }
      return;
    }

    const status = r.ok ? "finished" : r.subtype === "aborted" ? "was stopped" : "failed";
    const body = [
      `Session ${s.id} ("${s.name}", ${s.cwd}) ${status} after ${formatDuration(r.durationMs)}.`,
      `Its task/message was: ${truncateText(prompt, 500)}`,
      r.ok
        ? `Result:\n${truncateText(r.text, EVENT_RESULT_CHARS)}${r.text.length > EVENT_RESULT_CHARS ? "\n(truncated — call get_session for the full result)" : ""}`
        : `Error (${r.subtype}):\n${truncateText(r.text, 2000)}`,
    ].join("\n");
    // A user-initiated stop doesn't need a reply; just keep the orchestrator informed.
    this.d.orchestrator().submitEvent(s.chatId, body, r.subtype !== "aborted");
  }

  // ------------------------------------------------------------------ handlers

  private wireHandlers(): void {
    const bot = this.bot;

    bot.catch((err) => {
      const e = err.error;
      if (e instanceof GrammyError) this.log.error({ desc: e.description }, "Bot API error");
      else if (e instanceof HttpError) this.log.error({ err: e }, "Telegram network error");
      else this.log.error({ err: e }, "handler error");
    });

    // Authorization: only allow-listed users, only in private chats.
    bot.use(async (ctx, next) => {
      const userId = ctx.from?.id;
      if (userId === undefined || !this.d.config.allowedUserIds.has(userId)) {
        this.log.warn({ userId, username: ctx.from?.username }, "unauthorized update ignored");
        if (ctx.chat?.type === "private" && ctx.message) {
          await ctx.reply(
            `⛔ Not authorized. If this is your bot, add your user id ${userId} to TELEGRAM_ALLOWED_USER_IDS.`,
          );
        }
        if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: "Not authorized" });
        return;
      }
      if (ctx.chat && ctx.chat.type !== "private") return;
      await next();
    });

    bot.command(["start", "help"], (ctx) => ctx.reply(HELP, { parse_mode: "HTML" }));
    bot.command("sessions", (ctx) => this.cmdSessions(ctx));
    bot.command("status", (ctx) => this.cmdStatus(ctx));
    bot.command("open", (ctx) => this.cmdOpen(ctx, ctx.match));
    bot.command("attach", (ctx) => this.cmdAttach(ctx, ctx.match));
    bot.command("detach", (ctx) => this.cmdDetach(ctx));
    bot.command("stop", (ctx) => this.cmdStop(ctx, ctx.match));
    bot.command("close", (ctx) => this.cmdClose(ctx, ctx.match));
    bot.command("cancel", (ctx) => this.cmdCancel(ctx));
    bot.command("new", (ctx) => this.cmdNew(ctx));
    bot.command("engine", (ctx) => this.cmdEngine(ctx, ctx.match));

    bot.callbackQuery(/^ap:([\w-]+):([adst])$/, (ctx) => this.cbApproval(ctx));
    bot.callbackQuery(/^(ss|sa|sr|sc):(s\d+)$/, (ctx) => this.cbSession(ctx));
    bot.callbackQuery(/^en:([ow]):(claude|codex)$/, (ctx) => this.cbEngine(ctx));
    bot.on("callback_query:data", (ctx) => ctx.answerCallbackQuery({ text: "Expired" }));

    bot.on("message:text", (ctx) => {
      if (ctx.message.text.startsWith("/")) {
        return ctx.reply("Unknown command. /help lists them.");
      }
      return this.route(ctx, ctx.message.text);
    });
    bot.on(["message:document", "message:photo"], (ctx) => this.onFile(ctx));
    bot.on("message", (ctx) => ctx.reply("I can handle text, photos and documents."));
  }

  /** Plain message: to the attached session if any, otherwise to the orchestrator. */
  private async route(ctx: Context, text: string): Promise<void> {
    const chatId = ctx.chat!.id;
    const attached = this.attachedSession(chatId);
    if (attached) {
      try {
        const pos = this.d.manager.send(attached.id, text, "user");
        if (pos > 0) await ctx.reply(`Queued for ${attached.id} (${pos} ahead).`);
      } catch (err) {
        await this.replyError(ctx, err);
      }
      return;
    }
    this.d.orchestrator().submitUser(chatId, text);
  }

  private attachedSession(chatId: number): SessionRecord | undefined {
    const id = this.d.store.getChat(chatId)?.attachedSessionId;
    if (!id) return undefined;
    const s = this.d.manager.get(id);
    if (!s || s.status === "closed") {
      this.ensureChat(chatId);
      this.d.store.updateChat(chatId, { attachedSessionId: undefined });
      return undefined;
    }
    return s;
  }

  private ensureChat(chatId: number) {
    return this.d.orchestrator().chat(chatId);
  }

  private async onFile(ctx: Context): Promise<void> {
    const msg = ctx.message!;
    const doc = msg.document;
    const photo = msg.photo?.at(-1); // largest size
    const fileId = doc?.file_id ?? photo?.file_id;
    const size = doc?.file_size ?? photo?.file_size ?? 0;
    if (!fileId) return;
    if (size > BOT_DOWNLOAD_LIMIT) {
      await ctx.reply("That file is over 20 MB, which Telegram doesn't let bots download.");
      return;
    }
    try {
      const file = await ctx.api.getFile(fileId);
      if (!file.file_path) throw new Error("Telegram returned no file path");
      const original = doc?.file_name ?? `photo${path.extname(file.file_path) || ".jpg"}`;
      const safeName = original.replace(/[^\w.-]+/g, "_").slice(-100);
      const dest = path.join(
        uploadsDirFor(this.d.config.dataDir, ctx.chat!.id),
        `${Date.now()}-${safeName}`,
      );
      const url = `https://api.telegram.org/file/bot${this.d.config.telegramToken}/${file.file_path}`;
      const res = await fetch(url);
      if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
      await pipeline(Readable.fromWeb(res.body as never), createWriteStream(dest, { mode: 0o600 }));
      const caption = msg.caption?.trim();
      const text = `[The user sent a file, saved at ${dest}]${caption ? `\n${caption}` : ""}`;
      await this.route(ctx, text);
    } catch (err) {
      this.log.error({ err }, "file download failed");
      await ctx.reply(`Couldn't download that file: ${String(err)}`);
    }
  }

  // ------------------------------------------------------------------ commands

  private async cmdSessions(ctx: Context): Promise<void> {
    const chatId = ctx.chat!.id;
    const sessions = this.d.manager.list(chatId);
    if (!sessions.length) {
      await ctx.reply("No open sessions. Just tell me what to do, or /open <dir>.");
      return;
    }
    const attached = this.d.store.getChat(chatId)?.attachedSessionId;
    const icon = { idle: "💤", queued: "🕒", running: "⏳", closed: "🗄" } as const;
    const lines = sessions.map((s) => {
      const mark = s.id === attached ? " 🔗" : "";
      const preview = s.lastError ? `⚠️ ${s.lastError}` : (s.lastResult ?? s.lastPrompt ?? "");
      return (
        `${icon[s.status]} <b>${escapeHtml(sessionTitle(s))}</b>${mark}\n` +
        `<code>${escapeHtml(s.cwd)}</code>\n` +
        `<i>${escapeHtml(truncateText(preview.replace(/\s+/g, " "), 140))}</i>`
      );
    });
    // Pack entries into messages under Telegram's size limit; buttons go on the
    // last message (one row per session, capped well under Telegram's maximum).
    const messages: string[] = [];
    let current = "";
    for (const entry of lines) {
      if (current && current.length + entry.length + 2 > CHUNK_LIMIT) {
        messages.push(current);
        current = "";
      }
      current = current ? `${current}\n\n${entry}` : entry;
    }
    if (current) messages.push(current);

    const kb = new InlineKeyboard();
    const MAX_ROWS = 25;
    for (const s of sessions.slice(-MAX_ROWS)) {
      kb.text(`💬 ${s.id}`, `sa:${s.id}`);
      if (s.status === "running" || s.status === "queued") kb.text(`⏹ ${s.id}`, `ss:${s.id}`);
      kb.text(`🗄 ${s.id}`, `sc:${s.id}`).row();
    }
    if (sessions.length > MAX_ROWS) {
      messages.push(
        `Buttons for the ${MAX_ROWS} newest sessions; use /attach, /stop, /close for others.`,
      );
    }
    for (const [i, html] of messages.entries()) {
      await this.messenger.sendHtml(chatId, html, i === messages.length - 1 ? kb : undefined);
    }
  }

  private async cmdStatus(ctx: Context): Promise<void> {
    const chatId = ctx.chat!.id;
    const sessions = this.d.manager.list(chatId);
    const running = sessions.filter((s) => s.status === "running");
    const queued = sessions.filter((s) => s.status === "queued");
    const attached = this.attachedSession(chatId);
    const engines = this.d.orchestrator().engines(chatId);
    const lines = [
      `<b>pocketcrew</b> · up ${formatDuration(Date.now() - this.startedAt)}`,
      `Orchestrator (${ENGINE_LABEL[engines.orchestrator]}): ${this.d.orchestrator().isBusy(chatId) ? "working" : "idle"}`,
      `Sessions: ${sessions.length} open, ${running.length} running, ${queued.length} queued (limit ${this.d.config.maxConcurrentTurns})`,
      attached ? `Attached to: ${escapeHtml(sessionTitle(attached))}` : "Mode: orchestrator",
      `New sessions: ${ENGINE_LABEL[engines.worker]}, permission mode <code>${this.d.config.workerPermissionMode}</code>`,
    ];
    for (const s of running) {
      const recent = this.d.manager.recentActivity(s.id).slice(-3);
      lines.push(
        `\n⏳ <b>${escapeHtml(sessionTitle(s))}</b>\n${recent.map((l) => `• <code>${escapeHtml(truncateText(l, 100))}</code>`).join("\n")}`,
      );
    }
    await this.messenger.sendHtml(chatId, lines.join("\n"));
  }

  private async cmdOpen(ctx: Context, args: string): Promise<void> {
    const chatId = ctx.chat!.id;
    const words = args.trim().split(/\s+/).filter(Boolean);
    const flags = words.filter((w) => /^--(codex|claude)$/.test(w));
    const [dir, ...nameParts] = words.filter((w) => !flags.includes(w));
    if (!dir || flags.length > 1) {
      await ctx.reply(
        "Usage: /open <dir> [name] [--codex|--claude]\nRelative paths are inside your first workspace root.",
      );
      return;
    }
    try {
      const name = nameParts.join(" ") || path.basename(dir);
      const engine = flags[0]?.slice(2) as Engine | undefined;
      const s = this.d.manager.create({ chatId, name, cwd: dir, engine });
      this.ensureChat(chatId);
      this.d.store.updateChat(chatId, { attachedSessionId: s.id });
      await this.messenger.sendHtml(
        chatId,
        `🔗 Created and attached to <b>${escapeHtml(sessionTitle(s))}</b>\n<code>${escapeHtml(s.cwd)}</code>\n\nMessages now go straight to this session. /detach to return to the orchestrator.`,
      );
    } catch (err) {
      await this.replyError(ctx, err);
    }
  }

  private async cmdAttach(ctx: Context, ref: string): Promise<void> {
    const chatId = ctx.chat!.id;
    if (!ref.trim()) {
      await ctx.reply("Usage: /attach <session id or name>. See /sessions.");
      return;
    }
    const s = this.d.manager.find(chatId, ref, { prefix: true });
    if (!s) {
      await ctx.reply(`No open session "${ref.trim()}". See /sessions.`);
      return;
    }
    await this.attach(chatId, s);
  }

  private async attach(chatId: number, s: SessionRecord): Promise<void> {
    this.ensureChat(chatId);
    this.d.store.updateChat(chatId, { attachedSessionId: s.id });
    this.d
      .orchestrator()
      .submitEvent(
        chatId,
        `The user attached directly to session ${s.id} ("${s.name}"); until they detach, their messages go to it, not to you.`,
        false,
      );
    await this.messenger.sendHtml(
      chatId,
      `🔗 Attached to <b>${escapeHtml(sessionTitle(s))}</b>. Your messages now go straight to it.\n/detach to return to the orchestrator.`,
    );
  }

  private async cmdDetach(ctx: Context): Promise<void> {
    const chatId = ctx.chat!.id;
    const s = this.attachedSession(chatId);
    if (!s) {
      await ctx.reply("Not attached to a session; you're talking to the orchestrator.");
      return;
    }
    this.d.store.updateChat(chatId, { attachedSessionId: undefined });
    this.d
      .orchestrator()
      .submitEvent(
        chatId,
        `The user detached from session ${s.id} ("${s.name}") and is talking to you again. Use get_session if you need to know what happened there.`,
        false,
      );
    await ctx.reply(`Detached from ${s.id}. Back to the orchestrator.`);
  }

  private async cmdStop(ctx: Context, ref: string): Promise<void> {
    const chatId = ctx.chat!.id;
    const arg = ref.trim();
    if (arg === "all") {
      const cancelled = this.d.orchestrator().cancel(chatId);
      let n = 0;
      for (const s of this.d.manager.list(chatId)) if (this.d.manager.stop(s.id).stopped) n++;
      await ctx.reply(`Stopped ${n} session(s)${cancelled ? " and the orchestrator" : ""}.`);
      return;
    }
    const target = arg
      ? this.d.manager.find(chatId, arg, { prefix: true })
      : this.attachedSession(chatId);
    if (!target) {
      const busy = this.d.manager.list(chatId).filter((s) => this.d.manager.isBusy(s.id));
      if (!busy.length) {
        await ctx.reply(arg ? `No open session "${arg}".` : "Nothing is running.");
        return;
      }
      const kb = new InlineKeyboard();
      for (const s of busy) kb.text(`⏹ ${sessionTitle(s)}`, `ss:${s.id}`).row();
      await ctx.reply("Which session? (/stop all stops everything)", { reply_markup: kb });
      return;
    }
    const r = this.d.manager.stop(target.id);
    await ctx.reply(
      r.stopped || r.dropped
        ? `Stopping ${target.id}${r.dropped ? ` (dropped ${r.dropped} queued message(s))` : ""}.`
        : `${target.id} isn't running.`,
    );
  }

  private async cmdClose(ctx: Context, ref: string): Promise<void> {
    const chatId = ctx.chat!.id;
    const s = ref.trim() ? this.d.manager.find(chatId, ref) : undefined;
    if (!s) {
      await ctx.reply("Usage: /close <session id or name>. See /sessions.");
      return;
    }
    await this.closeSession(chatId, s);
    await ctx.reply(`Closed ${s.id}.`);
  }

  private async closeSession(chatId: number, s: SessionRecord): Promise<void> {
    this.d.manager.close(s.id);
    if (this.d.store.getChat(chatId)?.attachedSessionId === s.id) {
      this.d.store.updateChat(chatId, { attachedSessionId: undefined });
    }
    this.d
      .orchestrator()
      .submitEvent(chatId, `The user closed session ${s.id} ("${s.name}").`, false);
  }

  private async cmdCancel(ctx: Context): Promise<void> {
    const cancelled = this.d.orchestrator().cancel(ctx.chat!.id);
    await ctx.reply(cancelled ? "Cancelled." : "The orchestrator isn't doing anything.");
  }

  private async cmdNew(ctx: Context): Promise<void> {
    this.d.orchestrator().reset(ctx.chat!.id);
    await ctx.reply(
      "Started a fresh orchestrator conversation. Existing sessions are untouched (/sessions).",
    );
  }

  private async cmdEngine(ctx: Context, args: string): Promise<void> {
    const chatId = ctx.chat!.id;
    const orch = this.d.orchestrator();
    const words = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) {
      await this.messenger.sendHtml(chatId, this.engineText(chatId), this.engineKeyboard(chatId));
      return;
    }
    const [first, second] = words;
    const target = second ? first : "both";
    const engine = (second ?? first) as Engine;
    const valid =
      words.length <= 2 &&
      (ENGINES as readonly string[]).includes(engine) &&
      ["both", "lead", "sessions"].includes(target!);
    if (!valid) {
      await ctx.reply(
        "Usage: /engine [codex|claude], or /engine lead|sessions codex|claude.\n/engine alone shows buttons.",
      );
      return;
    }
    try {
      const switched = orch.setEngines(chatId, {
        ...(target !== "sessions" ? { orchestrator: engine } : {}),
        ...(target !== "lead" ? { worker: engine } : {}),
      });
      const note = switched
        ? "\n\nThe lead agent starts a fresh conversation; sessions are kept."
        : "";
      await this.messenger.sendHtml(chatId, `✅ ${this.engineText(chatId)}${note}`);
    } catch (err) {
      await ctx.reply(`⚠️ ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private engineText(chatId: number): string {
    const e = this.d.orchestrator().engines(chatId);
    return [
      `<b>Lead agent:</b> ${ENGINE_LABEL[e.orchestrator]}`,
      `<b>New sessions:</b> ${ENGINE_LABEL[e.worker]}`,
      "<i>Existing sessions keep their agent. You can still ask the lead agent for the other one per task.</i>",
    ].join("\n");
  }

  private engineKeyboard(chatId: number): InlineKeyboard {
    const orch = this.d.orchestrator();
    const current = orch.engines(chatId);
    const kb = new InlineKeyboard();
    for (const [role, label] of [
      ["o", "Lead"],
      ["w", "Sessions"],
    ] as const) {
      for (const engine of orch.availableEngines()) {
        const on = (role === "o" ? current.orchestrator : current.worker) === engine;
        kb.text(`${on ? "✅ " : ""}${label}: ${ENGINE_LABEL[engine]}`, `en:${role}:${engine}`);
      }
      kb.row();
    }
    return kb;
  }

  // ------------------------------------------------------------------ callbacks

  private async cbEngine(ctx: Context): Promise<void> {
    const [, role, engine] = ctx.match as RegExpMatchArray;
    const chatId = ctx.chat!.id;
    try {
      const switched = this.d
        .orchestrator()
        .setEngines(
          chatId,
          role === "o" ? { orchestrator: engine as Engine } : { worker: engine as Engine },
        );
      await ctx.answerCallbackQuery({
        text: switched ? "Lead agent switched: fresh conversation" : "Saved",
      });
      await ctx
        .editMessageText(this.engineText(chatId), {
          parse_mode: "HTML",
          reply_markup: this.engineKeyboard(chatId),
        })
        .catch(() => {}); // unchanged text → Telegram rejects the edit; nothing to do
    } catch (err) {
      await ctx.answerCallbackQuery({ text: err instanceof Error ? err.message : String(err) });
    }
  }

  private async cbApproval(ctx: Context): Promise<void> {
    const [, id, a] = ctx.match as RegExpMatchArray;
    const answers = { a: "allow", d: "deny", s: "always", t: "window" } as const;
    const answer = answers[a as keyof typeof answers];
    const req = this.d.approvals.answer(id!, answer, ctx.chat?.id);
    await ctx.answerCallbackQuery({
      text: req ? (answer === "deny" ? "Denied" : "Allowed") : "Expired",
    });
  }

  private async cbSession(ctx: Context): Promise<void> {
    const [, action, id] = ctx.match as RegExpMatchArray;
    const chatId = ctx.chat!.id;
    const s = this.d.manager.get(id!);
    if (!s || s.chatId !== chatId) {
      await ctx.answerCallbackQuery({ text: "Unknown session" });
      return;
    }
    switch (action) {
      case "ss": {
        const r = this.d.manager.stop(s.id);
        await ctx.answerCallbackQuery({
          text: r.stopped ? `Stopping ${s.id}` : `${s.id} isn't running`,
        });
        return;
      }
      case "sa": {
        await ctx.answerCallbackQuery();
        if (s.status === "closed") {
          await ctx.reply(`${s.id} is closed.`);
          return;
        }
        await this.attach(chatId, s);
        return;
      }
      case "sr": {
        await ctx.answerCallbackQuery();
        await this.messenger.sendMarkdown(chatId, s.lastResult ?? "(no result yet)", {
          fileName: `${s.id}-result.md`,
        });
        return;
      }
      case "sc": {
        await this.closeSession(chatId, s);
        await ctx.answerCallbackQuery({ text: `Closed ${s.id}` });
        return;
      }
    }
  }

  private async replyError(ctx: Context, err: unknown): Promise<void> {
    if (err instanceof SessionError || err instanceof WorkspaceError) {
      await ctx.reply(`⚠️ ${err.message}`);
      return;
    }
    this.log.error({ err }, "command failed");
    await ctx.reply(`⚠️ Something went wrong: ${String(err)}`);
  }
}

/** approval id → Telegram message id */
const approvalMessages = new Map<string, number>();

function renderApproval(req: ApprovalRequest): string {
  const head = `🔐 <b>${escapeHtml(`${req.sessionId} · ${req.sessionName}`)}</b> wants to use <b>${escapeHtml(req.toolName)}</b>`;
  const i = req.input;
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  let body: string;
  if (req.toolName === "Bash" && str(i.command)) {
    body = `<pre><code class="language-bash">${escapeHtml(truncateText(str(i.command)!, 1500))}</code></pre>`;
    if (str(i.description)) body = `<i>${escapeHtml(str(i.description)!)}</i>\n${body}`;
  } else if (
    (req.toolName === "Edit" || req.toolName === "MultiEdit" || req.toolName === "FileChange") &&
    str(i.file_path)
  ) {
    const diff =
      str(i.old_string) !== undefined
        ? `- ${truncateText(str(i.old_string)!, 600)}\n+ ${truncateText(str(i.new_string) ?? "", 600)}`
        : str(i.diff)
          ? truncateText(str(i.diff)!, 1200)
          : "";
    body = `<code>${escapeHtml(str(i.file_path)!)}</code>${diff ? `\n<pre>${escapeHtml(diff)}</pre>` : ""}`;
    if (str(i.description)) body = `<i>${escapeHtml(str(i.description)!)}</i>\n${body}`;
  } else if (req.toolName === "Network" && str(i.host)) {
    body = `Network access to <code>${escapeHtml(str(i.host)!)}</code>`;
    if (str(i.command)) {
      body += `\n<pre><code class="language-bash">${escapeHtml(truncateText(str(i.command)!, 800))}</code></pre>`;
    }
    if (str(i.description)) body = `<i>${escapeHtml(str(i.description)!)}</i>\n${body}`;
  } else if (req.toolName === "Write" && str(i.file_path)) {
    body = `<code>${escapeHtml(str(i.file_path)!)}</code>\n<pre>${escapeHtml(truncateText(str(i.content) ?? "", 800))}</pre>`;
  } else {
    body = `<pre>${escapeHtml(truncateText(JSON.stringify(i, null, 2), 1500))}</pre>`;
  }
  return `${head}\n${body}`;
}

import { InlineKeyboard } from "grammy";
import type { Activity, TurnResult } from "../agents/types.js";
import { oneLine } from "../claude/events.js";
import type { Logger } from "../logger.js";
import type { SessionRecord } from "../store.js";
import { escapeHtml, formatDuration, truncateText } from "./format.js";
import type { Messenger } from "./messenger.js";

const EDIT_THROTTLE_MS = 3000;
const HEARTBEAT_MS = 20_000;
const SHOWN_ACTIVITY = 6;

interface Board {
  chatId: number;
  sessionId: string;
  title: string;
  prompt: string;
  messageId?: number;
  creating?: Promise<void>;
  state: "queued" | "running";
  startedAt: number;
  toolCalls: number;
  lines: string[];
  lastText?: string;
  dirty: boolean;
  lastEdit: number;
  editTimer?: NodeJS.Timeout;
  heartbeat?: NodeJS.Timeout;
  editing: Promise<void>;
}

/** "s3 · api-fix", with the agent named when it isn't Claude Code. */
export const sessionTitle = (s: SessionRecord) =>
  `${s.id} · ${s.name}${s.engine === "codex" ? " · Codex" : ""}`;

/**
 * One live, self-updating Telegram message per running worker turn: what the
 * session is doing right now, then its final status with action buttons.
 */
export class ProgressBoards {
  private readonly boards = new Map<string, Board>();

  constructor(
    private readonly messenger: Messenger,
    private readonly log: Logger,
  ) {}

  queued(s: SessionRecord, prompt: string): void {
    const b = this.ensure(s, prompt);
    b.state = "queued";
    this.schedule(b, true);
  }

  start(s: SessionRecord, prompt: string): void {
    const b = this.ensure(s, prompt);
    b.state = "running";
    b.startedAt = Date.now();
    b.prompt = prompt;
    this.schedule(b, true);
    if (!b.heartbeat) {
      b.heartbeat = setInterval(() => this.schedule(b, false), HEARTBEAT_MS);
      b.heartbeat.unref();
    }
  }

  activity(s: SessionRecord, a: Activity): void {
    const b = this.boards.get(s.id);
    if (!b) return;
    if (a.kind === "tool") {
      b.toolCalls++;
      b.lines.push(a.isSubagent ? `↳ ${a.summary}` : a.summary);
      if (b.lines.length > SHOWN_ACTIVITY) b.lines.shift();
    } else if (a.kind === "text") {
      b.lastText = a.text;
    }
    this.schedule(b, false);
  }

  async end(s: SessionRecord, r: TurnResult): Promise<void> {
    const b = this.boards.get(s.id);
    this.boards.delete(s.id);
    if (!b) return;
    if (b.editTimer) clearTimeout(b.editTimer);
    if (b.heartbeat) clearInterval(b.heartbeat);
    // Earlier failures were already logged; they must not stop the final update.
    await b.creating?.catch(() => {});
    await b.editing;

    const stats = [formatDuration(r.durationMs), `${b.toolCalls} tool calls`];
    if (r.costUsd > 0) stats.push(`$${r.costUsd.toFixed(2)}`);
    let html: string;
    if (r.ok) {
      html = `✅ <b>${escapeHtml(b.title)}</b> — done · ${stats.join(" · ")}`;
    } else if (r.subtype === "aborted") {
      html = `⏹ <b>${escapeHtml(b.title)}</b> — stopped · ${stats.join(" · ")}`;
    } else {
      html =
        `❌ <b>${escapeHtml(b.title)}</b> — ${escapeHtml(r.subtype)} · ${stats.join(" · ")}\n` +
        `<pre>${escapeHtml(truncateText(r.text, 1500))}</pre>`;
    }
    const kb = new InlineKeyboard();
    if (r.ok) kb.text("📄 Full result", `sr:${s.id}`);
    kb.text("💬 Attach", `sa:${s.id}`);
    await this.write(b, html, kb);
  }

  dispose(): void {
    for (const b of this.boards.values()) {
      if (b.editTimer) clearTimeout(b.editTimer);
      if (b.heartbeat) clearInterval(b.heartbeat);
    }
    this.boards.clear();
  }

  private ensure(s: SessionRecord, prompt: string): Board {
    let b = this.boards.get(s.id);
    if (!b) {
      b = {
        chatId: s.chatId,
        sessionId: s.id,
        title: sessionTitle(s),
        prompt,
        state: "queued",
        startedAt: Date.now(),
        toolCalls: 0,
        lines: [],
        dirty: false,
        lastEdit: 0,
        editing: Promise.resolve(),
      };
      this.boards.set(s.id, b);
    }
    return b;
  }

  private render(b: Board): string {
    const head =
      b.state === "queued"
        ? `🕒 <b>${escapeHtml(b.title)}</b> — queued (waiting for a free slot)`
        : `⏳ <b>${escapeHtml(b.title)}</b> — working · ${formatDuration(Date.now() - b.startedAt)}`;
    const parts = [head, `<i>${escapeHtml(oneLine(b.prompt, 160))}</i>`];
    if (b.lines.length) {
      parts.push(
        b.lines.map((l) => `• <code>${escapeHtml(truncateText(l, 110))}</code>`).join("\n"),
      );
    }
    if (b.lastText) parts.push(`💭 ${escapeHtml(oneLine(b.lastText, 200))}`);
    return parts.join("\n\n");
  }

  private schedule(b: Board, immediate: boolean): void {
    b.dirty = true;
    if (b.editTimer) return;
    const wait = immediate ? 0 : Math.max(0, b.lastEdit + EDIT_THROTTLE_MS - Date.now());
    b.editTimer = setTimeout(() => {
      b.editTimer = undefined;
      if (!b.dirty || !this.boards.has(b.sessionId)) return;
      b.dirty = false;
      void this.write(b, this.render(b), new InlineKeyboard().text("⏹ Stop", `ss:${b.sessionId}`));
    }, wait);
  }

  private write(b: Board, html: string, kb: InlineKeyboard): Promise<void> {
    // Serialize edits per board; create the message on first write.
    b.editing = b.editing.then(async () => {
      b.lastEdit = Date.now();
      try {
        if (b.messageId === undefined) {
          b.creating = this.messenger.sendHtml(b.chatId, html, kb).then((id) => {
            b.messageId = id;
          });
          await b.creating;
        } else {
          await this.messenger.editHtml(b.chatId, b.messageId, html, kb);
        }
      } catch (err) {
        this.log.warn({ err, session: b.sessionId }, "progress update failed");
      }
    });
    return b.editing;
  }
}

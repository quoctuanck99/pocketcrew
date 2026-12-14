import path from "node:path";
import { type Api, GrammyError, InputFile, type RawApi } from "grammy";
import type { InlineKeyboardMarkup } from "grammy/types";
import type { Logger } from "../logger.js";
import { type Chunk, escapeHtml, renderChunks } from "./format.js";

/** Above this many chunks a reply is sent as a short preview plus a .md file. */
const MAX_INLINE_CHUNKS = 4;

export function isNotModified(err: unknown): boolean {
  return err instanceof GrammyError && /message is not modified/i.test(err.description);
}

function isParseError(err: unknown): boolean {
  return (
    err instanceof GrammyError &&
    /can't parse entities|unsupported start tag/i.test(err.description)
  );
}

/** Thin, failure-tolerant wrapper around the Bot API for the things we send. */
export class Messenger {
  private readonly typing = new Map<number, NodeJS.Timeout>();

  constructor(
    private readonly api: Api<RawApi>,
    private readonly log: Logger,
  ) {}

  /** Send one HTML message; falls back to plain text if Telegram rejects the markup. */
  async sendHtml(
    chatId: number,
    chunk: Chunk | string,
    replyMarkup?: InlineKeyboardMarkup,
  ): Promise<number> {
    const c: Chunk = typeof chunk === "string" ? { html: chunk, plain: chunk } : chunk;
    try {
      const m = await this.api.sendMessage(chatId, c.html, {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: replyMarkup,
      });
      return m.message_id;
    } catch (err) {
      if (!isParseError(err)) throw err;
      this.log.warn({ err }, "HTML rejected by Telegram, resending as plain text");
      const m = await this.api.sendMessage(chatId, c.plain.slice(0, 4096), {
        link_preview_options: { is_disabled: true },
        reply_markup: replyMarkup,
      });
      return m.message_id;
    }
  }

  async editHtml(
    chatId: number,
    messageId: number,
    html: string,
    replyMarkup?: InlineKeyboardMarkup,
  ): Promise<void> {
    try {
      await this.api.editMessageText(chatId, messageId, html, {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: replyMarkup,
      });
    } catch (err) {
      if (isNotModified(err)) return;
      throw err;
    }
  }

  /** Send Markdown, split into as many messages as needed (or attached as a file if huge). */
  async sendMarkdown(
    chatId: number,
    md: string,
    opts: { replyMarkup?: InlineKeyboardMarkup; fileName?: string } = {},
  ): Promise<void> {
    const chunks = renderChunks(md);
    if (chunks.length === 0) return;
    if (chunks.length > MAX_INLINE_CHUNKS) {
      await this.sendHtml(chatId, chunks[0]!);
      await this.api.sendDocument(
        chatId,
        new InputFile(Buffer.from(md, "utf8"), opts.fileName ?? "reply.md"),
        {
          caption: `Full text (${chunks.length} messages' worth)`,
          reply_markup: opts.replyMarkup,
        },
      );
      return;
    }
    for (const [i, c] of chunks.entries()) {
      await this.sendHtml(chatId, c, i === chunks.length - 1 ? opts.replyMarkup : undefined);
    }
  }

  async sendPlainNotice(chatId: number, text: string): Promise<void> {
    await this.sendHtml(chatId, escapeHtml(text));
  }

  async sendFile(chatId: number, filePath: string, caption?: string): Promise<void> {
    await this.api.sendDocument(chatId, new InputFile(filePath, path.basename(filePath)), {
      caption: caption?.slice(0, 1024),
    });
  }

  /** Keep a "typing…" indicator alive while busy (Telegram expires it after ~5s). */
  setTyping(chatId: number, on: boolean): void {
    const existing = this.typing.get(chatId);
    if (!on) {
      if (existing) clearInterval(existing);
      this.typing.delete(chatId);
      return;
    }
    if (existing) return;
    const ping = () =>
      this.api.sendChatAction(chatId, "typing").catch((err) => {
        this.log.debug({ err }, "sendChatAction failed");
      });
    void ping();
    const timer = setInterval(ping, 4500);
    timer.unref();
    this.typing.set(chatId, timer);
  }

  stopAllTyping(): void {
    for (const t of this.typing.values()) clearInterval(t);
    this.typing.clear();
  }
}

/**
 * Markdown (as written by Claude) → Telegram HTML, split into message-sized
 * chunks. Each chunk is rendered independently, so every chunk is well-formed
 * HTML on its own; code blocks that span chunks are closed and reopened.
 */

export const TELEGRAM_LIMIT = 4096;
/** Head-room under Telegram's limit. */
export const CHUNK_LIMIT = 3900;

export interface Chunk {
  html: string;
  /** The same content as plain text, used if Telegram rejects the HTML. */
  plain: string;
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, "&quot;");
}

type Block = { kind: "text"; lines: string[] } | { kind: "code"; lang: string; lines: string[] };

export function parseBlocks(md: string): Block[] {
  const blocks: Block[] = [];
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  let text: string[] = [];
  let code: { lang: string; lines: string[]; fence: string } | undefined;

  const flushText = () => {
    if (text.length) blocks.push({ kind: "text", lines: text });
    text = [];
  };

  for (const line of lines) {
    if (code) {
      if (line.trim().startsWith(code.fence) && line.trim().replace(/`|~/g, "") === "") {
        blocks.push({ kind: "code", lang: code.lang, lines: code.lines });
        code = undefined;
      } else {
        code.lines.push(line);
      }
      continue;
    }
    const open = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/.exec(line);
    if (open) {
      flushText();
      code = { fence: open[1]!, lang: open[2] ?? "", lines: [] };
      continue;
    }
    text.push(line);
  }
  if (code) blocks.push({ kind: "code", lang: code.lang, lines: code.lines }); // unterminated fence
  flushText();
  return blocks;
}

/** Render one line of Markdown text (no fences) as Telegram HTML. */
export function renderInline(line: string): string {
  const slots: string[] = [];
  const hold = (html: string) => `\uE000${slots.push(html) - 1}\uE000`;

  let s = line;
  // Inline code first: its content must not be formatted.
  s = s.replace(/(`+)([^`\n]+?)\1/g, (_, _t, code: string) =>
    hold(`<code>${escapeHtml(code)}</code>`),
  );
  // Links [text](url) — only http(s)/tg/mailto to keep Telegram happy.
  s = s.replace(
    /\[([^\]\n]+)\]\(((?:https?:\/\/|tg:\/\/|mailto:)[^\s)]+)\)/g,
    (_, text: string, url: string) => hold(`<a href="${escapeAttr(url)}">${escapeHtml(text)}</a>`),
  );
  s = escapeHtml(s);

  const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(s);
  if (heading) s = `**${heading[1]}**`;
  s = s.replace(/^(\s*)[-*+]\s+(?=\S)/, "$1• ");
  if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(s)) s = "──────────";

  s = s.replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, "<b>$1</b>");
  s = s.replace(/__(?=\S)([^\n]*?\S)__/g, "<b>$1</b>");
  s = s.replace(/~~(?=\S)([^\n]*?\S)~~/g, "<s>$1</s>");
  s = s.replace(/(^|[\s(])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?=$|[\s).,!?:;])/g, "$1<i>$2</i>");
  s = s.replace(/(^|[\s(])_(?=[^\s_])([^_\n]*?[^\s_])_(?=$|[\s).,!?:;])/g, "$1<i>$2</i>");

  return s.replace(/\uE000(\d+)\uE000/g, (_, i: string) => slots[Number(i)] ?? "");
}

/** Hard-split a string into pieces of at most `max` chars, preferring spaces. */
function hardSplit(s: string, max: number): string[] {
  const out: string[] = [];
  let rest = s;
  while (rest.length > max) {
    let cut = rest.lastIndexOf(" ", max);
    if (cut < max * 0.5) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  out.push(rest);
  return out;
}

interface Piece {
  html: string;
  plain: string;
}

function textPieces(lines: string[], limit: number): Piece[] {
  const pieces: Piece[] = [];
  for (const line of lines) {
    const html = renderInline(line);
    if (html.length <= limit) {
      pieces.push({ html, plain: line });
      continue;
    }
    // Escaping can grow text up to 5x; split the raw line small enough.
    for (const part of hardSplit(line, Math.floor(limit / 5))) {
      pieces.push({ html: renderInline(part), plain: part });
    }
  }
  return pieces;
}

function codePieces(lang: string, lines: string[], limit: number): Piece[] {
  const open = lang ? `<pre><code class="language-${escapeAttr(lang)}">` : "<pre>";
  const close = lang ? "</code></pre>" : "</pre>";
  const budget = limit - open.length - close.length;
  const pieces: Piece[] = [];
  let html: string[] = [];
  let plain: string[] = [];
  let size = 0;

  const flush = () => {
    if (!html.length) return;
    pieces.push({
      html: `${open}${html.join("\n")}${close}`,
      plain: `\`\`\`${lang}\n${plain.join("\n")}\n\`\`\``,
    });
    html = [];
    plain = [];
    size = 0;
  };

  const segments = lines.flatMap((l) =>
    escapeHtml(l).length > budget ? hardSplit(l, Math.floor(budget / 5)) : [l],
  );
  for (const line of segments) {
    const esc = escapeHtml(line);
    if (size + esc.length + 1 > budget) flush();
    html.push(esc);
    plain.push(line);
    size += esc.length + 1;
  }
  if (!pieces.length || html.length) flush();
  if (!pieces.length) pieces.push({ html: `${open} ${close}`, plain: "```\n```" });
  return pieces;
}

/** Convert Markdown to a list of Telegram-sized HTML chunks. */
export function renderChunks(md: string, limit = CHUNK_LIMIT): Chunk[] {
  const pieces: Piece[] = [];
  for (const b of parseBlocks(md)) {
    pieces.push(
      ...(b.kind === "text" ? textPieces(b.lines, limit) : codePieces(b.lang, b.lines, limit)),
    );
  }

  const chunks: Chunk[] = [];
  let html: string[] = [];
  let plain: string[] = [];
  let size = 0;
  const flush = () => {
    const h = html.join("\n").trim();
    if (h) chunks.push({ html: h, plain: plain.join("\n").trim() });
    html = [];
    plain = [];
    size = 0;
  };
  for (const p of pieces) {
    if (size + p.html.length + 1 > limit) flush();
    html.push(p.html);
    plain.push(p.plain);
    size += p.html.length + 1;
  }
  flush();
  return chunks;
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

export function truncateText(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

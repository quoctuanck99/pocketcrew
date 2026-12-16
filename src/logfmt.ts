const LEVELS: Record<number, string> = {
  10: "TRACE",
  20: "DEBUG",
  30: "INFO",
  40: "WARN",
  50: "ERROR",
  60: "FATAL",
};

export interface LogRecord {
  level: number;
  time?: number;
  msg?: string;
  [key: string]: unknown;
}

/** Parse one pino JSON log line; undefined for anything else. */
export function parseLogLine(line: string): LogRecord | undefined {
  if (!line.startsWith("{")) return undefined;
  try {
    const o = JSON.parse(line) as unknown;
    if (o && typeof o === "object" && typeof (o as LogRecord).level === "number") {
      return o as LogRecord;
    }
  } catch {
    // not JSON
  }
  return undefined;
}

/** Render a pino JSON line for humans: `2026-12-16 14:22:01 INFO  [mod] message {extra}`. */
export function formatLogLine(line: string): string {
  const rec = parseLogLine(line);
  if (!rec) return line;
  const { level, time, msg, mod, err, pid: _pid, hostname: _host, ...rest } = rec;
  const when = typeof time === "number" ? new Date(time).toLocaleString("sv-SE") : "";
  let out = `${when} ${(LEVELS[level] ?? String(level)).padEnd(5)} ${mod ? `[${mod}] ` : ""}${msg ?? ""}`;
  if (Object.keys(rest).length) out += ` ${JSON.stringify(rest)}`;
  if (err && typeof err === "object") {
    const e = err as { stack?: string; message?: string };
    out += `\n    ${(e.stack ?? e.message ?? JSON.stringify(err)).replace(/\n/g, "\n    ")}`;
  }
  return out.trimStart();
}

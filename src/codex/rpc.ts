import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

type Id = number | string;

export class RpcError extends Error {
  override name = "RpcError";
  constructor(
    readonly method: string,
    readonly code: number | undefined,
    message: string,
  ) {
    super(message);
  }
}

export interface RpcHandlers {
  /** A notification from the server (no id). */
  onNotification(method: string, params: unknown): void;
  /** A request from the server; resolve with its result or throw to reply with an error. */
  onRequest(method: string, params: unknown): Promise<unknown>;
  /** A line that isn't JSON-RPC (logged, otherwise ignored). */
  onNoise?(line: string): void;
}

/**
 * Minimal JSON-RPC 2.0 peer over newline-delimited JSON, as spoken by
 * `codex app-server` on stdio (which leaves out the "jsonrpc" field).
 */
export class RpcConnection {
  private nextId = 1;
  private readonly pending = new Map<
    Id,
    { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private closedError: Error | undefined;

  constructor(
    input: Readable,
    private readonly output: Writable,
    private readonly h: RpcHandlers,
  ) {
    const rl = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
    rl.on("line", (line) => this.onLine(line));
    output.on("error", (err) => this.close(err));
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.closedError) return Promise.reject(this.closedError);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.write(params === undefined ? { method } : { method, params });
  }

  /** Fail every outstanding request (e.g. the process exited). */
  close(err: Error = new Error("connection closed")): void {
    if (this.closedError) return;
    this.closedError = err;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  private write(msg: Record<string, unknown>): void {
    if (this.closedError) return;
    try {
      this.output.write(`${JSON.stringify(msg)}\n`);
    } catch (err) {
      this.close(err as Error);
    }
  }

  private onLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
      if (!msg || typeof msg !== "object") throw new Error("not an object");
    } catch {
      this.h.onNoise?.(trimmed);
      return;
    }
    const id = msg.id as Id | undefined;
    const method = typeof msg.method === "string" ? msg.method : undefined;

    if (method && id !== undefined) {
      this.h.onRequest(method, msg.params).then(
        (result) => this.write({ id, result: result ?? null }),
        (err: unknown) =>
          this.write({
            id,
            error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
          }),
      );
      return;
    }
    if (method) {
      this.h.onNotification(method, msg.params);
      return;
    }
    if (id === undefined) return;
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    if (msg.error) {
      const e = msg.error as { code?: number; message?: string };
      p.reject(new RpcError(p.method, e.code, e.message ?? JSON.stringify(e)));
    } else {
      p.resolve(msg.result);
    }
  }
}

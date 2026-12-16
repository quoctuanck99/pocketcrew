import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Engine } from "./agents/types.js";
import type { PermissionMode } from "./config.js";

export type SessionStatus = "idle" | "queued" | "running" | "closed";

export interface SessionRecord {
  /** Short human-friendly id, e.g. "s7". */
  id: string;
  name: string;
  chatId: number;
  cwd: string;
  /** Agent the session runs on. Absent in sessions created before Codex support: Claude Code. */
  engine?: Engine;
  /** Claude Code conversation id (UUID) used with --session-id / --resume. */
  claudeSessionId: string;
  /** Codex thread id, set once the first Codex turn has started the thread. */
  codexThreadId?: string;
  /** True once the first turn ran, i.e. the conversation exists and must be resumed. */
  started: boolean;
  status: SessionStatus;
  model?: string;
  permissionMode: PermissionMode;
  /** Tools the user chose to always allow for this session from Telegram. */
  alwaysAllowedTools: string[];
  createdAt: number;
  updatedAt: number;
  turns: number;
  totalCostUsd: number;
  lastPrompt?: string;
  lastResult?: string;
  lastError?: string;
}

export interface ChatRecord {
  chatId: number;
  /** Claude Code conversation id of this chat's orchestrator. */
  orchestratorSessionId: string;
  orchestratorStarted: boolean;
  /** Codex thread of this chat's orchestrator, when it runs on Codex. */
  orchestratorCodexThreadId?: string;
  /** Engine the user picked for this chat's lead agent (/engine); default from config. */
  orchestratorEngine?: Engine;
  /** Engine the user picked for this chat's new sessions (/engine); default from config. */
  workerEngine?: Engine;
  /** When set, plain messages go straight to this worker session. */
  attachedSessionId?: string;
}

interface StateFile {
  version: 1;
  nextSessionNumber: number;
  sessions: Record<string, SessionRecord>;
  chats: Record<string, ChatRecord>;
}

export function engineOf(s: Pick<SessionRecord, "engine">): Engine {
  return s.engine ?? "claude";
}

const EMPTY: StateFile = { version: 1, nextSessionNumber: 1, sessions: {}, chats: {} };

/**
 * Tiny persistent store: one JSON file, written atomically (write temp + rename)
 * on every mutation. The data set is small (tens of sessions), so simplicity and
 * crash-safety win over a database here.
 */
export class Store {
  private state: StateFile;
  private readonly file: string;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = path.join(dataDir, "state.json");
    this.state = this.load();
  }

  private load(): StateFile {
    if (!existsSync(this.file)) return structuredClone(EMPTY);
    const raw = readFileSync(this.file, "utf8");
    try {
      const parsed = JSON.parse(raw) as StateFile;
      if (parsed.version !== 1) throw new Error(`unsupported state version ${parsed.version}`);
      return { ...structuredClone(EMPTY), ...parsed };
    } catch (err) {
      // Keep the unreadable file for inspection instead of silently discarding it.
      const backup = `${this.file}.corrupt-${Date.now()}`;
      renameSync(this.file, backup);
      throw new Error(`State file ${this.file} is unreadable (moved to ${backup}): ${String(err)}`);
    }
  }

  private persist(): void {
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  // ---- sessions ----

  allocateSessionId(): string {
    const id = `s${this.state.nextSessionNumber++}`;
    this.persist();
    return id;
  }

  getSession(id: string): SessionRecord | undefined {
    return this.state.sessions[id];
  }

  listSessions(filter?: { chatId?: number; includeClosed?: boolean }): SessionRecord[] {
    return Object.values(this.state.sessions)
      .filter((s) => filter?.chatId === undefined || s.chatId === filter.chatId)
      .filter((s) => filter?.includeClosed || s.status !== "closed")
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  putSession(rec: SessionRecord): SessionRecord {
    this.state.sessions[rec.id] = rec;
    this.persist();
    return rec;
  }

  updateSession(id: string, patch: Partial<Omit<SessionRecord, "id">>): SessionRecord {
    const cur = this.state.sessions[id];
    if (!cur) throw new Error(`Unknown session ${id}`);
    const next = { ...cur, ...patch, updatedAt: Date.now() };
    this.state.sessions[id] = next;
    this.persist();
    return next;
  }

  // ---- chats ----

  getChat(chatId: number): ChatRecord | undefined {
    return this.state.chats[String(chatId)];
  }

  putChat(rec: ChatRecord): ChatRecord {
    this.state.chats[String(rec.chatId)] = rec;
    this.persist();
    return rec;
  }

  updateChat(chatId: number, patch: Partial<Omit<ChatRecord, "chatId">>): ChatRecord {
    const cur = this.state.chats[String(chatId)];
    if (!cur) throw new Error(`Unknown chat ${chatId}`);
    const next = { ...cur, ...patch };
    this.state.chats[String(chatId)] = next;
    this.persist();
    return next;
  }
}

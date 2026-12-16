import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ENGINE_LABEL, ENGINES, type Engine } from "../agents/types.js";
import type { Logger } from "../logger.js";
import type { McpEndpoint, SessionManager } from "../sessions/manager.js";
import { engineOf, type SessionRecord } from "../store.js";
import { VERSION } from "../version.js";
import type { Workspace } from "../workspace.js";

type Role = "orchestrator" | "worker";

export interface FileSender {
  sendFile(chatId: number, filePath: string, caption?: string): Promise<void>;
}

export interface PocketcrewMcpDeps {
  logger: Logger;
  manager: SessionManager;
  workspace: Workspace;
  /** Engines workers can run on (found at startup). */
  engines: ReadonlySet<Engine>;
  /** Engine for new sessions when the orchestrator doesn't pick one. */
  defaultEngine: Engine;
  files: FileSender;
  /** Extra directories send_file may read from (data dir, temp dir). */
  extraFileRoots: string[];
  /** Private directory (0700) for the per-endpoint MCP config files. */
  configDir: string;
}

const TELEGRAM_MAX_UPLOAD = 50 * 1024 * 1024;
const MAX_RESULT_CHARS = 12_000;

const ok = (data: unknown): CallToolResult => ({
  content: [
    { type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) },
  ],
});
const fail = (message: string): CallToolResult => ({
  isError: true,
  content: [{ type: "text", text: message }],
});

function truncate(s: string | undefined, max: number): string | undefined {
  if (s === undefined || s.length <= max) return s;
  return `${s.slice(0, max)}\n…[truncated ${s.length - max} chars]`;
}

function sessionSummary(s: SessionRecord, queueLength: number) {
  return {
    id: s.id,
    name: s.name,
    cwd: s.cwd,
    engine: engineOf(s),
    status: s.status,
    queued_messages: queueLength,
    turns: s.turns,
    last_prompt: truncate(s.lastPrompt, 300),
    last_result_preview: truncate(s.lastResult, 300),
    last_error: truncate(s.lastError, 500),
    updated_at: new Date(s.updatedAt).toISOString(),
  };
}

/**
 * Local MCP server (Streamable HTTP, stateless) through which the agent
 * processes talk back to pocketcrew:
 *   /mcp/orchestrator/<chatId>  → session-management tools for the orchestrator
 *   /mcp/worker/<sessionId>     → permission prompts + send_file for workers
 * Bound to 127.0.0.1 and protected by a random bearer token.
 */
export class PocketcrewMcpServer {
  private server: Server | undefined;
  private port = 0;
  /** Per-run secret; each endpoint gets its own token derived from it. */
  private readonly secret = randomBytes(32);
  private readonly log: Logger;

  constructor(private readonly d: PocketcrewMcpDeps) {
    this.log = d.logger.child({ mod: "mcp" });
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        this.log.error({ err }, "MCP request failed");
        if (!res.headersSent) res.writeHead(500).end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", () => resolve());
    });
    this.port = (this.server.address() as AddressInfo).port;
    this.log.info({ port: this.port }, "MCP server listening");
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
  }

  endpoint(role: Role, contextId: string | number): McpEndpoint {
    const id = String(contextId);
    const token = this.tokenFor(role, id);
    return {
      url: `http://127.0.0.1:${this.port}/mcp/${role}/${encodeURIComponent(id)}`,
      token,
      headers: { Authorization: `Bearer ${token}` },
    };
  }

  /**
   * Write the --mcp-config for an endpoint to a 0600 file and return its path.
   * Passing it as a file keeps the token out of the process list.
   */
  configFile(role: Role, contextId: string | number): string {
    const ep = this.endpoint(role, contextId);
    mkdirSync(this.d.configDir, { recursive: true, mode: 0o700 });
    const safe = String(contextId).replace(/[^\w-]/g, "_");
    const file = path.join(this.d.configDir, `${role}-${safe}.json`);
    const config = {
      mcpServers: { pocketcrew: { type: "http", url: ep.url, headers: ep.headers } },
    };
    writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
    return file;
  }

  /** A token is only valid for its own role and context (chat or session). */
  private tokenFor(role: Role, id: string): string {
    return createHmac("sha256", this.secret).update(`${role}:${id}`).digest("base64url");
  }

  private authorized(req: IncomingMessage, role: Role, id: string): boolean {
    const header = req.headers.authorization ?? "";
    const expected = Buffer.from(`Bearer ${this.tokenFor(role, id)}`);
    const got = Buffer.from(header);
    return got.length === expected.length && timingSafeEqual(got, expected);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const match = /^\/mcp\/(orchestrator|worker)\/([^/?]+)/.exec(req.url ?? "");
    const role = match?.[1] as Role | undefined;
    let contextId = "";
    try {
      contextId = decodeURIComponent(match?.[2] ?? "");
    } catch {
      // malformed escape → unauthorized below
    }
    if (!role || !contextId || !this.authorized(req, role, contextId)) {
      res.writeHead(401).end();
      return;
    }
    if (req.method !== "POST") {
      // Stateless server: no standalone SSE stream, no session deletion.
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }

    const server = new McpServer({ name: "pocketcrew", version: VERSION });
    if (role === "orchestrator") {
      const chatId = Number(contextId);
      if (!Number.isSafeInteger(chatId)) {
        res.writeHead(400).end();
        return;
      }
      this.registerOrchestratorTools(server, chatId);
    } else {
      const session = this.d.manager.get(contextId);
      if (!session) {
        res.writeHead(404).end();
        return;
      }
      this.registerWorkerTools(server, session.id);
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  }

  // ------------------------------------------------------------------ orchestrator

  private registerOrchestratorTools(server: McpServer, chatId: number): void {
    const { manager, workspace, engines, defaultEngine } = this.d;
    const engineList = ENGINES.filter((e) => engines.has(e));
    const own = (id: string): SessionRecord => {
      const s = manager.find(chatId, id);
      if (!s) throw new Error(`No open session "${id}". Call list_sessions to see what exists.`);
      return s;
    };
    const guard =
      <A>(fn: (args: A) => CallToolResult | Promise<CallToolResult>) =>
      async (args: A): Promise<CallToolResult> => {
        try {
          return await fn(args);
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err));
        }
      };

    server.registerTool(
      "list_workspace",
      {
        description:
          "List sub-directories of a directory inside the allowed workspace roots. Without a path, lists the workspace roots themselves. Use it to find the project a task belongs to.",
        inputSchema: {
          path: z.string().optional().describe("Absolute path, or relative to the first root"),
        },
      },
      guard(({ path: p }) => ok(workspace.listDirs(p))),
    );

    server.registerTool(
      "list_sessions",
      {
        description:
          "List this chat's open worker sessions with their status (idle, queued, running) and a preview of their last result.",
        inputSchema: {},
      },
      guard(() =>
        ok(manager.list(chatId).map((s) => sessionSummary(s, manager.queueLength(s.id)))),
      ),
    );

    server.registerTool(
      "create_session",
      {
        description:
          "Create a new worker session (a coding agent) in a project directory and start it on a task. Returns immediately; the session works in the background and you are notified with its result when it finishes.",
        inputSchema: {
          name: z.string().min(1).max(60).describe("Short label, e.g. 'api-auth-fix'"),
          cwd: z
            .string()
            .min(1)
            .describe("Project directory (absolute, or relative to the first workspace root)"),
          task: z
            .string()
            .min(1)
            .describe(
              "Complete, self-contained instructions for the session. It cannot see this chat.",
            ),
          create_dir: z
            .boolean()
            .optional()
            .describe("Create the directory if it does not exist (for new projects)"),
          ...(engineList.length > 1
            ? {
                engine: z
                  .enum(engineList as [Engine, ...Engine[]])
                  .optional()
                  .describe(
                    `Coding agent to run the session on: ${engineList.map((e) => `'${e}' (${ENGINE_LABEL[e]})`).join(", ")}. Default '${defaultEngine}'. Use another only when the user asks for it.`,
                  ),
              }
            : {}),
          model: z
            .string()
            .optional()
            .describe(
              "Optional model override for the session's agent, e.g. 'sonnet' for Claude Code. Leave empty unless the user asks.",
            ),
        },
      },
      guard(({ name, cwd, task, create_dir, model, engine }) => {
        const s = manager.create({
          chatId,
          name,
          cwd,
          createDir: create_dir,
          engine: engine as Engine | undefined,
          model,
        });
        const position = manager.send(s.id, task, "orchestrator");
        return ok({
          session_id: s.id,
          cwd: s.cwd,
          engine: engineOf(s),
          status: position === 0 ? "started" : `queued (position ${position})`,
        });
      }),
    );

    server.registerTool(
      "send_to_session",
      {
        description:
          "Send a follow-up message or new task to an existing session. It keeps its full conversation history. Messages are queued if the session is busy. Returns immediately; you are notified with the result.",
        inputSchema: {
          session_id: z.string().min(1).describe("Session id (e.g. 's3') or its name"),
          message: z.string().min(1),
        },
      },
      guard(({ session_id, message }) => {
        const s = own(session_id);
        const position = manager.send(s.id, message, "orchestrator");
        return ok({
          session_id: s.id,
          status: position === 0 ? "started" : `queued behind ${position} turn(s)`,
        });
      }),
    );

    server.registerTool(
      "get_session",
      {
        description:
          "Detailed state of a session: status, recent tool activity of the current/last turn, and its full last result or error.",
        inputSchema: { session_id: z.string().min(1) },
      },
      guard(({ session_id }) => {
        const s = own(session_id);
        return ok({
          ...sessionSummary(s, manager.queueLength(s.id)),
          recent_activity: manager.recentActivity(s.id),
          last_result: truncate(s.lastResult, MAX_RESULT_CHARS),
          last_error: truncate(s.lastError, 2000),
        });
      }),
    );

    server.registerTool(
      "stop_session",
      {
        description:
          "Interrupt a session's running turn and drop its queued messages. The session and its history are kept and it can be given new messages.",
        inputSchema: { session_id: z.string().min(1) },
      },
      guard(({ session_id }) => {
        const s = own(session_id);
        return ok({ session_id: s.id, ...manager.stop(s.id) });
      }),
    );

    server.registerTool(
      "close_session",
      {
        description:
          "Close a session for good (stops it if running). Use when its work is finished and it won't be needed again.",
        inputSchema: { session_id: z.string().min(1) },
      },
      guard(({ session_id }) => {
        const s = own(session_id);
        manager.close(s.id);
        return ok({ session_id: s.id, status: "closed" });
      }),
    );

    this.registerSendFile(server, chatId);
  }

  // ------------------------------------------------------------------ worker

  private registerWorkerTools(server: McpServer, sessionId: string): void {
    const { manager } = this.d;
    const session = manager.get(sessionId);
    if (session) this.registerSendFile(server, session.chatId);
    // Only Claude Code calls `approve` (as its --permission-prompt-tool). Codex
    // asks through its own protocol, and must not be able to raise prompts itself.
    if (!session || engineOf(session) !== "claude") return;

    // Wire format of Claude Code's --permission-prompt-tool: input {tool_name, input},
    // output a JSON text {behavior:"allow", updatedInput} | {behavior:"deny", message}.
    server.registerTool(
      "approve",
      {
        description: "Permission prompt handler (called by Claude Code, not by the model).",
        inputSchema: {
          tool_name: z.string(),
          input: z.record(z.string(), z.unknown()),
          tool_use_id: z.string().optional(),
        },
      },
      async ({ tool_name, input }) => {
        const d = await manager.requestPermission(sessionId, tool_name, input);
        return d.allow
          ? ok({ behavior: "allow", updatedInput: input })
          : ok({ behavior: "deny", message: d.message });
      },
    );
  }

  // ------------------------------------------------------------------ shared

  private registerSendFile(server: McpServer, chatId: number): void {
    server.registerTool(
      "send_file",
      {
        description:
          "Send a file from this machine to the user's Telegram chat (max 50 MB). The file must be inside a workspace root or the system temp directory.",
        inputSchema: {
          path: z.string().describe("Absolute path of the file"),
          caption: z.string().max(1000).optional(),
        },
      },
      async ({ path: p, caption }) => {
        try {
          const file = this.resolveSendable(p);
          await this.d.files.sendFile(chatId, file, caption);
          return ok(`Sent ${path.basename(file)} to the user.`);
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err));
        }
      },
    );
  }

  private resolveSendable(p: string): string {
    let file: string;
    try {
      file = this.d.workspace.resolve(p);
    } catch {
      const abs = path.resolve(p);
      if (!existsSync(abs)) throw new Error(`${abs} does not exist`);
      file = realpathSync(abs);
      const roots = [...this.d.extraFileRoots, tmpdir(), "/tmp"]
        .filter((r) => existsSync(r))
        .map((r) => realpathSync(r));
      if (!roots.some((r) => file.startsWith(`${r}${path.sep}`))) {
        throw new Error(`${abs} is outside the workspace roots and the temp directory`);
      }
    }
    if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`${file} is not a file`);
    const size = statSync(file).size;
    if (size > TELEGRAM_MAX_UPLOAD) {
      throw new Error(
        `${file} is ${(size / 1e6).toFixed(1)} MB; Telegram bots can send at most 50 MB`,
      );
    }
    return file;
  }
}

import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApprovalBroker, type ApprovalUi } from "../src/approvals.js";
import { PocketcrewMcpServer } from "../src/mcp/server.js";
import { SessionManager } from "../src/sessions/manager.js";
import { Store } from "../src/store.js";
import { Workspace } from "../src/workspace.js";
import { silentLogger, tempDir, testConfig, waitFor } from "./helpers.js";

type TextResult = { content: Array<{ type: string; text: string }>; isError?: boolean };

describe("PocketcrewMcpServer", () => {
  let t: ReturnType<typeof tempDir>;
  let server: PocketcrewMcpServer;
  let mgr: SessionManager;
  let approvals: ApprovalBroker;
  let sent: Array<{ chatId: number; file: string }>;
  let answer: "allow" | "deny" | "always" | "window";
  let root: string;

  beforeEach(async () => {
    t = tempDir();
    root = path.join(t.dir, "ws");
    mkdirSync(path.join(root, "proj"), { recursive: true });
    const config = testConfig({ dataDir: path.join(t.dir, "data"), workspaceRoots: [root] });
    const store = new Store(config.dataDir);
    const workspace = new Workspace(config.workspaceRoots);
    approvals = new ApprovalBroker(5000, silentLogger);
    answer = "allow";
    const ui: ApprovalUi = {
      show: async (req) => void setTimeout(() => approvals.answer(req.id, answer), 10),
      settle: async () => {},
    };
    approvals.setUi(ui);
    sent = [];
    mgr = new SessionManager({
      config,
      store,
      workspace,
      logger: silentLogger,
      childEnv: process.env,
      approvals,
      engines: new Set(["claude", "codex"] as const),
      workerMcp: (id) => server.configFile("worker", id),
      workerMcpEndpoint: (id) => server.endpoint("worker", id),
      sharedDirs: () => [],
    });
    server = new PocketcrewMcpServer({
      logger: silentLogger,
      manager: mgr,
      workspace,
      engines: new Set(["claude"] as const),
      defaultEngine: "claude",
      files: { sendFile: async (chatId, file) => void sent.push({ chatId, file }) },
      extraFileRoots: [config.dataDir],
      configDir: path.join(config.dataDir, "mcp"),
    });
    await server.start();
  });

  afterEach(async () => {
    await mgr.shutdown();
    await server.stop();
    t.cleanup();
  });

  async function connect(role: "orchestrator" | "worker", id: string | number) {
    const ep = server.endpoint(role, id);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(ep.url), { requestInit: { headers: ep.headers } }),
    );
    return client;
  }

  const call = async (c: Client, name: string, args: Record<string, unknown> = {}) =>
    (await c.callTool({ name, arguments: args })) as TextResult;
  const json = (r: TextResult) => JSON.parse(r.content[0]!.text) as Record<string, unknown>;

  it("rejects requests without the bearer token", async () => {
    const res = await fetch(server.endpoint("orchestrator", 1).url, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
  });

  it("binds tokens to their own endpoint", async () => {
    const s = mgr.create({ chatId: 1, name: "w", cwd: "proj" });
    const worker = server.endpoint("worker", s.id);
    const orch = server.endpoint("orchestrator", 1);
    const res = await fetch(orch.url, {
      method: "POST",
      headers: { ...worker.headers, "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(401);
  });

  it("writes MCP configs to private files", () => {
    const file = server.configFile("orchestrator", 1);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    expect(cfg.mcpServers.pocketcrew.url).toBe(server.endpoint("orchestrator", 1).url);
  });

  it("exposes role-specific tools", async () => {
    const orch = await connect("orchestrator", 1);
    const names = (await orch.listTools()).tools.map((x) => x.name).sort();
    expect(names).toEqual([
      "close_session",
      "create_session",
      "get_session",
      "list_sessions",
      "list_workspace",
      "send_file",
      "send_to_session",
      "stop_session",
    ]);
    const s = mgr.create({ chatId: 1, name: "w", cwd: "proj" });
    const worker = await connect("worker", s.id);
    expect((await worker.listTools()).tools.map((x) => x.name).sort()).toEqual([
      "approve",
      "send_file",
    ]);
  });

  it("doesn't let Codex workers raise permission prompts themselves", async () => {
    const s = mgr.create({ chatId: 1, name: "cx", cwd: "proj", engine: "codex" });
    const worker = await connect("worker", s.id);
    expect((await worker.listTools()).tools.map((x) => x.name)).toEqual(["send_file"]);
  });

  it("lets the orchestrator create and inspect sessions", async () => {
    const orch = await connect("orchestrator", 1);
    const created = json(
      await call(orch, "create_session", { name: "api", cwd: "proj", task: "do it" }),
    );
    expect(created).toMatchObject({ session_id: "s1", status: "started" });
    await waitFor(() => mgr.get("s1")?.lastResult);
    const info = json(await call(orch, "get_session", { session_id: "api" }));
    expect(info).toMatchObject({ id: "s1", last_result: "echo: do it", status: "idle" });
    const list = JSON.parse((await call(orch, "list_sessions")).content[0]!.text) as unknown[];
    expect(list).toHaveLength(1);
  });

  it("returns tool errors instead of failing the call", async () => {
    const orch = await connect("orchestrator", 1);
    const r = await call(orch, "create_session", { name: "x", cwd: "/etc", task: "t" });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/outside the allowed workspace/);
    const r2 = await call(orch, "get_session", { session_id: "s99" });
    expect(r2.isError).toBe(true);
  });

  it("scopes sessions to their chat", async () => {
    mgr.create({ chatId: 2, name: "other", cwd: "proj" });
    const orch = await connect("orchestrator", 1);
    expect((await call(orch, "get_session", { session_id: "s1" })).isError).toBe(true);
  });

  it("answers permission prompts via the broker", async () => {
    const s = mgr.create({ chatId: 1, name: "w", cwd: "proj" });
    const worker = await connect("worker", s.id);
    const input = { command: "npm test" };

    answer = "allow";
    expect(json(await call(worker, "approve", { tool_name: "Bash", input }))).toEqual({
      behavior: "allow",
      updatedInput: input,
    });

    answer = "deny";
    expect(json(await call(worker, "approve", { tool_name: "Bash", input }))).toMatchObject({
      behavior: "deny",
    });

    answer = "always";
    await call(worker, "approve", { tool_name: "Bash", input });
    expect(mgr.get(s.id)!.alwaysAllowedTools).toEqual(["Bash(npm test)"]);
    answer = "deny"; // covered by the rule now, so the broker is not asked
    expect(json(await call(worker, "approve", { tool_name: "Bash", input }))).toMatchObject({
      behavior: "allow",
    });
  });

  it("'allow everything for 10 min' covers the session's later calls only", async () => {
    const s1 = mgr.create({ chatId: 1, name: "a", cwd: "proj" });
    const s2 = mgr.create({ chatId: 1, name: "b", cwd: "proj" });
    const w1 = await connect("worker", s1.id);
    const w2 = await connect("worker", s2.id);
    answer = "window";
    expect(
      json(await call(w1, "approve", { tool_name: "WebFetch", input: { url: "x" } })),
    ).toMatchObject({
      behavior: "allow",
    });
    answer = "deny";
    expect(
      json(await call(w1, "approve", { tool_name: "Bash", input: { command: "rm x" } })),
    ).toMatchObject({
      behavior: "allow",
    });
    expect(
      json(await call(w2, "approve", { tool_name: "Bash", input: { command: "rm x" } })),
    ).toMatchObject({
      behavior: "deny",
    });
  });

  it("send_file only sends files from allowed places", async () => {
    const orch = await connect("orchestrator", 1);
    const file = path.join(root, "proj", "report.txt");
    writeFileSync(file, "hi");
    expect((await call(orch, "send_file", { path: file })).isError).toBeFalsy();
    expect(sent).toHaveLength(1);
    expect((await call(orch, "send_file", { path: "/etc/hosts" })).isError).toBe(true);
    expect((await call(orch, "send_file", { path: path.join(root, "proj") })).isError).toBe(true);
  });
});

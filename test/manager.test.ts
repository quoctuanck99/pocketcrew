import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TurnResult } from "../src/agents/types.js";
import { ApprovalBroker } from "../src/approvals.js";
import { SessionManager, type TurnOrigin } from "../src/sessions/manager.js";
import { Store } from "../src/store.js";
import { Workspace, WorkspaceError } from "../src/workspace.js";
import { silentLogger, tempDir, testConfig, waitFor } from "./helpers.js";

describe("SessionManager", () => {
  let t: ReturnType<typeof tempDir>;
  let store: Store;
  let mgr: SessionManager;
  let ends: Array<{ id: string; r: TurnResult; origin: TurnOrigin }>;
  let root: string;

  function make(max = 2) {
    const config = testConfig({
      dataDir: path.join(t.dir, "data"),
      workspaceRoots: [root],
      maxConcurrentTurns: max,
    });
    store = new Store(config.dataDir);
    mgr = new SessionManager({
      config,
      store,
      workspace: new Workspace(config.workspaceRoots),
      logger: silentLogger,
      childEnv: process.env,
      approvals: new ApprovalBroker(1000, silentLogger),
      engines: new Set(["claude", "codex"] as const),
      workerMcp: () => '{"mcpServers":{}}',
      workerMcpEndpoint: () => ({ url: "http://127.0.0.1:9/mcp", token: "t", headers: {} }),
      sharedDirs: () => [],
    });
    ends = [];
    mgr.on("turnEnd", (s, r, _p, origin) => ends.push({ id: s.id, r, origin }));
  }

  beforeEach(() => {
    t = tempDir();
    root = path.join(t.dir, "ws");
    mkdirSync(path.join(root, "proj"), { recursive: true });
    make();
  });
  afterEach(async () => {
    await mgr.shutdown();
    t.cleanup();
  });

  it("creates sessions inside the workspace only", () => {
    const s = mgr.create({ chatId: 1, name: "p", cwd: "proj" });
    expect(s.id).toBe("s1");
    expect(s.cwd).toMatch(/ws\/proj$/);
    expect(() => mgr.create({ chatId: 1, name: "x", cwd: "/etc" })).toThrow(WorkspaceError);
  });

  it("runs turns in order, starting then resuming the conversation", async () => {
    const s = mgr.create({ chatId: 1, name: "p", cwd: "proj" });
    mgr.send(s.id, "first", "orchestrator");
    mgr.send(s.id, "second", "user");
    await waitFor(() => ends.length === 2);
    expect(ends.map((e) => e.r.text)).toEqual(["echo: first", "echo: second"]);
    expect(ends.map((e) => e.origin)).toEqual(["orchestrator", "user"]);
    const rec = store.getSession(s.id)!;
    expect(rec).toMatchObject({
      started: true,
      status: "idle",
      turns: 2,
      lastResult: "echo: second",
    });
    expect(rec.totalCostUsd).toBeCloseTo(0.1);
  });

  it("passes --resume after the first turn", async () => {
    const s = mgr.create({ chatId: 1, name: "p", cwd: "proj" });
    mgr.send(s.id, "args", "user");
    await waitFor(() => ends.length === 1);
    mgr.send(s.id, "args", "user");
    await waitFor(() => ends.length === 2);
    const first = JSON.parse(ends[0]!.r.text) as string[];
    const second = JSON.parse(ends[1]!.r.text) as string[];
    expect(first).toContain("--session-id");
    expect(second).toContain("--resume");
    expect(second).toContain(s.claudeSessionId);
    expect(second).toContain("mcp__pocketcrew__approve");
  });

  it("enforces the global concurrency limit", async () => {
    make(1);
    const a = mgr.create({ chatId: 1, name: "a", cwd: "proj" });
    const b = mgr.create({ chatId: 1, name: "b", cwd: "proj" });
    const queued: string[] = [];
    mgr.on("queued", (s) => queued.push(s.id));
    mgr.send(a.id, "wait", "user");
    mgr.send(b.id, "wait", "user");
    await waitFor(() => ends.length === 2);
    expect(queued).toEqual([b.id]);
  });

  it("stopping a session that waits for a slot ends its turn", async () => {
    make(1);
    const a = mgr.create({ chatId: 1, name: "a", cwd: "proj" });
    const b = mgr.create({ chatId: 1, name: "b", cwd: "proj" });
    mgr.send(a.id, "hang", "user");
    await waitFor(() => store.getSession(a.id)?.status === "running");
    mgr.send(b.id, "waiting", "user");
    await waitFor(() => store.getSession(b.id)?.status === "queued");
    expect(mgr.stop(b.id).stopped).toBe(true);
    await waitFor(() => ends.find((e) => e.id === b.id));
    expect(ends.find((e) => e.id === b.id)!.r.subtype).toBe("aborted");
    expect(store.getSession(b.id)!.status).toBe("idle");
    mgr.stop(a.id);
  });

  it("closing a session that waits for a slot keeps it closed", async () => {
    make(1);
    const a = mgr.create({ chatId: 1, name: "a", cwd: "proj" });
    const b = mgr.create({ chatId: 1, name: "b", cwd: "proj" });
    mgr.send(a.id, "hang", "user");
    await waitFor(() => store.getSession(a.id)?.status === "running");
    mgr.send(b.id, "waiting", "user");
    await waitFor(() => store.getSession(b.id)?.status === "queued");
    mgr.close(b.id);
    await waitFor(() => ends.find((e) => e.id === b.id));
    expect(store.getSession(b.id)!.status).toBe("closed");
    expect(mgr.list(1).map((s) => s.id)).toEqual([a.id]);
    mgr.stop(a.id);
  });

  it("refuses new work after shutdown", async () => {
    const s = mgr.create({ chatId: 1, name: "p", cwd: "proj" });
    await mgr.shutdown();
    expect(() => mgr.send(s.id, "x", "user")).toThrow(/shutting down/);
  });

  it("stop aborts the running turn and drops the queue", async () => {
    const s = mgr.create({ chatId: 1, name: "p", cwd: "proj" });
    mgr.send(s.id, "hang", "user");
    mgr.send(s.id, "never runs", "user");
    await waitFor(() => store.getSession(s.id)?.status === "running");
    expect(mgr.stop(s.id)).toEqual({ stopped: true, dropped: 1 });
    await waitFor(() => ends.length === 1);
    expect(ends[0]!.r.subtype).toBe("aborted");
    await new Promise((r) => setTimeout(r, 200));
    expect(ends).toHaveLength(1);
    expect(store.getSession(s.id)!.status).toBe("idle");
  });

  it("recovers from a lost conversation by starting a new one", async () => {
    const s = mgr.create({ chatId: 1, name: "p", cwd: "proj" });
    store.updateSession(s.id, { started: true });
    mgr.send(s.id, "missing history", "user");
    await waitFor(() => ends.length === 1);
    expect(ends[0]!.r.ok).toBe(true);
    expect(store.getSession(s.id)!.claudeSessionId).not.toBe(s.claudeSessionId);
  });

  it("finds sessions by id or name and refuses closed ones", () => {
    const s = mgr.create({ chatId: 1, name: "api-fix", cwd: "proj" });
    expect(mgr.find(1, "s1")?.id).toBe(s.id);
    expect(mgr.find(1, "1")?.id).toBe(s.id);
    expect(mgr.find(1, "API-FIX")?.id).toBe(s.id);
    expect(mgr.find(2, "s1")).toBeUndefined();
    expect(mgr.find(1, "")).toBeUndefined();
    expect(mgr.find(1, "api")).toBeUndefined();
    expect(mgr.find(1, "api", { prefix: true })?.id).toBe(s.id);
    mgr.close(s.id);
    expect(mgr.find(1, "s1")).toBeUndefined();
    expect(() => mgr.send(s.id, "x", "user")).toThrow(/closed/);
  });

  it("marks in-flight sessions interrupted after a restart", () => {
    const s = mgr.create({ chatId: 1, name: "p", cwd: "proj" });
    store.updateSession(s.id, { status: "running" });
    make();
    expect(store.getSession(s.id)).toMatchObject({ status: "idle" });
    expect(store.getSession(s.id)!.lastError).toMatch(/Interrupted/);
  });
});

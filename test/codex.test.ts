import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type Activity, isMissingConversation } from "../src/agents/types.js";
import { ApprovalBroker, alwaysRuleFor } from "../src/approvals.js";
import {
  commandApprovalAsk,
  fileChangeAsk,
  finalAnswer,
  itemActivity,
  unwrapShell,
} from "../src/codex/items.js";
import { buildArgs, CodexTurn, type CodexTurnOptions, readableError } from "../src/codex/turn.js";
import { codexPolicy, SessionManager } from "../src/sessions/manager.js";
import { Store } from "../src/store.js";
import { Workspace } from "../src/workspace.js";
import { FAKE_CODEX, silentLogger, tempDir, testConfig, waitFor } from "./helpers.js";

function turn(prompt: string, extra: Partial<CodexTurnOptions> = {}) {
  const activities: Activity[] = [];
  const t = new CodexTurn({
    bin: FAKE_CODEX,
    cwd: process.cwd(),
    prompt,
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
    timeoutMs: 10_000,
    env: process.env,
    logger: silentLogger,
    onActivity: (a) => activities.push(a),
    ...extra,
  });
  return { t, activities };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("codex items", () => {
  it("unwraps the shell Codex runs commands in", () => {
    expect(unwrapShell("/bin/zsh -lc ls")).toBe("ls");
    expect(unwrapShell("/bin/bash -lc 'echo it'\\''s'")).toBe("echo it's");
    expect(unwrapShell('bash -c "npm test"')).toBe("npm test");
    expect(unwrapShell("git status")).toBe("git status");
  });

  it("turns items into progress activities", () => {
    const cwd = "/p";
    expect(
      itemActivity(
        { type: "commandExecution", command: "/bin/zsh -lc 'npm test'" },
        "started",
        cwd,
      ),
    ).toMatchObject({ kind: "tool", name: "Bash", summary: "$ npm test" });
    expect(
      itemActivity(
        { type: "fileChange", changes: [{ path: "/p/src/a.ts" }, { path: "/x/b.ts" }] },
        "started",
        cwd,
      ),
    ).toMatchObject({ name: "Edit", summary: "Edit src/a.ts, /x/b.ts" });
    expect(
      itemActivity(
        { type: "mcpToolCall", server: "pocketcrew", tool: "send_file" },
        "started",
        cwd,
      ),
    ).toMatchObject({ name: "mcp__pocketcrew__send_file", summary: "pocketcrew.send_file" });
    expect(itemActivity({ type: "agentMessage", text: "hi" }, "completed", cwd)).toEqual({
      kind: "text",
      text: "hi",
    });
    expect(itemActivity({ type: "reasoning" }, "started", cwd)).toBeUndefined();
  });

  it("picks the final answer", () => {
    expect(
      finalAnswer([
        { type: "agentMessage", text: "working", phase: "commentary" },
        { type: "agentMessage", text: "done", phase: "final_answer" },
        { type: "agentMessage", text: "after", phase: "commentary" },
      ]),
    ).toBe("done");
    expect(finalAnswer([{ type: "agentMessage", text: "only", phase: null }])).toBe("only");
    expect(finalAnswer([])).toBe("");
  });

  it("maps approval requests onto pocketcrew's tool names", () => {
    expect(
      commandApprovalAsk({ command: "/bin/zsh -lc 'npm i'", cwd: "/p", reason: "deps" }),
    ).toEqual({
      toolName: "Bash",
      input: { command: "npm i", cwd: "/p", description: "deps" },
    });
    const net = commandApprovalAsk({
      command: "curl x",
      networkApprovalContext: { host: "example.com", protocol: "https" },
    });
    expect(net.toolName).toBe("Network");
    expect(alwaysRuleFor(net.toolName, net.input)).toBe("Network(example.com)");
    // "Always" stays specific for Codex's out-of-sandbox requests.
    expect(alwaysRuleFor("FileChange", { file_path: "/etc/hosts" })).toBe("FileChange(/etc/hosts)");
    expect(alwaysRuleFor("Permissions", { permissions: { network: { enabled: true } } })).toBe(
      'Permissions({"network":{"enabled":true}})',
    );
    expect(
      fileChangeAsk(
        { itemId: "f" },
        { type: "fileChange", changes: [{ path: "/p/a", diff: "+x" }] },
      ),
    ).toEqual({
      toolName: "FileChange",
      input: { file_path: "/p/a", diff: "+x", description: undefined },
    });
  });

  it("reads the message out of Codex's JSON errors", () => {
    expect(readableError('{"type":"error","error":{"message":"nope"}}')).toBe("nope");
    expect(readableError("plain")).toBe("plain");
  });

  it("maps permission modes to sandbox and approval policy", () => {
    expect(codexPolicy("acceptEdits")).toEqual({
      sandbox: "workspace-write",
      approvalPolicy: "on-request",
    });
    expect(codexPolicy("bypassPermissions")).toEqual({
      sandbox: "danger-full-access",
      approvalPolicy: "never",
    });
    expect(codexPolicy("plan").sandbox).toBe("read-only");
  });
});

describe("buildArgs (codex)", () => {
  it("wires the pocketcrew MCP server without putting the token on the command line", () => {
    const args = buildArgs({ mcp: { url: "http://127.0.0.1:1/mcp/worker/s1", token: "secret" } });
    expect(args[0]).toBe("app-server");
    expect(args).toContain('mcp_servers.pocketcrew.url="http://127.0.0.1:1/mcp/worker/s1"');
    expect(args).toContain('mcp_servers.pocketcrew.bearer_token_env_var="POCKETCREW_MCP_TOKEN"');
    expect(args.join(" ")).not.toContain("secret");
    expect(args).not.toContain("features.shell_tool=false");
  });

  it("locks the lead agent down", () => {
    const args = buildArgs({ lockdown: true });
    expect(args).toContain("features.shell_tool=false");
    expect(args).toContain('web_search="disabled"');
  });
});

describe("CodexTurn", () => {
  it("starts a thread, streams activities and returns the final answer", async () => {
    const { t, activities } = turn("hello");
    const r = await t.done;
    expect(r).toMatchObject({ ok: true, subtype: "success", text: "echo: hello", durationMs: 42 });
    expect(r.sessionId).toMatch(/^thread-/);
    expect(r.initialized).toBe(true);
    expect(activities[0]).toMatchObject({ kind: "init", sessionId: r.sessionId });
    expect(activities).toContainEqual({
      kind: "tool",
      name: "Bash",
      summary: "$ ls -la",
      isSubagent: false,
    });
    expect(activities).toContainEqual({ kind: "text", text: "Looking around" });
  });

  it("resumes a thread and passes settings and the MCP token", async () => {
    const r = await turn("args", {
      threadId: "thread-abc",
      model: "gpt-x",
      developerInstructions: "be a worker",
      mcp: { url: "http://127.0.0.1:1/mcp", token: "tok" },
    }).t.done;
    expect(r.ok).toBe(true);
    expect(r.sessionId).toBe("thread-abc");
    const out = JSON.parse(r.text);
    expect(out.token).toBe("tok");
    expect(out.settings).toMatchObject({
      threadId: "thread-abc",
      model: "gpt-x",
      sandbox: "workspace-write",
      approvalPolicy: "on-request",
      developerInstructions: "be a worker",
    });
    expect(out.argv).toContain('mcp_servers.pocketcrew.url="http://127.0.0.1:1/mcp"');
  });

  it("turns off the user's MCP servers in lockdown", async () => {
    const r = await turn("args", { lockdown: true, sandbox: "read-only", approvalPolicy: "never" })
      .t.done;
    const out = JSON.parse(r.text);
    expect(out.settings.config).toEqual({ "mcp_servers.mine.enabled": false });
    expect(out.argv).toContain("features.shell_tool=false");
  });

  it("detects a missing thread on resume", async () => {
    const r = await turn("hi", { threadId: "thread-missing" }).t.done;
    expect(r.ok).toBe(false);
    expect(isMissingConversation(r)).toBe(true);
  });

  it("keeps the thread when resuming fails for another reason", async () => {
    const r = await turn("hi", { threadId: "thread-badmodel" }).t.done;
    expect(r.ok).toBe(false);
    expect(r.text).toContain("model gpt-x not found");
    expect(isMissingConversation(r)).toBe(false);
  });

  it("refuses lockdown when a user MCP server can't be turned off", async () => {
    const r = await turn("args", {
      lockdown: true,
      env: { ...process.env, FAKE_CODEX_MCP_NAMES: "ok-one,my.fs,pocketcrew" },
    }).t.done;
    expect(r.ok).toBe(false);
    expect(r.text).toContain('"my.fs"');
    expect(r.text).not.toContain("ok-one");
  });

  it("asks for approval and answers Codex", async () => {
    const asks: unknown[] = [];
    const allowed = await turn("approve", {
      onApproval: async (a) => {
        asks.push(a);
        return true;
      },
    }).t.done;
    expect(allowed.text).toBe("decision: accept");
    expect(asks).toEqual([
      {
        toolName: "Bash",
        input: { command: "rm -rf build", cwd: process.cwd(), description: "clean the build" },
      },
    ]);
    const denied = await turn("approve", { onApproval: async () => false }).t.done;
    expect(denied.text).toBe("decision: decline");
    const nobody = await turn("approve").t.done;
    expect(nobody.text).toBe("decision: decline");
  });

  it("shows file changes with their diff when asking", async () => {
    let seen: unknown;
    const r = await turn("edit", {
      onApproval: async (a) => {
        seen = a;
        return true;
      },
    }).t.done;
    expect(r.text).toBe("decision: accept");
    expect(seen).toMatchObject({
      toolName: "FileChange",
      input: { file_path: `${process.cwd()}/a.txt`, diff: "-a\n+b" },
    });
  });

  it("reports failed turns readably", async () => {
    const r = await turn("fail").t.done;
    expect(r).toMatchObject({ ok: false, subtype: "error_during_execution" });
    expect(r.text).toContain("The model is not supported");
  });

  it("reports a crash with stderr, without colour codes", async () => {
    const r = await turn("crash").t.done;
    expect(r).toMatchObject({ ok: false, subtype: "crashed" });
    expect(r.text).toContain("boom: something broke");
    expect(r.text).not.toContain("\u001b");
  });

  it("reports a missing binary", async () => {
    const r = await turn("x", { bin: "/nonexistent/codex" }).t.done;
    expect(r).toMatchObject({ ok: false, subtype: "crashed" });
    expect(r.text).toMatch(/CODEX_BIN/);
  });

  it("abort interrupts the turn and kills the process group", async () => {
    const tmp = tempDir();
    const pidFile = path.join(tmp.dir, "pid");
    try {
      const { t } = turn("hang", { env: { ...process.env, GRANDCHILD_PID_FILE: pidFile } });
      const pid = await waitFor(() => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")));
      t.abort();
      const r = await t.done;
      expect(r).toMatchObject({ ok: false, subtype: "aborted", text: "Stopped" });
      await waitFor(() => !processAlive(pid), 8000);
    } finally {
      tmp.cleanup();
    }
  }, 15_000);

  it("kills a turn that ignores the interrupt", async () => {
    const { t } = turn("hang stubborn");
    await new Promise((r) => setTimeout(r, 300));
    t.abort();
    const r = await t.done;
    expect(r).toMatchObject({ ok: false, subtype: "aborted" });
  }, 20_000);

  it("times out", async () => {
    const r = await turn("hang", { timeoutMs: 300 }).t.done;
    expect(r.subtype).toBe("timeout");
  });
});

describe("SessionManager with Codex", () => {
  it("runs a Codex session, keeps its thread and routes approvals to the user", async () => {
    const t = tempDir();
    const root = path.join(t.dir, "ws");
    mkdirSync(path.join(root, "proj"), { recursive: true });
    const config = testConfig({ dataDir: path.join(t.dir, "data"), workspaceRoots: [root] });
    const approvals = new ApprovalBroker(5000, silentLogger);
    const shown: string[] = [];
    approvals.setUi({
      show: async (req) => {
        shown.push(`${req.toolName}:${String(req.input.command)}`);
        setTimeout(() => approvals.answer(req.id, "always"), 10);
      },
      settle: async () => {},
    });
    const mgr = new SessionManager({
      config,
      store: new Store(config.dataDir),
      workspace: new Workspace(config.workspaceRoots),
      logger: silentLogger,
      childEnv: process.env,
      approvals,
      engines: new Set(["claude", "codex"] as const),
      workerMcp: () => "{}",
      workerMcpEndpoint: () => ({ url: "http://127.0.0.1:9/mcp", token: "t", headers: {} }),
      sharedDirs: () => [],
    });
    const texts: string[] = [];
    mgr.on("turnEnd", (_s, r) => texts.push(r.text));
    try {
      const s = mgr.create({ chatId: 1, name: "cx", cwd: "proj", engine: "codex" });
      expect(s.engine).toBe("codex");
      mgr.send(s.id, "first", "orchestrator");
      await waitFor(() => texts.length === 1);
      const thread = mgr.get(s.id)!.codexThreadId;
      expect(thread).toMatch(/^thread-/);
      expect(mgr.get(s.id)!.started).toBe(true);

      mgr.send(s.id, "approve", "user");
      await waitFor(() => texts.length === 2);
      expect(texts[1]).toBe("decision: accept");
      expect(shown).toEqual(["Bash:rm -rf build"]);
      expect(mgr.get(s.id)!.alwaysAllowedTools).toEqual(["Bash(rm -rf build)"]);
      expect(mgr.get(s.id)!.codexThreadId).toBe(thread);

      // Covered by the "always" rule now: the user isn't asked again.
      mgr.send(s.id, "approve", "user");
      await waitFor(() => texts.length === 3);
      expect(texts[2]).toBe("decision: accept");
      expect(shown).toHaveLength(1);
    } finally {
      await mgr.shutdown();
      t.cleanup();
    }
  });

  it("starts a fresh thread when Codex lost the old one", async () => {
    const t = tempDir();
    const root = path.join(t.dir, "ws");
    mkdirSync(path.join(root, "proj"), { recursive: true });
    const config = testConfig({ dataDir: path.join(t.dir, "data"), workspaceRoots: [root] });
    const store = new Store(config.dataDir);
    const mgr = new SessionManager({
      config,
      store,
      workspace: new Workspace(config.workspaceRoots),
      logger: silentLogger,
      childEnv: process.env,
      approvals: new ApprovalBroker(1000, silentLogger),
      engines: new Set(["codex"] as const),
      workerMcp: () => "{}",
      workerMcpEndpoint: () => ({ url: "http://127.0.0.1:9/mcp", token: "t", headers: {} }),
      sharedDirs: () => [],
    });
    const texts: string[] = [];
    mgr.on("turnEnd", (_s, r) => texts.push(r.text));
    try {
      expect(() => mgr.create({ chatId: 1, name: "c", cwd: "proj", engine: "claude" })).toThrow(
        /isn't available/,
      );
      const s = mgr.create({ chatId: 1, name: "cx", cwd: "proj", engine: "codex" });
      store.updateSession(s.id, { started: true, codexThreadId: "thread-missing" });
      mgr.send(s.id, "again", "user");
      await waitFor(() => texts.length === 1);
      expect(texts[0]).toContain("echo: (Note: the earlier conversation history");
      expect(mgr.get(s.id)!.codexThreadId).toMatch(/^thread-(?!missing)/);
    } finally {
      await mgr.shutdown();
      t.cleanup();
    }
  });
});

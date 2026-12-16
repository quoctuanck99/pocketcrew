import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { composePrompt, Orchestrator } from "../src/orchestrator.js";
import { Store } from "../src/store.js";
import { silentLogger, tempDir, testConfig, waitFor } from "./helpers.js";

describe("composePrompt", () => {
  it("passes a lone user message through unchanged", () => {
    expect(composePrompt([], [{ kind: "user", text: "hi" }])).toBe("hi");
  });
  it("labels events and notes so they can't be mistaken for the user", () => {
    const p = composePrompt(
      ["attached to s1"],
      [
        { kind: "event", text: "s1 finished" },
        { kind: "user", text: "and now?" },
      ],
    );
    expect(p).toContain("[Note from pocketcrew]\nattached to s1");
    expect(p).toContain("[Session event from pocketcrew — not written by the user]\ns1 finished");
    expect(p).toContain("[User message]\nand now?");
  });
});

describe("Orchestrator", () => {
  let t: ReturnType<typeof tempDir>;
  let replies: string[];
  let busy: boolean[];
  let orch: Orchestrator;
  let store: Store;

  beforeEach(() => {
    t = tempDir();
    const config = testConfig({ dataDir: path.join(t.dir, "data"), workspaceRoots: [t.dir] });
    store = new Store(config.dataDir);
    replies = [];
    busy = [];
    orch = new Orchestrator({
      config,
      store,
      logger: silentLogger,
      childEnv: process.env,
      mcp: () => '{"mcpServers":{}}',
      mcpEndpoint: () => ({ url: "http://127.0.0.1:9/mcp", token: "t", headers: {} }),
      engines: new Set(["claude"] as const),
      ui: {
        reply: async (_c, md) => void replies.push(md),
        setBusy: (_c, b) => void busy.push(b),
      },
    });
  });
  afterEach(async () => {
    await orch.shutdown();
    t.cleanup();
  });

  it("replies and remembers that the conversation started", async () => {
    orch.submitUser(7, "hello");
    await waitFor(() => replies.length === 1);
    expect(replies[0]).toBe("echo: hello");
    await waitFor(() => !orch.isBusy(7));
    expect(store.getChat(7)!.orchestratorStarted).toBe(true);
    expect(busy).toEqual([true, false]);
  });

  it("batches inputs that arrive while a turn is running", async () => {
    orch.submitUser(7, "wait first");
    orch.submitUser(7, "second");
    orch.submitEvent(7, "s1 finished");
    await waitFor(() => replies.length === 2);
    expect(replies[1]).toContain("[User message]\nsecond");
    expect(replies[1]).toContain("s1 finished");
  });

  it("suppresses [silent] replies", async () => {
    orch.submitEvent(7, "be quiet please");
    await waitFor(() => !orch.isBusy(7) && busy.length === 2);
    expect(replies).toEqual([]);
  });

  it("reports failures to the user", async () => {
    orch.submitUser(7, "crash");
    await waitFor(() => replies.length === 1);
    expect(replies[0]).toMatch(/Orchestrator failed \(crashed\)/);
  });

  it("cancel aborts silently and reset starts a new conversation", async () => {
    orch.submitUser(7, "hang");
    await waitFor(() => store.getChat(7)?.orchestratorStarted);
    expect(orch.cancel(7)).toBe(true);
    await waitFor(() => !orch.isBusy(7));
    expect(replies).toEqual([]);
    const before = store.getChat(7)!.orchestratorSessionId;
    orch.reset(7);
    expect(store.getChat(7)!.orchestratorSessionId).not.toBe(before);
  });
});

describe("Orchestrator on Codex", () => {
  it("runs on Codex, resumes its thread and starts over after /new", async () => {
    const t = tempDir();
    const config = testConfig({
      dataDir: path.join(t.dir, "data"),
      workspaceRoots: [t.dir],
      orchestratorEngine: "codex",
    });
    const store = new Store(config.dataDir);
    const replies: string[] = [];
    const orch = new Orchestrator({
      config,
      store,
      logger: silentLogger,
      childEnv: process.env,
      mcp: () => "{}",
      mcpEndpoint: () => ({
        url: "http://127.0.0.1:9/mcp/orchestrator/7",
        token: "t",
        headers: {},
      }),
      engines: new Set(["claude", "codex"] as const),
      ui: { reply: async (_c, md) => void replies.push(md), setBusy: () => {} },
    });
    try {
      orch.submitUser(7, "hello");
      await waitFor(() => replies.length === 1);
      expect(replies[0]).toBe("echo: hello");
      const thread = await waitFor(() => store.getChat(7)?.orchestratorCodexThreadId);

      orch.submitUser(7, "args");
      await waitFor(() => replies.length === 2);
      const out = JSON.parse(replies[1]!);
      expect(out.settings).toMatchObject({
        threadId: thread,
        sandbox: "read-only",
        approvalPolicy: "never",
      });
      expect(out.settings.developerInstructions).toContain("Workers run on Claude Code unless");
      expect(out.argv).toContain("features.shell_tool=false");
      expect(out.token).toBe("t");

      orch.reset(7);
      expect(store.getChat(7)!.orchestratorCodexThreadId).toBeUndefined();

      // /engine: switching the lead agent back to Claude starts it fresh, with a note.
      expect(orch.setEngines(7, { worker: "codex" })).toBe(false);
      expect(orch.engines(7)).toEqual({ orchestrator: "codex", worker: "codex" });
      expect(orch.setEngines(7, { orchestrator: "claude" })).toBe(true);
      expect(store.getChat(7)!.orchestratorEngine).toBe("claude");
      orch.submitUser(7, "hi there");
      await waitFor(() => replies.length === 3);
      expect(replies[2]).toContain("switched you, the lead agent, to Claude Code");
      expect(replies[2]).toContain("[User message]\nhi there");
      expect(() => orch.setEngines(7, { orchestrator: "gemini" as never })).toThrow();
    } finally {
      await orch.shutdown();
      t.cleanup();
    }
  });
});

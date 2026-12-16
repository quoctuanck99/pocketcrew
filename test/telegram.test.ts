import { mkdirSync } from "node:fs";
import path from "node:path";
import type { Update } from "grammy/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalBroker } from "../src/approvals.js";
import type { Orchestrator } from "../src/orchestrator.js";
import { SessionManager } from "../src/sessions/manager.js";
import { Store } from "../src/store.js";
import { TelegramApp } from "../src/telegram/bot.js";
import { Workspace } from "../src/workspace.js";
import { silentLogger, tempDir, testConfig, waitFor } from "./helpers.js";

const ME = { id: 1, is_bot: false, first_name: "me" };
const STRANGER = { id: 666, is_bot: false, first_name: "x" };

let nextUpdate = 1;
function textUpdate(text: string, from = ME): Update {
  const cmd = /^\/\w+/.exec(text);
  return {
    update_id: nextUpdate++,
    message: {
      message_id: nextUpdate,
      date: 0,
      chat: { id: from.id, type: "private", first_name: from.first_name },
      from,
      text,
      ...(cmd ? { entities: [{ type: "bot_command", offset: 0, length: cmd[0].length }] } : {}),
    },
  } as Update;
}
function callbackUpdate(data: string): Update {
  return {
    update_id: nextUpdate++,
    callback_query: {
      id: `cb${nextUpdate}`,
      from: ME,
      chat_instance: "i",
      data,
      message: { message_id: 1, date: 0, chat: { id: ME.id, type: "private", first_name: "me" } },
    },
  } as Update;
}

describe("TelegramApp", () => {
  let t: ReturnType<typeof tempDir>;
  let app: TelegramApp;
  let mgr: SessionManager;
  let store: Store;
  let approvals: ApprovalBroker;
  let calls: Array<{ method: string; payload: Record<string, unknown> }>;
  let failProgress: boolean;
  let orch: {
    submitUser: ReturnType<typeof vi.fn>;
    submitEvent: ReturnType<typeof vi.fn>;
  } & Record<string, unknown>;

  beforeEach(() => {
    t = tempDir();
    const root = path.join(t.dir, "ws");
    mkdirSync(path.join(root, "proj"), { recursive: true });
    const config = testConfig({ dataDir: path.join(t.dir, "data"), workspaceRoots: [root] });
    store = new Store(config.dataDir);
    approvals = new ApprovalBroker(10_000, silentLogger);
    mgr = new SessionManager({
      config,
      store,
      workspace: new Workspace(config.workspaceRoots),
      logger: silentLogger,
      childEnv: process.env,
      approvals,
      engines: new Set(["claude", "codex"] as const),
      workerMcp: () => '{"mcpServers":{}}',
      workerMcpEndpoint: () => ({ url: "http://127.0.0.1:9/mcp", token: "t", headers: {} }),
      sharedDirs: () => [],
    });
    orch = {
      submitUser: vi.fn(),
      submitEvent: vi.fn(),
      cancel: vi.fn(() => false),
      reset: vi.fn(),
      isBusy: vi.fn(() => false),
      engines: vi.fn(() => ({ orchestrator: "claude", worker: "codex" })),
      availableEngines: vi.fn(() => ["claude", "codex"]),
      setEngines: vi.fn(() => true),
      chat: vi.fn(
        (chatId: number) =>
          store.getChat(chatId) ??
          store.putChat({ chatId, orchestratorSessionId: "o", orchestratorStarted: false }),
      ),
    };
    app = new TelegramApp({
      config,
      store,
      logger: silentLogger,
      manager: mgr,
      approvals,
      orchestrator: () => orch as unknown as Orchestrator,
      onFatal: () => {},
    });
    approvals.setUi(app.approvalUi);
    app.bot.botInfo = {
      id: 42,
      is_bot: true,
      first_name: "bot",
      username: "test_bot",
      can_join_groups: false,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
    } as never;
    calls = [];
    failProgress = false;
    let msgId = 100;
    app.bot.api.config.use(async (_prev, method, payload) => {
      const p = payload as Record<string, unknown>;
      if (failProgress && method === "sendMessage" && /working|queued/.test(String(p.text))) {
        throw new Error("network down");
      }
      calls.push({ method, payload: p });
      const result =
        method === "sendMessage" || method === "sendDocument"
          ? { message_id: msgId++, date: 0, chat: { id: 1, type: "private" } }
          : true;
      return { ok: true, result } as never;
    });
  });

  afterEach(async () => {
    await mgr.shutdown();
    t.cleanup();
  });

  const sent = () =>
    calls.filter((c) => c.method === "sendMessage").map((c) => String(c.payload.text));

  it("rejects unauthorized users and tells them their id", async () => {
    await app.bot.handleUpdate(textUpdate("hi", STRANGER));
    expect(orch.submitUser).not.toHaveBeenCalled();
    expect(sent()[0]).toMatch(/Not authorized.*666/);
  });

  it("routes plain text to the orchestrator", async () => {
    await app.bot.handleUpdate(textUpdate("fix the bug"));
    expect(orch.submitUser).toHaveBeenCalledWith(1, "fix the bug");
  });

  it("/open attaches a new session and routes messages straight to it", async () => {
    await app.bot.handleUpdate(textUpdate("/open proj api"));
    expect(sent().at(-1)).toMatch(/attached to <b>s1 · api<\/b>/i);
    await app.bot.handleUpdate(textUpdate("hello worker"));
    expect(orch.submitUser).not.toHaveBeenCalled();
    // the worker's answer is delivered verbatim
    await waitFor(() => sent().some((s) => s.includes("echo: hello worker")));
    // and the progress message ends in a final state
    await waitFor(
      () =>
        calls.some(
          (c) => c.method === "editMessageText" && String(c.payload.text).includes("done"),
        ) || sent().some((s) => s.includes("— done")),
    );
    await app.bot.handleUpdate(textUpdate("/detach"));
    await app.bot.handleUpdate(textUpdate("back to orchestrator"));
    expect(orch.submitUser).toHaveBeenCalledWith(1, "back to orchestrator");
  });

  it("still delivers the result when the progress message could not be sent", async () => {
    failProgress = true;
    await app.bot.handleUpdate(textUpdate("/open proj api"));
    await app.bot.handleUpdate(textUpdate("important"));
    await waitFor(() => sent().some((s) => s.includes("echo: important")));
  });

  it("/open --codex runs the session on Codex", async () => {
    await app.bot.handleUpdate(textUpdate("/open proj api --codex"));
    expect(sent().at(-1)).toMatch(/attached to <b>s1 · api · Codex<\/b>/i);
    expect(mgr.get("s1")!.engine).toBe("codex");
    await app.bot.handleUpdate(textUpdate("hello codex"));
    await waitFor(() => sent().some((s) => s.includes("echo: hello codex")));
    await waitFor(() => mgr.get("s1")!.codexThreadId);
  });

  it("/engine shows the chat's engines with buttons and switches them", async () => {
    await app.bot.handleUpdate(textUpdate("/engine"));
    const last = calls.filter((c) => c.method === "sendMessage").at(-1)!;
    expect(String(last.payload.text)).toContain("Lead agent:</b> Claude Code");
    expect(String(last.payload.text)).toContain("New sessions:</b> Codex");
    expect(JSON.stringify(last.payload.reply_markup)).toContain("en:o:codex");

    await app.bot.handleUpdate(textUpdate("/engine codex"));
    expect(orch.setEngines).toHaveBeenLastCalledWith(1, { orchestrator: "codex", worker: "codex" });
    expect(sent().at(-1)).toContain("fresh conversation");

    await app.bot.handleUpdate(textUpdate("/engine sessions claude"));
    expect(orch.setEngines).toHaveBeenLastCalledWith(1, { worker: "claude" });

    await app.bot.handleUpdate(callbackUpdate("en:o:claude"));
    expect(orch.setEngines).toHaveBeenLastCalledWith(1, { orchestrator: "claude" });

    await app.bot.handleUpdate(textUpdate("/engine gemini"));
    expect(sent().at(-1)).toMatch(/^Usage: \/engine/);
    expect(orch.setEngines).toHaveBeenCalledTimes(3);
  });

  it("rejects /open outside the workspace", async () => {
    await app.bot.handleUpdate(textUpdate("/open /etc"));
    expect(sent().at(-1)).toMatch(/outside the allowed workspace/);
    expect(mgr.list(1)).toHaveLength(0);
  });

  it("asks for approval with buttons and resolves from the callback", async () => {
    const s = mgr.create({ chatId: 1, name: "w", cwd: "proj" });
    const pending = approvals.request({
      chatId: 1,
      sessionId: s.id,
      sessionName: s.name,
      toolName: "Bash",
      input: { command: "rm -rf build" },
    });
    await waitFor(() => calls.find((c) => c.method === "sendMessage"));
    const msg = calls.find((c) => c.method === "sendMessage")!;
    expect(String(msg.payload.text)).toContain("rm -rf build");
    const kb = (
      msg.payload.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }
    ).inline_keyboard;
    const allow = kb[0]![0]!.callback_data;
    await app.bot.handleUpdate(callbackUpdate(allow));
    await expect(pending).resolves.toBe("allow");
    await waitFor(() => calls.find((c) => c.method === "editMessageText"));
    // a second tap on the same button is answered as expired
    await app.bot.handleUpdate(callbackUpdate(allow));
    const answers = calls.filter((c) => c.method === "answerCallbackQuery");
    expect(answers.at(-1)!.payload.text).toBe("Expired");
  });

  it("/sessions lists sessions with action buttons", async () => {
    mgr.create({ chatId: 1, name: "alpha", cwd: "proj" });
    await app.bot.handleUpdate(textUpdate("/sessions"));
    expect(sent().at(-1)).toContain("s1 · alpha");
  });

  it("reports worker results to the orchestrator for orchestrator-origin turns", async () => {
    const s = mgr.create({ chatId: 1, name: "w", cwd: "proj" });
    mgr.send(s.id, "task one", "orchestrator");
    await waitFor(() => orch.submitEvent.mock.calls.length > 0);
    const [chatId, text, trigger] = orch.submitEvent.mock.calls[0]!;
    expect(chatId).toBe(1);
    expect(text).toContain("echo: task one");
    expect(trigger).toBe(true);
  });
});

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Activity } from "../src/claude/events.js";
import {
  buildArgs,
  ClaudeTurn,
  type ClaudeTurnOptions,
  isMissingConversation,
} from "../src/claude/runner.js";
import { FAKE_CLAUDE, silentLogger, tempDir, waitFor } from "./helpers.js";

function turn(prompt: string, extra: Partial<ClaudeTurnOptions> = {}) {
  const activities: Activity[] = [];
  const t = new ClaudeTurn({
    bin: FAKE_CLAUDE,
    cwd: process.cwd(),
    prompt,
    sessionId: randomUUID(),
    resume: false,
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

describe("buildArgs", () => {
  it("starts or resumes conversations and passes options through", () => {
    const base = {
      bin: "claude",
      cwd: "/",
      prompt: "x",
      sessionId: "abc",
      timeoutMs: 1,
      env: {},
      logger: silentLogger,
    };
    expect(buildArgs({ ...base, resume: false })).toContain("--session-id");
    const args = buildArgs({
      ...base,
      resume: true,
      tools: "",
      allowedTools: ["a", "b"],
      permissionPromptTool: "mcp__t__approve",
    });
    expect(args.slice(args.indexOf("--resume"), args.indexOf("--resume") + 2)).toEqual([
      "--resume",
      "abc",
    ]);
    expect(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 2)).toEqual([
      "--tools",
      "",
    ]);
    expect(args).toContain("a,b");
    expect(args).not.toContain("x"); // prompt goes through stdin
  });
});

describe("ClaudeTurn", () => {
  it("parses a successful turn and its activity", async () => {
    const { t, activities } = turn("hello there");
    const r = await t.done;
    expect(r).toMatchObject({
      ok: true,
      subtype: "success",
      text: "echo: hello there",
      costUsd: 0.05,
      numTurns: 2,
    });
    expect(activities.map((a) => a.kind)).toEqual(["init", "tool", "text"]);
    expect(activities[1]).toMatchObject({ kind: "tool", name: "Bash", summary: "$ ls -la" });
  });

  it("reports an error result", async () => {
    const r = await turn("please fail").t.done;
    expect(r.ok).toBe(false);
    expect(r.subtype).toBe("error_max_turns");
  });

  it("reports a crash with stderr", async () => {
    const r = await turn("crash now").t.done;
    expect(r).toMatchObject({ ok: false, subtype: "crashed" });
    expect(r.text).toContain("boom: something broke");
    expect(r.text).toContain("exit code 3");
  });

  it("reports a missing binary helpfully", async () => {
    const r = await turn("x", { bin: "/nonexistent/claude" }).t.done;
    expect(r.subtype).toBe("crashed");
    expect(r.text).toMatch(/CLAUDE_BIN/);
  });

  it("detects a missing conversation on resume", async () => {
    const r = await turn("missing", { resume: true }).t.done;
    expect(isMissingConversation(r)).toBe(true);
  });

  it("abort kills the whole process group", async () => {
    const tmp = tempDir();
    const pidFile = path.join(tmp.dir, "pid");
    try {
      const { t } = turn("hang", { env: { ...process.env, GRANDCHILD_PID_FILE: pidFile } });
      const pid = await waitFor(() => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")));
      expect(processAlive(pid)).toBe(true);
      t.abort();
      const r = await t.done;
      expect(r).toMatchObject({ ok: false, subtype: "aborted" });
      await waitFor(() => !processAlive(pid));
    } finally {
      tmp.cleanup();
    }
  });

  it("finishes even when a leftover descendant keeps the pipes open", async () => {
    const started = Date.now();
    const r = await turn("leak").t.done;
    expect(r.ok).toBe(true);
    expect(r.text).toBe("echo: leak");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("only treats a pre-init resume failure as a missing conversation", async () => {
    const r = await turn("missing", { resume: true }).t.done;
    expect(r.initialized).toBe(false);
    expect(isMissingConversation(r)).toBe(true);
    expect(isMissingConversation({ ...r, subtype: "aborted" })).toBe(false);
    expect(isMissingConversation({ ...r, initialized: true })).toBe(false);
    const ok = await turn("hello").t.done;
    expect(ok.initialized).toBe(true);
  });

  it("times out", async () => {
    const r = await turn("hang", { timeoutMs: 300 }).t.done;
    expect(r.subtype).toBe("timeout");
  });
});

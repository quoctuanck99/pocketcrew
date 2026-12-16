#!/usr/bin/env node
// Stand-in for `codex app-server` in tests: speaks the JSON-RPC protocol on stdio.
// Behaviour is chosen by the prompt of turn/start.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
if (argv.includes("--version")) {
  console.log("codex-cli 9.9.9");
  process.exit(0);
}
if (argv[0] !== "app-server") {
  process.stderr.write("fake codex only does app-server\n");
  process.exit(2);
}

const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const notify = (method, params) => send({ method, params });
let nextId = 1000;
const waiting = new Map();
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    send({ id, method, params });
  });

let threadId;
let threadSettings;
let turnId;
let onInterrupt = () => {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const item = (phase, it) =>
  notify(`item/${phase}`, { item: it, threadId, turnId, startedAtMs: Date.now() });
const message = (text, phase = "final_answer") =>
  item("completed", { type: "agentMessage", id: `m${nextId++}`, text, phase });
const complete = (status, error = null) =>
  notify("turn/completed", {
    threadId,
    turn: { id: turnId, items: [], status, error, durationMs: 42 },
  });

async function runTurn(prompt, cwd) {
  notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
  if (prompt.includes("crash")) {
    process.stderr.write("\u001b[31mERROR\u001b[0m boom: something broke\n");
    process.exit(3);
  }
  if (prompt.includes("hang")) {
    const child = spawn("sleep", ["60"], { stdio: "ignore" });
    if (process.env.GRANDCHILD_PID_FILE)
      writeFileSync(process.env.GRANDCHILD_PID_FILE, String(child.pid));
    if (!prompt.includes("stubborn")) onInterrupt = () => complete("interrupted");
    return;
  }
  if (prompt.includes("fail")) {
    const msg = JSON.stringify({ type: "error", error: { message: "The model is not supported" } });
    notify("error", { error: { message: msg }, willRetry: false, threadId, turnId });
    complete("failed", { message: msg });
    return;
  }
  if (prompt.includes("args")) {
    message(
      JSON.stringify({
        argv,
        settings: threadSettings,
        token: process.env.POCKETCREW_MCP_TOKEN ?? null,
      }),
    );
    complete("completed");
    return;
  }
  if (prompt.includes("approve")) {
    const r = await ask("item/commandExecution/requestApproval", {
      threadId,
      turnId,
      itemId: "c1",
      command: "/bin/zsh -lc 'rm -rf build'",
      cwd,
      reason: "clean the build",
    });
    message(`decision: ${r.decision}`);
    complete("completed");
    return;
  }
  if (prompt.includes("edit")) {
    item("started", {
      type: "fileChange",
      id: "fc1",
      changes: [{ path: `${cwd}/a.txt`, kind: { type: "update" }, diff: "-a\n+b" }],
      status: "inProgress",
    });
    const r = await ask("item/fileChange/requestApproval", { threadId, turnId, itemId: "fc1" });
    message(`decision: ${r.decision}`);
    complete("completed");
    return;
  }
  item("started", {
    type: "commandExecution",
    id: "c1",
    command: "/bin/zsh -lc 'ls -la'",
    cwd,
    status: "inProgress",
  });
  message("Looking around", "commentary");
  if (prompt.includes("wait")) await sleep(300);
  message(prompt.includes("be quiet") ? "[silent]" : `echo: ${prompt.trim()}`);
  complete("completed");
}

createInterface({ input: process.stdin }).on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.method === undefined && waiting.has(msg.id)) {
    waiting.get(msg.id)(msg.result);
    waiting.delete(msg.id);
    return;
  }
  const { id, method, params } = msg;
  const reply = (result) => send({ id, result });
  switch (method) {
    case "initialize":
      return reply({ userAgent: "fake" });
    case "initialized":
      return;
    case "config/read":
      return reply({
        config: {
          mcp_servers: Object.fromEntries(
            (process.env.FAKE_CODEX_MCP_NAMES ?? "mine,pocketcrew").split(",").map((n) => [n, {}]),
          ),
        },
      });
    case "thread/start":
      threadId = `thread-${Math.random().toString(36).slice(2, 8)}`;
      threadSettings = params;
      notify("thread/started", { thread: { id: threadId } });
      return reply({ thread: { id: threadId }, model: params.model ?? "fake-codex" });
    case "thread/resume":
      if (params.threadId.includes("badmodel")) {
        return send({ id, error: { code: -32600, message: "model gpt-x not found" } });
      }
      if (params.threadId.includes("missing")) {
        return send({
          id,
          error: { code: -32600, message: `no rollout found for thread id ${params.threadId}` },
        });
      }
      threadId = params.threadId;
      threadSettings = params;
      return reply({ thread: { id: threadId }, model: "fake-codex" });
    case "turn/start":
      turnId = `turn-${nextId++}`;
      reply({ turn: { id: turnId, status: "inProgress" } });
      return runTurn(params.input?.[0]?.text ?? "", threadSettings?.cwd ?? process.cwd());
    case "turn/interrupt":
      reply({});
      return onInterrupt();
    default:
      return send({ id, error: { code: -32601, message: `unknown method ${method}` } });
  }
});
process.stdin.on("end", () => process.exit(0));

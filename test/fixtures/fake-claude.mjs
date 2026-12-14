#!/usr/bin/env node
// Stand-in for the `claude` CLI in tests. Behaviour is chosen by the prompt (stdin).
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const sessionId = flag("--session-id") ?? flag("--resume");
const emit = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

if (args.includes("--version")) {
  console.log("9.9.9 (Fake Claude Code)");
  process.exit(0);
}

let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", async () => {
  if (flag("--resume") && prompt.includes("missing")) {
    process.stderr.write(`No conversation found with session ID: ${sessionId}\n`);
    process.exit(1);
  }
  emit({
    type: "system",
    subtype: "init",
    session_id: sessionId,
    model: "fake-model",
    cwd: process.cwd(),
  });

  if (prompt.includes("crash")) {
    process.stderr.write("boom: something broke\n");
    process.exit(3);
  }
  if (prompt.includes("hang")) {
    // A grandchild process, to check that abort kills the whole process group.
    const child = spawn("sleep", ["60"], { stdio: "ignore" });
    if (process.env.GRANDCHILD_PID_FILE)
      writeFileSync(process.env.GRANDCHILD_PID_FILE, String(child.pid));
    setInterval(() => {}, 1000);
    return;
  }
  if (prompt.includes("wait")) await new Promise((r) => setTimeout(r, 300));
  if (prompt.includes("leak")) {
    // A detached grandchild that inherits stdout/stderr and outlives us, so the
    // pipes never close.
    spawn("sleep", ["30"], { stdio: ["ignore", "inherit", "inherit"], detached: true }).unref();
  }

  emit({
    type: "assistant",
    message: {
      content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls -la" } }],
    },
    parent_tool_use_id: null,
  });
  emit({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
  });
  emit({
    type: "assistant",
    message: { content: [{ type: "text", text: "Looking around" }] },
    parent_tool_use_id: null,
  });
  process.stdout.write("not json noise\n");

  if (prompt.includes("fail")) {
    emit({
      type: "result",
      subtype: "error_max_turns",
      is_error: true,
      session_id: sessionId,
      total_cost_usd: 0.01,
      num_turns: 9,
    });
    return;
  }
  const result = prompt.includes("be quiet")
    ? "[silent]"
    : prompt.includes("args")
      ? JSON.stringify(args)
      : `echo: ${prompt.trim()}`;
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    result,
    session_id: sessionId,
    total_cost_usd: 0.05,
    duration_ms: 1234,
    num_turns: 2,
  });
});

import { describe, expect, it, vi } from "vitest";
import { ApprovalBroker, type ApprovalUi, alwaysRuleFor, ruleCovers } from "../src/approvals.js";
import { silentLogger } from "./helpers.js";

describe("permission rules", () => {
  it("scopes Bash 'always' to the exact command", () => {
    expect(alwaysRuleFor("Bash", { command: "npm test" })).toBe("Bash(npm test)");
    expect(alwaysRuleFor("Edit", { file_path: "/a" })).toBe("Edit");
  });
  it("never produces wildcard or broken Bash rules", () => {
    expect(alwaysRuleFor("Bash", { command: "rm -rf *" })).toBe("Bash");
    expect(alwaysRuleFor("Bash", { command: "echo $(date)" })).toBe("Bash");
    expect(alwaysRuleFor("Bash", { command: "a\nb" })).toBe("Bash");
    expect(alwaysRuleFor("Bash", { command: "echo a,WebFetch,b" })).toBe("Bash");
  });
  it("matches granted rules", () => {
    expect(ruleCovers(["Bash(npm test)"], "Bash", { command: "npm test" })).toBe(true);
    expect(ruleCovers(["Bash(npm test)"], "Bash", { command: "npm publish" })).toBe(false);
    expect(ruleCovers(["Edit"], "Edit", {})).toBe(true);
  });
});

describe("ApprovalBroker", () => {
  const params = {
    chatId: 1,
    sessionId: "s1",
    sessionName: "x",
    toolName: "Bash",
    input: { command: "ls" },
  };

  function ui() {
    const shown: string[] = [];
    const settled: string[] = [];
    const u: ApprovalUi = {
      show: async (r) => void shown.push(r.id),
      settle: async (_r, o) => void settled.push(o),
    };
    return { u, shown, settled };
  }

  it("resolves with the user's answer", async () => {
    const b = new ApprovalBroker(10_000, silentLogger);
    const { u, shown, settled } = ui();
    b.setUi(u);
    const p = b.request(params);
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect(b.answer(shown[0]!, "allow")?.toolName).toBe("Bash");
    await expect(p).resolves.toBe("allow");
    expect(settled).toEqual(["allow"]);
    expect(b.answer(shown[0]!, "deny")).toBeUndefined();
  });

  it("ignores answers from another chat", async () => {
    const b = new ApprovalBroker(10_000, silentLogger);
    const { u, shown } = ui();
    b.setUi(u);
    const p = b.request(params);
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect(b.answer(shown[0]!, "allow", 999)).toBeUndefined();
    expect(b.isPending(shown[0]!)).toBe(true);
    b.answer(shown[0]!, "deny", 1);
    await expect(p).resolves.toBe("deny");
    expect(b.outcomeOf(shown[0]!)).toBe("deny");
  });

  it("times out to deny-equivalent", async () => {
    const b = new ApprovalBroker(50, silentLogger);
    b.setUi(ui().u);
    await expect(b.request(params)).resolves.toBe("timeout");
  });

  it("cancels a session's pending requests", async () => {
    const b = new ApprovalBroker(10_000, silentLogger);
    b.setUi(ui().u);
    const p = b.request(params);
    b.cancelForSession("s1");
    await expect(p).resolves.toBe("cancelled");
  });

  it("denies when no UI is attached", async () => {
    const b = new ApprovalBroker(10_000, silentLogger);
    await expect(b.request(params)).resolves.toBe("deny");
  });
});

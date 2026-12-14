import { describe, expect, it } from "vitest";
import { CHUNK_LIMIT, escapeHtml, renderChunks, renderInline } from "../src/telegram/format.js";

/** Minimal well-formedness check for the tags we emit. */
function balanced(html: string): boolean {
  const stack: string[] = [];
  for (const m of html.matchAll(/<(\/?)(b|i|s|code|pre|a)\b[^>]*>/g)) {
    if (m[1]) {
      if (stack.pop() !== m[2]) return false;
    } else stack.push(m[2]!);
  }
  return stack.length === 0;
}

describe("renderInline", () => {
  it("escapes HTML", () => {
    expect(renderInline("a < b && c > d")).toBe("a &lt; b &amp;&amp; c &gt; d");
  });
  it("formats bold, italic, strike, code and links", () => {
    expect(renderInline("**bold** and *it* and ~~no~~")).toBe(
      "<b>bold</b> and <i>it</i> and <s>no</s>",
    );
    expect(renderInline("run `npm <test>` now")).toBe("run <code>npm &lt;test&gt;</code> now");
    expect(renderInline("[docs](https://x.dev/a?b=1&c=2)")).toBe(
      '<a href="https://x.dev/a?b=1&amp;c=2">docs</a>',
    );
  });
  it("does not format inside inline code or mangle identifiers", () => {
    expect(renderInline("`**not bold**`")).toBe("<code>**not bold**</code>");
    expect(renderInline("snake_case_name and 2*3*4")).toBe("snake_case_name and 2*3*4");
  });
  it("turns headings and bullets into chat-friendly text", () => {
    expect(renderInline("## Title")).toBe("<b>Title</b>");
    expect(renderInline("- item")).toBe("• item");
  });
  it("ignores javascript: links", () => {
    expect(renderInline("[x](javascript:alert(1))")).not.toContain("<a");
  });
});

describe("renderChunks", () => {
  it("renders code fences as pre blocks", () => {
    const [c] = renderChunks("Hi\n```ts\nconst a = 1 < 2;\n```\nbye");
    expect(c!.html).toBe(
      'Hi\n<pre><code class="language-ts">const a = 1 &lt; 2;</code></pre>\nbye',
    );
  });
  it("handles unterminated fences", () => {
    const [c] = renderChunks("```\nopen");
    expect(c!.html).toBe("<pre>open</pre>");
  });
  it("splits long text into balanced chunks under the limit", () => {
    const para = "**Some bold** text with `code` & <stuff>. ".repeat(40);
    const md = Array.from({ length: 12 }, () => para).join("\n\n");
    const chunks = renderChunks(md);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.html.length).toBeLessThanOrEqual(CHUNK_LIMIT);
      expect(balanced(c.html)).toBe(true);
    }
  });
  it("splits huge code blocks, reopening the fence in every chunk", () => {
    const code = Array.from({ length: 800 }, (_, i) => `line ${i} <tag> & stuff`).join("\n");
    const chunks = renderChunks(`\`\`\`js\n${code}\n\`\`\``);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) {
      expect(c.html.length).toBeLessThanOrEqual(CHUNK_LIMIT);
      expect(c.html.startsWith('<pre><code class="language-js">')).toBe(true);
      expect(c.html.endsWith("</code></pre>")).toBe(true);
    }
    const joined = chunks.map((c) => c.plain).join("\n");
    expect(joined).toContain("line 0 <tag>");
    expect(joined).toContain("line 799 <tag>");
  });
  it("hard-splits a single enormous line", () => {
    const chunks = renderChunks("&".repeat(20_000));
    for (const c of chunks) expect(c.html.length).toBeLessThanOrEqual(CHUNK_LIMIT);
    expect(chunks.map((c) => c.plain).join("").length).toBe(20_000);
  });
  it("returns nothing for blank input", () => {
    expect(renderChunks("  \n ")).toEqual([]);
  });
  it("escapeHtml is idempotent-safe for quotes", () => {
    expect(escapeHtml(`"'`)).toBe(`"'`);
  });
});

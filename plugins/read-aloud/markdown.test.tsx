import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { renderMarkdown } from "./markdown";
import { alignTokens, tableHeaders, tokenize } from "./karaoke";
import { chunkForSynthesis, toSpeakable } from "./server";

const MESSAGE = [
  "## What changed",
  "",
  "The card now keeps **paragraphs** and `code` words, see [the guide](https://example.com).",
  "Second line of the same paragraph.",
  "",
  "- First bullet with *emphasis*",
  "- Second bullet",
  "  - A nested bullet",
  "",
  "1. Step one",
  "2. Step two",
  "",
  "| Plugin | Installs |",
  "|---|---|",
  "| Read Aloud | 76 |",
  "",
  "```ts",
  "const hidden = true;",
  "```",
  "",
  "> A quoted line.",
  "",
  "Done.",
].join("\n");

/** Visible text as the highlighter indexes it: aria-hidden markers left out. */
function visibleText(html: string): string {
  return html
    .replace(/<span aria-hidden="true"[^>]*>[^<]*<\/span>/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, "\"").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

describe("formatted reading card", () => {
  const html = renderToStaticMarkup(<div>{renderMarkdown(MESSAGE)}</div>);

  it("keeps the structure: heading, paragraphs, lists, table, code, quote", () => {
    expect(html).toContain('role="heading"');
    expect(html).toContain("<strong>paragraphs</strong>");
    expect(html).toContain("<em>emphasis</em>");
    expect(html).toContain("<code");
    expect(html).toContain("<table");
    expect(html).toContain("<pre");
    expect(html).toContain("<blockquote");
    expect(html).toContain(">•</span>");
    expect(html).toContain(">1.</span>");
    expect(html).not.toContain("https://example.com");
    // The two lines of one paragraph stay one paragraph.
    expect(html).toMatch(/<p[^>]*>The card[^]*Second line of the same paragraph\.<\/p>/);
  });

  it("matches nearly all of the speech to the formatted text", () => {
    const headers = tableHeaders(MESSAGE);
    const spoken = chunkForSynthesis(toSpeakable(MESSAGE, { codeBlocks: "describe" })).map((text) => tokenize(text, headers)).flat();
    const placed = alignTokens(visibleText(html).toLowerCase(), spoken);
    const coverage = placed.filter(Boolean).length / spoken.length;
    expect(coverage).toBeGreaterThan(0.85);
  });
});

// A small markdown renderer for the reading card: enough structure to follow
// along (headings, paragraphs, lists, quotes, tables, code), built as React
// elements so no message text is ever injected as HTML.
//
// List markers are drawn with aria-hidden, which the highlighter's text index
// skips, so "1." on screen never soaks up a spoken "one".
import type { CSSProperties, ReactNode } from "react";

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_]\s*){3,}$/;
const QUOTE = /^\s{0,3}>\s?/;
const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const SEPARATOR = /^:?-{1,}:?$/;

const MUTED_BORDER = "1px solid color-mix(in oklab, currentColor 22%, transparent)";
const styles = {
  paragraph: { margin: "0 0 0.65em" },
  heading: { margin: "0.4em 0 0.35em", fontWeight: 650, fontSize: "1.04em" },
  item: { display: "flex", gap: "0.5em", margin: "0 0 0.3em" },
  marker: { flexShrink: 0, minWidth: "1.1em", textAlign: "right", opacity: 0.6 },
  quote: { margin: "0 0 0.65em", paddingLeft: "0.75em", borderLeft: MUTED_BORDER, opacity: 0.9 },
  code: {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
    fontSize: "0.88em",
    padding: "0.05em 0.3em",
    borderRadius: "4px",
    backgroundColor: "color-mix(in oklab, currentColor 10%, transparent)",
  },
  pre: {
    margin: "0 0 0.65em",
    padding: "0.5em 0.7em",
    borderRadius: "6px",
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
    fontSize: "12px",
    lineHeight: 1.5,
    whiteSpace: "pre",
    overflowX: "auto",
    opacity: 0.7,
    backgroundColor: "color-mix(in oklab, currentColor 7%, transparent)",
  },
  table: { borderCollapse: "collapse", margin: "0 0 0.65em", fontSize: "0.94em" },
  cell: { border: MUTED_BORDER, padding: "0.2em 0.55em", verticalAlign: "top", textAlign: "left" },
  rule: { border: 0, borderTop: MUTED_BORDER, margin: "0.6em 0" },
  link: { textDecoration: "underline", textUnderlineOffset: "2px" },
} satisfies Record<string, CSSProperties>;

/** Inline markup: code, bold, italic, strike, links; images and bare URLs dropped. */
export function renderInline(text: string, keyPrefix = "i"): ReactNode[] {
  const pattern =
    /(`[^`]+`)|(!\[[^\]]*\]\([^)]*\))|(\[[^\]]+\]\([^)]*\))|(\*\*(?=\S)[\s\S]*?\S\*\*)|(__(?=\S)[\s\S]*?\S__)|(\*(?=\S)[^*\n]*?\S\*)|((?<![\w\\])_(?=\S)[^_\n]*?\S_(?!\w))|(~~[^~]+~~)|(<https?:\/\/[^>]+>)/;
  const out: ReactNode[] = [];
  let rest = text;
  let key = 0;
  while (rest !== "") {
    const match = pattern.exec(rest);
    if (match === null) { out.push(rest); break; }
    if (match.index > 0) out.push(rest.slice(0, match.index));
    const token = match[0];
    const id = `${keyPrefix}-${key++}`;
    if (match[1] !== undefined) out.push(<code key={id} style={styles.code}>{token.slice(1, -1)}</code>);
    else if (match[2] !== undefined || match[9] !== undefined) { /* images and autolinks are not shown */ }
    else if (match[3] !== undefined) {
      const label = token.slice(1, token.indexOf("]("));
      out.push(<span key={id} style={styles.link}>{renderInline(label, id)}</span>);
    } else if (match[4] !== undefined || match[5] !== undefined) out.push(<strong key={id}>{renderInline(token.slice(2, -2), id)}</strong>);
    else if (match[6] !== undefined || match[7] !== undefined) out.push(<em key={id}>{renderInline(token.slice(1, -1), id)}</em>);
    else if (match[8] !== undefined) out.push(<s key={id}>{renderInline(token.slice(2, -2), id)}</s>);
    rest = rest.slice(match.index + token.length);
  }
  return out;
}

function cells(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, "|").trim());
}

/** Block structure of a message. */
export function renderMarkdown(markdown: string): ReactNode[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let index = 0;
  const key = () => `b-${blocks.length}`;

  while (index < lines.length) {
    const line = lines[index] ?? "";

    if (line.trim() === "") { index += 1; continue; }

    const fence = FENCE.exec(line);
    if (fence !== null) {
      const marker = (fence[1] ?? "```")[0] ?? "`";
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !new RegExp(`^\\s{0,3}\\${marker}{3,}\\s*$`).test(lines[index] ?? "")) {
        body.push(lines[index] ?? "");
        index += 1;
      }
      index += 1;
      blocks.push(<pre key={key()} style={styles.pre}>{body.join("\n")}</pre>);
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading !== null) {
      blocks.push(<div key={key()} role="heading" style={styles.heading}>{renderInline(heading[2] ?? "", key())}</div>);
      index += 1;
      continue;
    }

    if (RULE.test(line)) { blocks.push(<hr key={key()} style={styles.rule} />); index += 1; continue; }

    if (TABLE_ROW.test(line)) {
      const rows: string[][] = [];
      while (index < lines.length && TABLE_ROW.test(lines[index] ?? "")) { rows.push(cells(lines[index] ?? "")); index += 1; }
      const headed = rows.length >= 2 && (rows[1] ?? []).every((cell) => SEPARATOR.test(cell));
      const header = headed ? rows[0] : undefined;
      const body = rows.slice(headed ? 2 : 0);
      const id = key();
      blocks.push(
        <div key={id} style={{ overflowX: "auto" }}>
          <table style={styles.table}>
            {header !== undefined && (
              <thead><tr>{header.map((cell, at) => <th key={at} style={styles.cell}>{renderInline(cell, `${id}-h${at}`)}</th>)}</tr></thead>
            )}
            <tbody>
              {body.map((row, r) => (
                <tr key={r}>{row.map((cell, at) => <td key={at} style={styles.cell}>{renderInline(cell, `${id}-${r}-${at}`)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    if (QUOTE.test(line)) {
      const quoted: string[] = [];
      while (index < lines.length && QUOTE.test(lines[index] ?? "")) { quoted.push((lines[index] ?? "").replace(QUOTE, "")); index += 1; }
      blocks.push(<blockquote key={key()} style={styles.quote}>{renderMarkdown(quoted.join("\n"))}</blockquote>);
      continue;
    }

    if (ITEM.test(line)) {
      const items: ReactNode[] = [];
      const id = key();
      while (index < lines.length) {
        const current = lines[index] ?? "";
        const item = ITEM.exec(current);
        if (item !== null) {
          const depth = Math.floor((item[1] ?? "").replace(/\t/g, "  ").length / 2);
          const ordered = /\d/.test(item[2] ?? "");
          items.push(
            <div key={items.length} style={{ ...styles.item, marginLeft: `${depth * 1.2}em` }}>
              <span aria-hidden="true" style={styles.marker}>{ordered ? item[2] : "•"}</span>
              <span style={{ minWidth: 0 }}>{renderInline(item[3] ?? "", `${id}-${items.length}`)}</span>
            </div>,
          );
          index += 1;
          continue;
        }
        // An indented line continues the item above it.
        if (current.trim() !== "" && /^\s{2,}/.test(current) && items.length > 0) {
          items.push(<div key={items.length} style={{ margin: "0 0 0.3em 1.6em" }}>{renderInline(current.trim(), `${id}-c${items.length}`)}</div>);
          index += 1;
          continue;
        }
        break;
      }
      blocks.push(<div key={id} style={{ margin: "0 0 0.65em" }}>{items}</div>);
      continue;
    }

    // A paragraph runs until a blank line or the start of another block.
    const paragraph: string[] = [];
    while (index < lines.length) {
      const current = lines[index] ?? "";
      if (current.trim() === "" || FENCE.test(current) || HEADING.test(current) || RULE.test(current) ||
          QUOTE.test(current) || ITEM.test(current) || TABLE_ROW.test(current)) break;
      paragraph.push(current.trim());
      index += 1;
    }
    blocks.push(<p key={key()} style={styles.paragraph}>{renderInline(paragraph.join(" "), key())}</p>);
  }
  return blocks;
}

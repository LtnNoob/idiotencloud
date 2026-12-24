"use client";
// Kleiner, sicherer Markdown-Renderer (ohne rohes HTML): Überschriften, Absätze, Listen, Aufgaben,
// Code-Blöcke, Zitate, Trennlinien, fett/kursiv/durchgestrichen, Inline-Code, Links (nur http/https/mailto).
import type { ReactNode } from "react";

type Block =
  | { t: "h"; level: number; text: string; line: number }
  | { t: "p"; text: string; line: number }
  | { t: "code"; text: string; lang: string; line: number }
  | { t: "quote"; text: string; line: number }
  | { t: "hr"; line: number }
  | { t: "table"; head: string[]; align: ("left" | "center" | "right" | undefined)[]; rows: string[][]; line: number }
  | { t: "list"; ordered: boolean; items: { text: string; task?: boolean; done?: boolean; line: number }[]; line: number };

/** Tabellenzeile "| a | b |" in Zellen (ohne äussere Striche; "\|" bleibt Text) */
const cells = (l: string) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

export function parseMarkdown(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    const fence = /^(\s*)(```|~~~)\s*([\w-]*)/.exec(l);
    if (fence) {
      const start = i;
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith(fence[2])) body.push(lines[i++]);
      i++;
      out.push({ t: "code", text: body.join("\n"), lang: fence[3], line: start });
      continue;
    }
    const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l);
    if (h) { out.push({ t: "h", level: h[1].length, text: h[2], line: i }); i++; continue; }
    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(l)) { out.push({ t: "hr", line: i }); i++; continue; }
    if (TABLE_ROW.test(l) && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      const start = i;
      const head = cells(l);
      const align = cells(lines[i + 1]).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : undefined));
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && TABLE_ROW.test(lines[i])) rows.push(cells(lines[i++]));
      out.push({ t: "table", head, align, rows, line: start });
      continue;
    }
    if (/^\s*>/.test(l)) {
      const start = i;
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ""));
      out.push({ t: "quote", text: body.join(" "), line: start });
      continue;
    }
    const li = /^\s*([-*+]|\d+[.)])\s+/.exec(l);
    if (li) {
      const ordered = /\d/.test(li[1]);
      const items: { text: string; task?: boolean; done?: boolean; line: number }[] = [];
      const start = i;
      while (i < lines.length) {
        const m = /^\s*([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
        if (!m || /\d/.test(m[1]) !== ordered) break;
        const task = /^\[([ xX])\]\s+(.*)$/.exec(m[2]);
        items.push(task ? { text: task[2], task: true, done: task[1] !== " ", line: i } : { text: m[2], line: i });
        i++;
      }
      out.push({ t: "list", ordered, items, line: start });
      continue;
    }
    const start = i;
    const body: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|\s*```|\s*~~~|\s*>|\s*([-*+]|\d+[.)])\s+)/.test(lines[i])
      && !(TABLE_ROW.test(lines[i]) && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]))) body.push(lines[i++]);
    if (!body.length) { out.push({ t: "p", text: lines[i++], line: start }); continue; }
    out.push({ t: "p", text: body.join("\n"), line: start });
  }
  return out;
}

const SAFE_URL = /^(https?:|mailto:)/i;

/** Inline-Auszeichnung als React-Knoten (kein HTML). */
export function inline(text: string, key = "i"): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*|__[^_]+__)|(\*[^*\s][^*]*\*|_[^_\s][^_]*_)|(~~[^~]+~~)|(\[([^\]]+)\]\(([^)\s]+)\))|(https?:\/\/[^\s)]+)/g;
  let last = 0;
  let n = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = `${key}-${n++}`;
    if (m[1]) out.push(<code key={k}>{m[1].slice(1, -1)}</code>);
    else if (m[2]) out.push(<strong key={k}>{inline(m[2].slice(2, -2), k)}</strong>);
    else if (m[3]) out.push(<em key={k}>{inline(m[3].slice(1, -1), k)}</em>);
    else if (m[4]) out.push(<del key={k}>{inline(m[4].slice(2, -2), k)}</del>);
    else if (m[5]) {
      const href = m[7];
      out.push(SAFE_URL.test(href) ? <a key={k} href={href} target="_blank" rel="noopener noreferrer">{inline(m[6], k)}</a> : <span key={k}>{m[6]}</span>);
    } else if (m[8]) out.push(<a key={k} href={m[8]} target="_blank" rel="noopener noreferrer">{m[8]}</a>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Markdown({ src, onToggleTask, className, skipFirstHeading, code }: {
  src: string; onToggleTask?: (line: number, done: boolean) => void; className?: string; skipFirstHeading?: boolean;
  /** eigene Darstellung für Code-Blöcke (z. B. mit Hervorhebung und Kopierknopf) */
  code?: (text: string, lang: string) => ReactNode;
}) {
  let blocks = parseMarkdown(src);
  if (skipFirstHeading && blocks[0]?.t === "h" && blocks[0].level === 1) blocks = blocks.slice(1);
  return (
    <div className={className}>
      {blocks.map((b, i) => {
        switch (b.t) {
          case "h": {
            const H = (`h${Math.min(6, b.level + 1)}`) as "h2";
            return <H key={i}>{inline(b.text, `h${i}`)}</H>;
          }
          case "p":
            return <p key={i}>{b.text.split("\n").flatMap((ln, j) => (j ? [<br key={`br${j}`} />, ...inline(ln, `p${i}-${j}`)] : inline(ln, `p${i}-${j}`)))}</p>;
          case "code":
            return code ? <div key={i}>{code(b.text, b.lang)}</div> : <pre key={i} data-lang={b.lang || undefined}><code>{b.text}</code></pre>;
          case "table":
            return (
              <div key={i} className="ic-md-table">
                <table>
                  <thead><tr>{b.head.map((c, j) => <th key={j} style={{ textAlign: b.align[j] }}>{inline(c, `th${i}-${j}`)}</th>)}</tr></thead>
                  <tbody>{b.rows.map((r, k) => <tr key={k}>{b.head.map((_, j) => <td key={j} style={{ textAlign: b.align[j] }}>{inline(r[j] ?? "", `td${i}-${k}-${j}`)}</td>)}</tr>)}</tbody>
                </table>
              </div>
            );
          case "quote":
            return <blockquote key={i}>{inline(b.text, `q${i}`)}</blockquote>;
          case "hr":
            return <hr key={i} />;
          case "list": {
            const L = b.ordered ? "ol" : "ul";
            const tasks = b.items.every((x) => x.task);
            return (
              <L key={i} data-tasks={tasks || undefined}>
                {b.items.map((it, j) => (
                  <li key={j} data-done={it.done || undefined}>
                    {it.task ? (
                      <label>
                        <input type="checkbox" checked={!!it.done} onChange={(e) => onToggleTask?.(it.line, e.target.checked)} disabled={!onToggleTask} />
                        <span>{inline(it.text, `l${i}-${j}`)}</span>
                      </label>
                    ) : inline(it.text, `l${i}-${j}`)}
                  </li>
                ))}
              </L>
            );
          }
        }
      })}
    </div>
  );
}

/** Titel einer Notiz: erste Überschrift oder erste Zeile. */
export function noteTitle(src: string, fallback: string): string {
  const h = /^#\s+(.+)$/m.exec(src);
  if (h) return h[1].trim();
  const first = src.split("\n").find((l) => l.trim());
  return first ? first.replace(/^[#>*\-\s]+/, "").slice(0, 80) : fallback;
}

/** Aufgabe in Zeile line ab-/anhaken. */
export function toggleTaskLine(src: string, line: number, done: boolean): string {
  const lines = src.split("\n");
  lines[line] = lines[line].replace(/\[([ xX])\]/, done ? "[x]" : "[ ]");
  return lines.join("\n");
}

// KQL-Teilmenge (Outlook-/Graph-Suche) -> IMAP-SEARCH-Kriterien. Dovecot beantwortet TEXT/BODY über den
// Volltextindex (fts flatcurve). Unterstützt: freie Wörter, "Phrasen", from: to: cc: bcc: participants:
// subject: body: hasattachment(s): isread: isflagged: category: importance:, received/sent mit : = >= <= > <,
// AND/OR/NOT (gross geschrieben), -Wort, Klammern. Unbekannte Eigenschaften werden als freier Text gesucht.
import { BadRequest } from "../errors.js";
import type { SearchCriteria } from "./types.js";

type Tok = { t: "word" | "phrase" | "lp" | "rp" | "op"; v: string; prop?: string; rel?: string; quoted?: boolean };

const PROP = /^([A-Za-z]+)(:|>=|<=|<>|=|>|<)(.*)$/;

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const readQuoted = (from: number): { v: string; next: number } => {
    let j = from + 1, v = "";
    while (j < src.length && src[j] !== '"') v += src[j++];
    return { v, next: j + 1 };
  };
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "(") { out.push({ t: "lp", v: c }); i++; continue; }
    if (c === ")") { out.push({ t: "rp", v: c }); i++; continue; }
    if (c === '"') { const r = readQuoted(i); out.push({ t: "phrase", v: r.v, quoted: true }); i = r.next; continue; }
    // Wort bis Leerraum/Klammer; Eigenschaft:"Wert mit Leerzeichen" zusammenhalten
    let j = i, w = "";
    while (j < src.length && !/[\s()]/.test(src[j])) {
      if (src[j] === '"') { const r = readQuoted(j); w += `"${r.v}"`; j = r.next; continue; }
      w += src[j++];
    }
    i = j;
    if (/^(AND|OR|NOT)$/.test(w)) { out.push({ t: "op", v: w }); continue; }
    let neg = false;
    if (w.startsWith("-") && w.length > 1) { neg = true; w = w.slice(1); }
    else if (w.startsWith("+") && w.length > 1) w = w.slice(1);
    if (neg) out.push({ t: "op", v: "NOT" });
    const m = PROP.exec(w);
    if (m && m[3] !== "") {
      const quoted = /^".*"$/.test(m[3]);
      out.push({ t: "word", v: quoted ? m[3].slice(1, -1) : m[3], prop: m[1].toLowerCase(), rel: m[2], quoted });
    } else {
      const quoted = /^".*"$/.test(w);
      out.push({ t: quoted ? "phrase" : "word", v: quoted ? w.slice(1, -1) : w, quoted });
    }
  }
  return out;
}

const HAS_ATT: SearchCriteria = { header: { "Content-Type": "multipart/mixed" } };
const HIGH: SearchCriteria = { or: [{ header: { Importance: "high" } }, { header: { "X-Priority": "1" } }] };
const LOW: SearchCriteria = { or: [{ header: { Importance: "low" } }, { header: { "X-Priority": "5" } }] };
const DAY = 86_400_000;

/** UND zweier Kriterien; gleiche Schlüssel -> NICHT(NICHT a ODER NICHT b). */
export function andCriteria(a: SearchCriteria, b: SearchCriteria): SearchCriteria {
  if (!Object.keys(a).length || a.all) return b;
  if (!Object.keys(b).length || b.all) return a;
  if (!Object.keys(a).some((k) => k in b)) return { ...a, ...b };
  return { not: { or: [{ not: a }, { not: b }] } };
}

function parseDay(v: string): Date | undefined {
  const s = v.trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(s);
  if (m) return new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) return new Date(Date.UTC(+m[3], +m[1] - 1, +m[2]));
  const now = new Date();
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (/^(today|heute)$/i.test(s)) return today;
  if (/^(yesterday|gestern)$/i.test(s)) return new Date(today.getTime() - DAY);
  return undefined;
}

const yes = (v: string) => /^(true|yes|ja|1)$/i.test(v);
const no = (v: string) => /^(false|no|nein|0)$/i.test(v);

function leaf(t: Tok, terms: string[]): SearchCriteria {
  const v = t.v;
  const text = (s: string): SearchCriteria => { if (s) terms.push(s); return { text: s }; };
  if (!t.prop) return text(v);
  const rel = t.rel ?? ":";
  switch (t.prop) {
    case "from": return { from: v };
    case "to": return { to: v };
    case "cc": return { cc: v };
    case "bcc": return { bcc: v };
    case "participants":
    case "recipients": return { or: [{ from: v }, { to: v }, { cc: v }] };
    case "subject": terms.push(v); return { subject: v };
    case "body": terms.push(v); return { body: v };
    case "hasattachment":
    case "hasattachments":
      if (yes(v)) return HAS_ATT;
      if (no(v)) return { not: HAS_ATT };
      break;
    case "isread":
      if (yes(v) || no(v)) return { seen: yes(v) };
      break;
    case "isflagged":
      if (yes(v) || no(v)) return { flagged: yes(v) };
      break;
    case "category":
    case "categories":
      return { keyword: v };
    case "importance": {
      const s = v.toLowerCase();
      if (s === "high") return HIGH;
      if (s === "low") return LOW;
      if (s === "normal") return { not: { or: [HIGH, LOW] } };
      break;
    }
    case "received":
    case "sent": {
      const d = parseDay(v);
      if (!d) throw BadRequest("search.expectsDate", { prop: t.prop });
      const next = new Date(d.getTime() + DAY);
      const sent = t.prop === "sent";
      const since = (x: Date): SearchCriteria => (sent ? { sentSince: x } : { since: x });
      const before = (x: Date): SearchCriteria => (sent ? { sentBefore: x } : { before: x });
      switch (rel) {
        case ":":
        case "=": return { ...since(d), ...before(next) };
        case ">=": return since(d);
        case ">": return since(next);
        case "<=": return before(next);
        case "<": return before(d);
        case "<>": return { not: { ...since(d), ...before(next) } };
      }
      break;
    }
  }
  // unbekannte Eigenschaft oder Wert: als Text suchen (wie Outlook)
  return text(`${t.prop}${rel}${v}`);
}

/** KQL -> Kriterien + Suchbegriffe (für die Hervorhebung im summary). */
export function kqlToCriteria(src: string): { criteria: SearchCriteria; terms: string[] } {
  // Graph: innere Anführungszeichen in $search="..." werden als \" geschrieben
  const toks = tokenize(src.replace(/\\"/g, '"'));
  const terms: string[] = [];
  let p = 0;
  const peek = () => toks[p];
  const unary = (): SearchCriteria => {
    const k = toks[p];
    if (!k) throw BadRequest("search.expressionMissing");
    if (k.t === "op" && k.v === "NOT") { p++; return { not: unary() }; }
    if (k.t === "lp") {
      p++;
      const e = orExpr();
      if (toks[p]?.t !== "rp") throw BadRequest("search.closingParen");
      p++;
      return e;
    }
    if (k.t === "rp" || k.t === "op") throw BadRequest("search.unexpectedToken", { token: k.v });
    p++;
    return leaf(k, terms);
  };
  const andExpr = (): SearchCriteria => {
    let l = unary();
    for (;;) {
      const k = peek();
      if (!k || k.t === "rp" || (k.t === "op" && k.v === "OR")) return l;
      if (k.t === "op" && k.v === "AND") p++;
      l = andCriteria(l, unary());
    }
  };
  const orExpr = (): SearchCriteria => {
    const parts = [andExpr()];
    while (peek()?.t === "op" && peek()!.v === "OR") { p++; parts.push(andExpr()); }
    return parts.length === 1 ? parts[0] : { or: parts.flatMap((c) => (Object.keys(c).length === 1 && c.or ? c.or : [c])) };
  };
  if (!toks.length) return { criteria: { all: true }, terms };
  const criteria = orExpr();
  if (p !== toks.length) throw BadRequest("search.trailing");
  return { criteria, terms };
}

/** summary wie Graph: Ausschnitt um den ersten Treffer, Treffer in <c0>…</c0>, Kürzungen als <ddd/>. */
export function summarize(text: string, terms: string[], max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const lower = flat.toLowerCase();
  const words = terms.flatMap((t) => [t, ...t.split(/\s+/)]).map((t) => t.trim()).filter((t) => t.length > 0);
  let at = -1;
  for (const w of words) { const i = lower.indexOf(w.toLowerCase()); if (i >= 0 && (at < 0 || i < at)) at = i; }
  let start = at < 0 ? 0 : Math.max(0, at - Math.floor(max / 3));
  if (start > 0) { const sp = flat.indexOf(" ", start); if (sp >= 0 && sp < at) start = sp + 1; }
  let cut = flat.slice(start, start + max);
  if (start + max < flat.length) { const sp = cut.lastIndexOf(" "); if (sp > max / 2) cut = cut.slice(0, sp); }
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const uniq = [...new Set(words.map((w) => w.toLowerCase()))].sort((a, b) => b.length - a.length);
  let out = uniq.length ? cut.replace(new RegExp(`(${uniq.map(esc).join("|")})`, "gi"), "<c0>$1</c0>") : cut;
  if (start > 0) out = "<ddd/>" + out;
  if (start + cut.length < flat.length) out += "<ddd/>";
  return out;
}

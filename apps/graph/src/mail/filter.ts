// Übersetzung OData $filter (FilterNode) -> IMAP-SEARCH-Kriterien.
// IMAP vergleicht Datumswerte nur tageweise (SINCE/BEFORE); die Suche liefert daher eine Obermenge,
// die exakte Uhrzeit-Grenze prüft exactDateFilter() danach auf dem INTERNALDATE.
import type { FilterNode } from "../lib/odata.js";
import { BadRequest } from "../errors.js";
import type { SearchCriteria } from "./types.js";

/** categories/any(c:c eq 'X') -> categories eq 'X' (der gemeinsame Parser kennt keine Lambdas). */
export function preprocessFilter(raw: string): string {
  return raw.replace(/([A-Za-z]+)\/any\(\s*(\w+)\s*:\s*\2\s+eq\s+('(?:[^']|'')*')\s*\)/g, "$1 eq $3");
}

const DAY = 24 * 60 * 60 * 1000;
const startOfDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

function asDate(v: unknown, field: string): Date {
  const d = new Date(String(v));
  if (typeof v !== "string" || Number.isNaN(d.getTime())) throw BadRequest("odata.filterExpectsDate", { field });
  return d;
}

function merge(a: SearchCriteria, b: SearchCriteria): SearchCriteria {
  const clash = Object.keys(a).some((k) => k in b);
  if (!clash) return { ...a, ...b };
  // A UND B = NICHT(NICHT A ODER NICHT B)
  return { not: { or: [{ not: a }, { not: b }] } };
}

const HIGH: SearchCriteria = { or: [{ header: { Importance: "high" } }, { header: { "X-Priority": "1" } }] };
const LOW: SearchCriteria = { or: [{ header: { Importance: "low" } }, { header: { "X-Priority": "5" } }] };

function leaf(n: Extract<FilterNode, { field: string }>): SearchCriteria {
  const f = n.field.toLowerCase();
  const v = n.value;
  const neg = n.op === "ne";
  const isEqLike = n.op === "eq" || n.op === "ne";
  const isText = n.op === "eq" || n.op === "contains" || n.op === "startswith" || n.op === "endswith";
  const maybeNot = (c: SearchCriteria): SearchCriteria => (neg ? { not: c } : c);

  const bool = (name: "seen" | "draft" | "flagged"): SearchCriteria => {
    if (!isEqLike || typeof v !== "boolean") throw BadRequest("odata.filterExpectsBoolean", { field: n.field });
    const b = neg ? !v : v;
    return name === "seen" ? { seen: b } : name === "draft" ? { draft: b } : { flagged: b };
  };

  switch (f) {
    case "isread":
      return bool("seen");
    case "isdraft":
      return bool("draft");
    case "flag/flagstatus": {
      if (!isEqLike) break;
      const flagged = String(v) === "flagged";
      return { flagged: neg ? !flagged : flagged };
    }
    case "from/emailaddress/address":
    case "from/emailaddress/name":
    case "sender/emailaddress/address":
    case "sender/emailaddress/name":
      if (isText) return { from: String(v) };
      if (neg) return { not: { from: String(v) } };
      break;
    case "subject":
      if (isText) return { subject: String(v) };
      if (neg) return { not: { subject: String(v) } };
      break;
    case "body/content":
      if (isText) return { body: String(v) };
      break;
    case "internetmessageid":
      if (isEqLike) return maybeNot({ header: { "Message-ID": String(v) } });
      break;
    case "categories":
      if (isEqLike) return neg ? { unKeyword: String(v) } : { keyword: String(v) };
      break;
    case "hasattachments": {
      if (!isEqLike || typeof v !== "boolean") break;
      const has: SearchCriteria = { header: { "Content-Type": "multipart/mixed" } };
      return (v !== neg) ? has : { not: has };
    }
    case "importance": {
      if (!isEqLike) break;
      const s = String(v).toLowerCase();
      const c = s === "high" ? HIGH : s === "low" ? LOW : s === "normal" ? { not: { or: [HIGH, LOW] } } : undefined;
      if (!c) throw BadRequest("odata.filterImportance");
      return maybeNot(c);
    }
    case "receiveddatetime":
    case "createddatetime":
    case "sentdatetime": {
      const sent = f === "sentdatetime";
      const d = asDate(v, n.field);
      const since = startOfDay(d);
      const beforeIncl = new Date(startOfDay(d).getTime() + DAY); // Tag von d eingeschlossen
      const from: SearchCriteria = sent ? { sentSince: since } : { since };
      const to: SearchCriteria = sent ? { sentBefore: beforeIncl } : { before: beforeIncl };
      switch (n.op) {
        case "ge":
        case "gt":
          return from;
        case "le":
        case "lt":
          return to;
        case "eq":
          return { ...from, ...to };
        case "ne":
          return {};
        default:
          break; // übrige Operatoren: Fehler unten
      }
      break;
    }
  }
  throw BadRequest("odata.filterFieldOpUnsupported", { field: n.field, op: n.op });
}

export function filterToCriteria(n: FilterNode): SearchCriteria {
  switch (n.op) {
    case "and":
      return merge(filterToCriteria(n.left), filterToCriteria(n.right));
    case "or": {
      const parts = [filterToCriteria(n.left), filterToCriteria(n.right)].flatMap((c) =>
        Object.keys(c).length === 1 && c.or ? c.or : [c],
      );
      return { or: parts };
    }
    case "not":
      return { not: filterToCriteria(n.expr) };
    default:
      return leaf(n);
  }
}

/**
 * Exakte Prüfung der Datumsgrenzen für receivedDateTime/createdDateTime, soweit sie in der obersten
 * UND-Kette stehen (dort ist eine nachträgliche Einschränkung immer korrekt).
 */
export function exactDateFilter(n: FilterNode | undefined): (d: Date) => boolean {
  const checks: ((d: Date) => boolean)[] = [];
  const walk = (x: FilterNode) => {
    if (x.op === "and") { walk(x.left); walk(x.right); return; }
    if ("field" in x && /^(receiveddatetime|createddatetime)$/i.test(x.field)) {
      const t = asDate(x.value, x.field).getTime();
      if (x.op === "ge") checks.push((d) => d.getTime() >= t);
      if (x.op === "gt") checks.push((d) => d.getTime() > t);
      if (x.op === "le") checks.push((d) => d.getTime() <= t);
      if (x.op === "lt") checks.push((d) => d.getTime() < t);
      if (x.op === "eq") checks.push((d) => d.getTime() === t);
      if (x.op === "ne") checks.push((d) => d.getTime() !== t);
    }
  };
  if (n) walk(n);
  return (d) => checks.every((c) => c(d));
}

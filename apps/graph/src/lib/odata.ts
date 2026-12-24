// OData-Abfrageparameter wie bei Microsoft Graph: $top, $skip, $skiptoken, $select, $orderby, $filter, $count, $search.
// $filter wird als einfacher Ausdrucksbaum geliefert; jede Quelle übersetzt ihn selbst (IMAP SEARCH, CalDAV, LibreGraph …).
import { BadRequest } from "../errors.js";

export type FilterNode =
  | { op: "and" | "or"; left: FilterNode; right: FilterNode }
  | { op: "not"; expr: FilterNode }
  | { op: "eq" | "ne" | "gt" | "ge" | "lt" | "le"; field: string; value: string | number | boolean | null }
  | { op: "startswith" | "contains" | "endswith"; field: string; value: string };

export interface ODataQuery {
  top?: number;
  skip: number;
  skiptoken?: string;
  select?: string[];
  orderby?: { field: string; desc: boolean }[];
  filter?: FilterNode;
  count: boolean;
  search?: string;
  expand?: string[];
}

export function parseOData(q: Record<string, unknown>, maxTop = 1000): ODataQuery {
  const s = (k: string) => (typeof q[k] === "string" ? (q[k] as string) : undefined);
  const top = s("$top") !== undefined ? Number(s("$top")) : undefined;
  if (top !== undefined && (!Number.isInteger(top) || top < 0 || top > maxTop)) throw BadRequest("odata.topRange", { max: maxTop });
  const skip = s("$skip") !== undefined ? Number(s("$skip")) : 0;
  if (!Number.isInteger(skip) || skip < 0) throw BadRequest("request.invalidValue", { name: "$skip" });
  return {
    top,
    skip,
    skiptoken: s("$skiptoken"),
    select: s("$select")?.split(",").map((x) => x.trim()).filter(Boolean),
    expand: s("$expand")?.split(",").map((x) => x.trim()).filter(Boolean),
    orderby: s("$orderby")
      ?.split(",")
      .map((p) => p.trim().split(/\s+/))
      .map(([field, dir]) => ({ field, desc: (dir ?? "asc").toLowerCase() === "desc" })),
    filter: s("$filter") ? parseFilter(s("$filter")!) : undefined,
    count: s("$count") === "true",
    search: s("$search")?.replace(/^"(.*)"$/, "$1"),
  };
}

// --- kleiner $filter-Parser (Teilmenge: eq ne gt ge lt le, and or not, startswith/contains/endswith, Klammern)
type Tok = { t: "id" | "str" | "num" | "lp" | "rp" | "comma" | "kw"; v: string };
function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "(") { out.push({ t: "lp", v: c }); i++; continue; }
    if (c === ")") { out.push({ t: "rp", v: c }); i++; continue; }
    if (c === ",") { out.push({ t: "comma", v: c }); i++; continue; }
    if (c === "'") {
      let j = i + 1, v = "";
      while (j < src.length) { if (src[j] === "'" && src[j + 1] === "'") { v += "'"; j += 2; continue; } if (src[j] === "'") break; v += src[j++]; }
      if (src[j] !== "'") throw BadRequest("odata.filterUnterminatedString");
      out.push({ t: "str", v }); i = j + 1; continue;
    }
    const m = /^[A-Za-z0-9_./:+\-]+/.exec(src.slice(i));
    if (!m) throw BadRequest("odata.filterUnexpectedChar", { char: c });
    const w = m[0];
    if (/^-?\d+(\.\d+)?$/.test(w)) out.push({ t: "num", v: w });
    else if (/^(eq|ne|gt|ge|lt|le|and|or|not|true|false|null)$/i.test(w)) out.push({ t: "kw", v: w.toLowerCase() });
    else out.push({ t: "id", v: w });
    i += w.length;
  }
  return out;
}

export function parseFilter(src: string): FilterNode {
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const take = () => toks[p++];
  const expectT = (t: Tok["t"]) => { const k = take(); if (!k || k.t !== t) throw BadRequest("odata.filterSyntax"); return k; };
  const value = (): string | number | boolean | null => {
    const k = take();
    if (!k) throw BadRequest("odata.filterValueMissing");
    if (k.t === "str") return k.v;
    if (k.t === "num") return Number(k.v);
    if (k.t === "kw" && k.v === "true") return true;
    if (k.t === "kw" && k.v === "false") return false;
    if (k.t === "kw" && k.v === "null") return null;
    if (k.t === "id") return k.v; // z. B. Datum 2026-11-01T00:00:00Z
    throw BadRequest("odata.filterValueInvalid");
  };
  const primary = (): FilterNode => {
    const k = peek();
    if (!k) throw BadRequest("odata.filterExpressionMissing");
    if (k.t === "kw" && k.v === "not") { take(); return { op: "not", expr: primary() }; }
    if (k.t === "lp") { take(); const e = orExpr(); expectT("rp"); return e; }
    if (k.t === "id" && /^(startswith|contains|endswith)$/i.test(k.v) && toks[p + 1]?.t === "lp") {
      const fn = take().v.toLowerCase() as "startswith" | "contains" | "endswith";
      expectT("lp"); const field = expectT("id").v; expectT("comma"); const v = value(); expectT("rp");
      return { op: fn, field, value: String(v) };
    }
    const field = expectT("id").v;
    const opk = take();
    if (!opk || opk.t !== "kw" || !/^(eq|ne|gt|ge|lt|le)$/.test(opk.v)) throw BadRequest("odata.filterOperatorExpected");
    return { op: opk.v as "eq", field, value: value() };
  };
  const andExpr = (): FilterNode => { let l = primary(); while (peek()?.t === "kw" && peek()!.v === "and") { take(); l = { op: "and", left: l, right: primary() }; } return l; };
  const orExpr = (): FilterNode => { let l = andExpr(); while (peek()?.t === "kw" && peek()!.v === "or") { take(); l = { op: "or", left: l, right: andExpr() }; } return l; };
  const e = orExpr();
  if (p !== toks.length) throw BadRequest("odata.filterTrailing");
  return e;
}

/** Antwort einer Liste im Graph-Format inkl. @odata.nextLink. */
export function page<T>(opts: { baseUrl: string; path: string; items: T[]; query: ODataQuery; total?: number; context?: string; nextSkip?: number | null }) {
  const out: Record<string, unknown> = {};
  if (opts.context) out["@odata.context"] = opts.context;
  if (opts.query.count && opts.total !== undefined) out["@odata.count"] = opts.total;
  out.value = opts.query.select ? opts.items.map((i) => pick(i as Record<string, unknown>, opts.query.select!)) : opts.items;
  if (opts.nextSkip != null) {
    const u = new URL(opts.path, opts.baseUrl);
    if (opts.query.top !== undefined) u.searchParams.set("$top", String(opts.query.top));
    u.searchParams.set("$skip", String(opts.nextSkip));
    if (opts.query.select) u.searchParams.set("$select", opts.query.select.join(","));
    out["@odata.nextLink"] = u.toString();
  }
  return out;
}

export function pick(o: Record<string, unknown>, fields: string[]) {
  const r: Record<string, unknown> = {};
  for (const k of Object.keys(o)) if (k === "id" || k.startsWith("@odata") || fields.includes(k)) r[k] = o[k];
  return r;
}

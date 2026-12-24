// $filter/$orderby/$skip/$top auf bereits abgebildete Graph-Objekte anwenden (Quelle liefert ganze Sammlungen).
import { BadRequest } from "../errors.js";
import type { FilterNode, ODataQuery } from "../lib/odata.js";

function get(o: unknown, path: string): unknown {
  let cur: unknown = o;
  for (const k of path.split("/")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}(T|$)/.test(v);
const dateMs = (s: string) => Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(s) ? s : s.replace(/\.(\d{3})\d*$/, ".$1") + (s.includes("T") ? "Z" : "T00:00:00Z"));

export function compare(a: unknown, b: unknown): number {
  if (isDate(a) && isDate(b)) return dateMs(a) - dateMs(b);
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" || typeof b === "boolean") return Number(a) - Number(b);
  if (a === null || a === undefined) return b === null || b === undefined ? 0 : -1;
  if (b === null || b === undefined) return 1;
  return String(a).localeCompare(String(b));
}

export function evalFilter(n: FilterNode, o: unknown): boolean {
  switch (n.op) {
    case "and": return evalFilter(n.left, o) && evalFilter(n.right, o);
    case "or": return evalFilter(n.left, o) || evalFilter(n.right, o);
    case "not": return !evalFilter(n.expr, o);
    case "startswith": case "contains": case "endswith": {
      const v = get(o, n.field);
      const vals = Array.isArray(v) ? v.map(String) : [String(v ?? "")];
      const x = n.value.toLowerCase();
      return vals.some((s) => (n.op === "startswith" ? s.toLowerCase().startsWith(x) : n.op === "endswith" ? s.toLowerCase().endsWith(x) : s.toLowerCase().includes(x)));
    }
    default: {
      const v = get(o, n.field);
      if (n.op === "eq" && Array.isArray(v)) return v.some((x) => compare(x, n.value) === 0);
      const c = compare(v, n.value);
      switch (n.op) {
        case "eq": return c === 0;
        case "ne": return c !== 0;
        case "gt": return c > 0;
        case "ge": return c >= 0;
        case "lt": return c < 0;
        case "le": return c <= 0;
      }
    }
  }
  throw BadRequest("odata.filterNotEvaluable");
}

export function applyQuery<T>(all: T[], q: ODataQuery, defaultTop = 10, defaultOrder?: (a: T, b: T) => number) {
  let items = q.filter ? all.filter((o) => evalFilter(q.filter!, o)) : [...all];
  if (q.orderby?.length) {
    items.sort((a, b) => {
      for (const { field, desc } of q.orderby!) {
        const c = compare(get(a, field), get(b, field));
        if (c) return desc ? -c : c;
      }
      return 0;
    });
  } else if (defaultOrder) items.sort(defaultOrder);
  const total = items.length;
  const top = q.top ?? defaultTop;
  const slice = items.slice(q.skip, q.skip + top);
  const nextSkip = q.skip + top < total ? q.skip + top : null;
  items = slice;
  return { items, total, nextSkip };
}

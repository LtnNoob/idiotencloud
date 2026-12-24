import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFilter, parseOData } from "../lib/odata.js";

test("$filter: Vergleich, and, Funktion", () => {
  const f = parseFilter("isRead eq false and startswith(subject,'Rechnung')");
  assert.deepEqual(f, { op: "and", left: { op: "eq", field: "isRead", value: false }, right: { op: "startswith", field: "subject", value: "Rechnung" } });
});

test("$filter: Datum, Klammern, or, not", () => {
  const f = parseFilter("(receivedDateTime ge 2026-11-01T00:00:00Z or importance eq 'high') and not isDraft eq true");
  assert.equal(f.op, "and");
});

test("$top/$skip/$select/$orderby", () => {
  const q = parseOData({ $top: "10", $skip: "20", $select: "id,subject", $orderby: "receivedDateTime desc", $count: "true" });
  assert.equal(q.top, 10); assert.equal(q.skip, 20); assert.deepEqual(q.select, ["id", "subject"]);
  assert.deepEqual(q.orderby, [{ field: "receivedDateTime", desc: true }]); assert.equal(q.count, true);
});

test("ungültiges $top", () => {
  assert.throws(() => parseOData({ $top: "-1" }));
});

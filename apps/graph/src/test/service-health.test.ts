// Dienstzustand wie Microsoft (/admin/serviceAnnouncement/healthOverviews): je Dienst eine Probe, nur für Admins.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.PUBLIC_URL = "https://graph.test";
delete process.env.GRAPH_ADMIN_GROUPS;
const { buildApp } = await import("../app.js");
const { installFakes, testCaller } = await import("../files/testing.js");
const { setAuthenticator } = await import("../files/runtime.js");
const { addServiceProbe, clearServiceProbes, serviceHealth, SLOW_MS } = await import("../lib/health.js");

let app: Awaited<ReturnType<typeof buildApp>>;
const URL = "/v1.0/admin/serviceAnnouncement/healthOverviews";
before(async () => { app = await buildApp(); });
after(async () => { await app.close(); clearServiceProbes(); });
beforeEach(() => {
  installFakes();
  clearServiceProbes();
  addServiceProbe({ id: "mail", service: "Mail", product: "Mailcow", run: async () => "Mailcow 2026-10" });
  addServiceProbe({ id: "files", service: "Files and spaces", product: "OpenCloud", run: async () => { throw new Error("HTTP 502"); } });
  setAuthenticator(async () => ({ ...testCaller, groups: ["/plattform-admins"] }));
});

test("healthOverviews: je Dienst Status, Unterbau, Angabe; gestört = serviceInterruption", async () => {
  const r = await app.inject({ method: "GET", url: URL });
  assert.equal(r.statusCode, 200, r.body);
  const v = r.json().value as Record<string, unknown>[];
  const mail = v.find((x) => x.id === "mail")!;
  const files = v.find((x) => x.id === "files")!;
  assert.equal(mail.status, "serviceOperational");
  assert.equal(mail["@idiotencloud.product"], "Mailcow");
  assert.equal(mail["@wolke.exampletail"], "Mailcow 2026-10");
  assert.equal(files.status, "serviceInterruption");
  assert.equal(files["@wolke.exampletail"], "HTTP 502");
  const one = await app.inject({ method: "GET", url: `${URL}/Mail` });
  assert.equal(one.statusCode, 200);
  assert.equal(one.json().id, "mail");
  assert.equal((await app.inject({ method: "GET", url: `${URL}/unbekannt` })).statusCode, 404);
});

test("healthOverviews nur für Admins (403)", async () => {
  setAuthenticator(async () => testCaller);
  const r = await app.inject({ method: "GET", url: URL });
  assert.equal(r.statusCode, 403);
  assert.equal(r.json().error.code, "Authorization_RequestDenied");
});

test("serviceHealth: langsam = serviceDegradation, Zeitgrenze = Störung, Zwischenspeicher teilt einen Lauf", async () => {
  clearServiceProbes();
  let t = 0;
  let runs = 0;
  addServiceProbe({ id: "zaeh", service: "Slow", product: "X", run: async () => { runs++; t += SLOW_MS + 1; } });
  addServiceProbe({ id: "haengt", service: "Hangs", product: "Y", run: () => new Promise(() => {}) });
  const now = () => t;
  const [a, b] = await Promise.all([serviceHealth({ now, timeoutMs: 20 }), serviceHealth({ now, timeoutMs: 20 })]);
  assert.equal(a, b, "gleichzeitige Abfragen teilen sich einen Lauf");
  assert.equal(a.find((x) => x.id === "zaeh")!.status, "serviceDegradation");
  const h = a.find((x) => x.id === "haengt")!;
  assert.equal(h.status, "serviceInterruption");
  assert.equal(h.detail, "Zeitüberschreitung");
  await serviceHealth({ now, timeoutMs: 20 });
  assert.equal(runs, 1, "innerhalb von maxAgeMs aus dem Zwischenspeicher");
});

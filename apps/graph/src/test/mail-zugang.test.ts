// Mail-Zugang der Graph im Admin Center (/v1.0/admin/idiotencloud/mailAccess): Standard ist ein App-Passwort je
// Anmeldung; der Dauer-Zugang ist aus und lässt sich nur von Admins, nur aus der Oberfläche und nur mit ausdrücklich
// bestätigter Warnung einschalten. Wer den Dauer-Zugang braucht (Abo auf Mail), erfährt es vorher.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.PUBLIC_URL = "https://graph.test";
delete process.env.GRAPH_ADMIN_GROUPS;
delete process.env.GRAPH_TRUSTED_CLIENTS;
const { buildApp } = await import("../app.js");
const { installFakes, testCaller } = await import("../files/testing.js");
const { setAuthenticator } = await import("../files/runtime.js");
const { MemoryKv, setKvStore } = await import("../lib/store.js");
const { clearEinstellungenCache, mailDauerZugang, setMailDauerZugangFest } = await import("../lib/einstellungen.js");
const { setMailZugangBetrieb } = await import("../backend/mailzugang.js");
const { services, setServices } = await import("../lib/services.js");
const subs = await import("../lib/subscriptions.js");
type MailZugaenge = import("../backend/mailzugang.js").MailZugaenge;

let app: Awaited<ReturnType<typeof buildApp>>;
const URL = "/v1.0/admin/idiotencloud/mailAccess";
const admin = { ...testCaller, username: "chefin", groups: ["/plattform-admins"] };
before(async () => { app = await buildApp(); });
after(async () => { await app.close(); setMailZugangBetrieb(undefined); });
beforeEach(() => {
  installFakes();
  setKvStore(new MemoryKv());
  clearEinstellungenCache();
  setMailDauerZugangFest(undefined);
  setMailZugangBetrieb(undefined);
  subs.setSubscriptionStore(new subs.MemoryStore());
  setAuthenticator(async () => admin);
});

const patch = (payload: unknown) => app.inject({ method: "PATCH", url: URL, payload: payload as Record<string, unknown> });

test("Standard ist aus; Lesen und Umschalten nur für Admins, nicht für Anwendungen, nicht über einen angebundenen Client", async () => {
  const r = await app.inject({ method: "GET", url: URL });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { "@odata.context": "$metadata#admin/idiotencloud/mailAccess", standingAccessEnabled: false, lastModifiedDateTime: null, lastModifiedBy: null, subscriptionsNeedingStandingAccess: 0, sessionPasswords: 0 });
  for (const wer of [
    testCaller, // kein Admin
    { ...admin, app: { clientId: "x", roles: ["ServiceHealth.Read.All", "User.ReadWrite.All"] } }, // Anwendung
    { ...admin, claims: { ...admin.claims, azp: "claude-connector" } }, // Admin, aber über einen angebundenen Client (MCP)
  ]) {
    setAuthenticator(async () => wer as typeof testCaller);
    assert.equal((await app.inject({ method: "GET", url: URL })).statusCode, 403);
    assert.equal((await patch({ standingAccessEnabled: true, acknowledgeRisk: true })).statusCode, 403);
  }
  assert.equal(await mailDauerZugang(), false);
});

test("Einschalten nur mit bestätigter Warnung; Ausschalten ohne; wer und wann wird festgehalten; Aufräumen läuft an", async () => {
  const aufgeraeumt: string[] = [];
  setMailZugangBetrieb({
    zugaenge: { anzahl: async () => 3, entferneAlleSitzungen: async (a: string) => { aufgeraeumt.push(`sitzungen: ${a}`); return 3; } } as unknown as MailZugaenge,
    dauerPasswoerterEntfernen: async (a) => { aufgeraeumt.push(`dauer: ${a}`); return 2; },
  });
  assert.equal((await patch({})).statusCode, 400);
  assert.equal((await patch({ standingAccessEnabled: "ja" })).statusCode, 400);
  for (const b of [{ standingAccessEnabled: true }, { standingAccessEnabled: true, acknowledgeRisk: "true" }, { standingAccessEnabled: true, acknowledgeRisk: false }]) {
    const r = await patch(b);
    assert.equal(r.statusCode, 400, JSON.stringify(b));
    assert.match(r.json().error.message, /acknowledgeRisk/);
  }
  assert.equal(await mailDauerZugang(), false);
  assert.deepEqual(aufgeraeumt, []);

  const ein = await patch({ standingAccessEnabled: true, acknowledgeRisk: true });
  assert.equal(ein.statusCode, 200, ein.body);
  assert.equal(ein.json().standingAccessEnabled, true);
  assert.equal(ein.json().lastModifiedBy, "chefin");
  assert.ok(Date.parse(ein.json().lastModifiedDateTime) > Date.now() - 5000);
  assert.equal(ein.json().sessionPasswords, 3);
  assert.equal(await mailDauerZugang(), true);
  // dieselbe Einstellung gilt für eine frisch gestartete Instanz (gemeinsame Ablage, kein eigener Zwischenspeicher)
  clearEinstellungenCache();
  assert.equal(await mailDauerZugang(), true);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(aufgeraeumt, ["sitzungen: dauer-zugang eingeschaltet"]);
  // noch einmal einschalten: nichts ändert sich, kein zweites Aufräumen (und die Bestätigung ist dann egal)
  assert.equal((await patch({ standingAccessEnabled: true })).statusCode, 200);
  await new Promise((r) => setImmediate(r));
  assert.equal(aufgeraeumt.length, 1);

  const aus = await patch({ standingAccessEnabled: false });
  assert.equal(aus.statusCode, 200);
  assert.equal(aus.json().standingAccessEnabled, false);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(aufgeraeumt, ["sitzungen: dauer-zugang eingeschaltet", "dauer: dauer-zugang ausgeschaltet"]);
});

test("Abo auf Mail braucht den Dauer-Zugang: ist er aus, sagt es die Graph beim Anlegen (403); Laufwerks-Abos nicht betroffen", async () => {
  // Dienste wie im Betrieb: sie kennen die Einstellung (Attrappen ohne standingMailAccess schränken nichts ein)
  const basis = services();
  setServices({ ...basis, mail: basis.mail, dav: basis.dav, opencloud: basis.opencloud, opencloudFor: basis.opencloudFor, directory: basis.directory, standingMailAccess: () => mailDauerZugang() });
  subs.setFetch(async (u) => new Response(new globalThis.URL(String(u)).searchParams.get("validationToken") ?? "", { status: 200 }));
  setAuthenticator(async () => testCaller);
  const create = (resource: string) => app.inject({
    method: "POST", url: "/v1.0/subscriptions",
    payload: { changeType: "updated", notificationUrl: "https://hook.example/n", resource, expirationDateTime: new Date(Date.now() + 3600_000).toISOString() },
  });
  for (const r of ["me/messages", "me/events", "me/contacts"]) {
    const x = await create(r);
    assert.equal(x.statusCode, 403, `${r}: ${x.body}`);
    assert.equal(x.json().error.code, "ErrorAccessDenied");
    assert.match(x.json().error.message, /standing access/);
  }
  assert.equal((await subs.subscriptionStore().all()).length, 0, "kein Abo angenommen, das nie etwas meldet");
  // vorhandene Abos auf Mail zählt die Admin-Ansicht als betroffen
  const alt = { id: "alt", ownerId: testCaller.id, creatorId: testCaller.id, resource: "me/messages", changeType: "created", notificationUrl: "https://hook.example/n", expirationDateTime: new Date(Date.now() + 3600_000).toISOString(), latestSupportedTlsVersion: "v1_2" };
  await subs.subscriptionStore().create(alt);
  await subs.subscriptionStore().create({ ...alt, id: "abgelaufen", expirationDateTime: new Date(Date.now() - 1000).toISOString() });
  await subs.subscriptionStore().create({ ...alt, id: "laufwerk", resource: "me/drive/root", changeType: "updated" });
  setAuthenticator(async () => admin);
  assert.equal((await app.inject({ method: "GET", url: URL })).json().subscriptionsNeedingStandingAccess, 1);
});

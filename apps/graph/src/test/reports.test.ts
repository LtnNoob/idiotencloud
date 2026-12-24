// Berichte wie Microsoft: getMailboxUsageDetail (Mailcow) und getOneDriveUsageAccountDetail (OpenCloud), nur für Admins.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.PUBLIC_URL = "https://graph.test";
delete process.env.GRAPH_ADMIN_GROUPS;
const { buildApp } = await import("../app.js");
const { installFakes, testCaller } = await import("../files/testing.js");
const { services, setServices } = await import("../lib/services.js");
const { setAuthenticator } = await import("../files/runtime.js");
type FakeHttp = import("../files/testing.js").FakeHttp;

let app: Awaited<ReturnType<typeof buildApp>>;
let f: FakeHttp;
before(async () => { app = await buildApp(); });
after(async () => { await app.close(); });
beforeEach(() => {
  f = installFakes();
  setServices({
    ...services(),
    mailboxUsage: async () => [
      { address: "alex@wolke.example", displayName: "Alex", active: true, quota: 1073741824, used: 52428800, items: 120, created: "2026-01-02 10:00:00", lastActivity: "2026-11-03T08:00:00.000Z" },
      { address: "frei@wolke.example", displayName: "Frei", active: false, quota: 0, used: 0, items: 0, created: null, lastActivity: null },
    ],
  });
  setAuthenticator(async () => ({ ...testCaller, groups: ["/plattform-admins"] }));
  f.on("GET", "/graph/v1.0/drives", { body: { value: [
    { id: "p1", driveType: "personal", owner: { user: { id: "oc-alex", displayName: "Alex" } }, quota: { total: 10737418240, used: 2147483648, state: "normal" }, lastModifiedDateTime: "2026-11-02T10:00:00Z" },
    { id: "s1", driveType: "project", owner: { user: { id: "x" } }, quota: { total: 0, used: 5 } },
    { id: "p2", driveType: "personal", owner: { user: { id: "oc-unbekannt", displayName: "Jemand" } }, quota: { total: 0, used: 1 } },
  ] } });
  f.on("GET", /^\/admin\/realms\/idiotencloud\/users/, { body: [{ id: testCaller.id, username: "alex", email: "alex@wolke.example", attributes: { opencloud_user_id: ["oc-alex"] } }] });
});

test("getMailboxUsageDetail: Kontingent und Belegung je Postfach (0 = unbegrenzt -> null)", async () => {
  const r = await app.inject({ method: "GET", url: "/v1.0/reports/getMailboxUsageDetail(period='D7')" });
  assert.equal(r.statusCode, 200, r.body);
  const [a, b] = r.json().value;
  assert.equal(a.userPrincipalName, "alex@wolke.example");
  assert.equal(a.storageUsedInBytes, 52428800);
  assert.equal(a.prohibitSendReceiveQuotaInBytes, 1073741824);
  assert.equal(a.itemCount, 120);
  assert.equal(a.createdDate, "2026-01-02");
  assert.equal(a.lastActivityDate, "2026-11-03");
  assert.equal(a.reportPeriod, "7");
  assert.equal(b.prohibitSendReceiveQuotaInBytes, null);
  assert.equal(b["@idiotencloud.active"], false);
});

test("getOneDriveUsageAccountDetail: persönliche Laufwerke, Besitzer über opencloud_user_id", async () => {
  const r = await app.inject({ method: "GET", url: "/v1.0/reports/getOneDriveUsageAccountDetail(period='D30')" });
  assert.equal(r.statusCode, 200, r.body);
  const v = r.json().value;
  assert.equal(v.length, 2, "nur persönliche Laufwerke");
  assert.equal(v[0].ownerPrincipalName, "alex@wolke.example");
  assert.equal(v[0]["@idiotencloud.ownerId"], testCaller.id);
  assert.equal(v[0].storageAllocatedInBytes, 10737418240);
  assert.equal(v[0].storageUsedInBytes, 2147483648);
  assert.equal(v[1].ownerPrincipalName, null);
  assert.equal(v[1].storageAllocatedInBytes, null, "unbegrenzt");
});

test("Berichte nur für Admins (403), unbekannter Bericht 404, falscher Zeitraum 400", async () => {
  setAuthenticator(async () => testCaller);
  const r = await app.inject({ method: "GET", url: "/v1.0/reports/getMailboxUsageDetail(period='D7')" });
  assert.equal(r.statusCode, 403);
  assert.equal(r.json().error.code, "Authorization_RequestDenied");
  setAuthenticator(async () => ({ ...testCaller, groups: ["plattform-admins"] }));
  assert.equal((await app.inject({ method: "GET", url: "/v1.0/reports/getEmailActivityUserDetail(period='D7')" })).statusCode, 404);
  assert.equal((await app.inject({ method: "GET", url: "/v1.0/reports/getMailboxUsageDetail(period='D8')" })).statusCode, 400);
});

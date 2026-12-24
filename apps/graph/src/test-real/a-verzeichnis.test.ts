// Echt: Anmeldung, Profil, Verzeichnis, Betrieb.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ME, api, why } from "./helpers.js";

test("echt: /healthz, /readyz", async () => {
  assert.equal((await api("GET", "/healthz", { token: "none" })).status, 200);
  const r = await api("GET", "/readyz", { token: "none" });
  assert.equal(r.status, 200, why(r));
  assert.equal(r.json.checks.jwks, "ok");
});

test("echt: ohne Token 401 im Graph-Format", async () => {
  const r = await api("GET", "/v1.0/me", { token: "none" });
  assert.equal(r.status, 401);
  assert.equal(r.json.error.code, "InvalidAuthenticationToken");
});

test("echt: GET /me", async () => {
  const r = await api("GET", "/v1.0/me");
  assert.equal(r.status, 200, why(r));
  assert.equal(r.json.mail, ME);
  assert.equal(r.json.userPrincipalName, ME);
});

test("echt: Benutzer und Gruppen lesen", async () => {
  const u = await api("GET", "/v1.0/users?$top=50");
  assert.equal(u.status, 200, why(u));
  assert.ok(u.json.value.some((x: { mail: string }) => x.mail === ME));
  const one = await api("GET", `/v1.0/users/${ME}`);
  assert.equal(one.status, 200, why(one));
  assert.equal(one.json.mail, ME);
  const g = await api("GET", "/v1.0/groups");
  assert.equal(g.status, 200, why(g));
  assert.ok(Array.isArray(g.json.value));
  const m = await api("GET", "/v1.0/me/memberOf");
  assert.equal(m.status, 200, why(m));
});

test("echt: Profil aus dem AD – Felder an /users und /me, graph-test (kein AD-Konto) ohne Foto/Vorgesetzten", async () => {
  const u = await api("GET", "/v1.0/users?$top=50");
  assert.equal(u.status, 200, why(u));
  for (const x of u.json.value as Record<string, unknown>[]) for (const k of ["jobTitle", "department", "officeLocation", "mobilePhone", "businessPhones"]) assert.ok(k in x, `${k} fehlt`);
  const me = await api("GET", "/v1.0/me");
  assert.ok("jobTitle" in me.json && "officeLocation" in me.json, why(me));
  const p = await api("GET", "/v1.0/me/photo");
  assert.equal(p.status, 404, why(p));
  assert.equal(p.json.error.code, "ImageNotFound");
  assert.equal((await api("GET", "/v1.0/me/manager")).status, 404);
  const d = await api("GET", "/v1.0/me/directReports");
  assert.equal(d.status, 200, why(d));
});

test("echt: Berichte (Speicher je Benutzer) nur für Admins – graph-test bekommt 403", async () => {
  for (const r of ["getMailboxUsageDetail", "getOneDriveUsageAccountDetail"]) {
    const x = await api("GET", `/v1.0/reports/${r}(period='D7')`);
    assert.equal(x.status, 403, why(x));
    assert.equal(x.json.error.code, "Authorization_RequestDenied");
  }
});

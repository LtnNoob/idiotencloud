// Echt: Benutzer-Sitzungen – die Graph handelt im Namen von graph-test (delegierte Hintergrundvorgänge) nur, solange er
// angemeldet ist. Zwei Anmeldungen (= zwei Geräte) per Passwort-Grant OHNE offline_access über den Test-Client (die laufende
// API lässt ihn als Zusatz-Client zu); ein Offline-Token wird abgelehnt. Abmelden eines Geräts lässt das andere bestehen,
// „überall abmelden“ beendet alles (SSO-Sitzungen bei Keycloak beendet, Access-Tokens sofort ungültig). Anwendungen lesen Dateien unabhängig davon
// (App-Token, k-anwendung-dateien.test.ts).
// Back-Channel-Logout lehnt ungültige Logout-Tokens ab. Datei-Webhook im eigenen Prozess. Abwesenheit als Unterpfad.
// Alles wird wieder abgeräumt (Sitzungen abgemeldet, Testdateien gelöscht).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ME, TAG, api, hasApp, sleep, why } from "./helpers.js";

const E = process.env;
const skip = !E.GRAPH_INTERNAL_SECRET ? "GRAPH_INTERNAL_SECRET fehlt" : !hasApp() ? "GRAPH_APP_TEST_* fehlt" : !E.GRAPH_SESSION_EXTRA_CLIENT_ID ? "GRAPH_SESSION_EXTRA_CLIENT_ID fehlt (tools/real-test.sh)" : false;
const tokenUrl = `${E.OIDC_ISSUER}/protocol/openid-connect/token`;
const claim = (t: string, k: string) => String(JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString())[k]);

async function form(url: string, f: Record<string, string>) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(f) });
  const t = await r.text();
  let j: Record<string, string> = {};
  try { j = JSON.parse(t); } catch { /* leer */ }
  return { status: r.status, j };
}
const clientForm = () => ({ client_id: E.GRAPH_TEST_CLIENT_ID!, client_secret: E.GRAPH_TEST_CLIENT_SECRET! });

/** Anmeldung des Testbenutzers wie die Web-Oberfläche (eigene SSO-Sitzung je Aufruf), nur per Passwort-Grant. */
async function login(offline = false) {
  const r = await form(tokenUrl, { grant_type: "password", ...clientForm(), username: E.GRAPH_TEST_USER!, password: E.GRAPH_TEST_PASSWORD!, scope: `openid ${offline ? "offline_access " : ""}idiotencloud-graph` });
  assert.equal(r.status, 200, `Anmeldung: ${r.j.error ?? ""} ${r.j.error_description ?? ""}`);
  return { access: r.j.access_token, refresh: r.j.refresh_token };
}
const revokeAtKeycloak = (refresh: string) => form(`${E.OIDC_ISSUER}/protocol/openid-connect/revoke`, { ...clientForm(), token: refresh, token_type_hint: "refresh_token" });
const refreshAtKeycloak = (refresh: string) => form(tokenUrl, { grant_type: "refresh_token", ...clientForm(), refresh_token: refresh });

const internal = (method: string, path: string, token: string, body?: unknown, secret = E.GRAPH_INTERNAL_SECRET!) =>
  api(method, path, { token, body, headers: secret ? { "x-graph-internal-secret": secret } : {} });

const cleanup: (() => Promise<unknown>)[] = [];
after(async () => { for (const c of cleanup.reverse()) await c().catch(() => undefined); });

test("echt: zwei Geräte übergeben, Gerät abmelden, überall abmelden", { skip }, async () => {
  const a = await login();
  const b = await login();
  cleanup.push(() => revokeAtKeycloak(a.refresh), () => revokeAtKeycloak(b.refresh));
  cleanup.push(() => internal("DELETE", "/internal/v1/sessions/me", b.access));
  assert.notEqual(claim(a.refresh, "sid"), claim(b.refresh, "sid"), "zwei SSO-Sitzungen");
  assert.equal(claim(a.refresh, "sid"), claim(a.access, "sid"));
  // Ausgangslage: keine Sitzung in der Graph (Reste früherer Läufe abmelden)
  const d0 = await internal("DELETE", "/internal/v1/sessions/me", a.access);
  assert.equal(d0.status, 204, why(d0));
  let r = await internal("GET", "/internal/v1/sessions/me", a.access);
  assert.equal(r.json.value.length, 0, why(r));

  // Absicherung: ohne/mit falscher Kennung 403, Offline-Token 400, Anwendungs-Token 403
  assert.equal((await internal("POST", "/internal/v1/sessions", a.access, { refreshToken: a.refresh }, "")).status, 403);
  assert.equal((await internal("POST", "/internal/v1/sessions", a.access, { refreshToken: a.refresh }, "falsch")).status, 403);
  const off = await login(true);
  r = await internal("POST", "/internal/v1/sessions", off.access, { refreshToken: off.refresh });
  assert.equal(r.status, 400, why(r));
  assert.match(r.json.error.message, /Offline tokens are not accepted/);
  await revokeAtKeycloak(off.refresh);
  r = await api("POST", "/internal/v1/sessions", { token: "app", body: { refreshToken: a.refresh }, headers: { "x-graph-internal-secret": E.GRAPH_INTERNAL_SECRET! } });
  assert.equal(r.status, 403, why(r));

  // beide Geräte übergeben
  r = await internal("POST", "/internal/v1/sessions", a.access, { refreshToken: a.refresh });
  assert.equal(r.status, 201, why(r));
  assert.equal(r.json.status, "registriert");
  assert.equal(r.json.userId, claim(a.access, "sub"));
  assert.equal(r.json.clientId, E.GRAPH_SESSION_EXTRA_CLIENT_ID);
  assert.ok(Date.parse(r.json.expiresDateTime) > Date.now(), "Ablauf aus dem Token (Leerlauf der SSO-Sitzung)");
  r = await internal("POST", "/internal/v1/sessions", b.access, { refreshToken: b.refresh });
  assert.equal(r.status, 201, why(r));
  r = await internal("GET", "/internal/v1/sessions/me", a.access);
  assert.equal(r.status, 200, why(r));
  assert.equal(r.json.value.length, 2);
  assert.equal(r.json.value.filter((x: { current: boolean }) => x.current).length, 1);
  assert.ok(!r.text.includes(a.refresh) && !r.text.includes(claim(a.refresh, "sid")), "keine Tokens, keine sid");

  // Gerät A abmelden: B bleibt; A ist bei Keycloak beendet
  r = await internal("DELETE", "/internal/v1/sessions/current", a.access);
  assert.equal(r.status, 204, why(r));
  r = await internal("GET", "/internal/v1/sessions/me", b.access);
  assert.equal(r.json.value.length, 1, why(r));
  assert.equal(r.json.value[0].current, true);
  let k = await refreshAtKeycloak(a.refresh);
  assert.equal(k.status, 400, "SSO-Sitzung A beendet");
  assert.equal(k.j.error, "invalid_grant");
  // gemeinsames Abmelden: das Access-Token von A gilt sofort nicht mehr (nicht erst bei seinem Ablauf)
  r = await internal("GET", "/internal/v1/sessions/me", a.access);
  assert.equal(r.status, 401, why(r));

  // überall abmelden: keine Sitzung mehr, B bei Keycloak beendet, sein Token sofort ungültig
  r = await internal("DELETE", "/internal/v1/sessions/me", b.access);
  assert.equal(r.status, 204, why(r));
  r = await internal("GET", "/internal/v1/sessions/me", b.access);
  assert.equal(r.status, 401, why(r));
  const c = await login();
  cleanup.push(() => revokeAtKeycloak(c.refresh));
  r = await internal("GET", "/internal/v1/sessions/me", c.access);
  assert.equal(r.json.value.length, 0, why(r));
  k = await refreshAtKeycloak(b.refresh);
  assert.equal(k.status, 400, "SSO-Sitzung B beendet");
});

test("echt: Back-Channel-Logout lehnt ungültige Logout-Tokens ab (400 nach OIDC)", { skip }, async () => {
  const send = (body: string) => api("POST", "/internal/v1/backchannel-logout", { token: "none", raw: body, headers: { "content-type": "application/x-www-form-urlencoded" } });
  let r = await send("");
  assert.equal(r.status, 400, why(r));
  assert.equal(r.json.error, "invalid_request");
  assert.equal(r.headers.get("cache-control"), "no-store");
  // selbst gebautes, nicht vom Realm signiertes Token
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const fake = `${b64({ alg: "RS256", kid: "x" })}.${b64({ iss: E.OIDC_ISSUER, aud: "idiotencloud-web", sub: "x", sid: "y", iat: Math.floor(Date.now() / 1000), events: { "http://schemas.openid.net/event/backchannel-logout": {} } })}.AAAA`;
  r = await send(`logout_token=${fake}`);
  assert.equal(r.status, 400, why(r));
  assert.match(r.json.error_description, /ungültig/);
});

test("echt: Datei-Webhook – Abgleich mit userAccessToken() meldet 'updated', nach dem Abmelden reauthorizationRequired", { skip }, async () => {
  const { config } = await import("../config.js");
  const { RealServices } = await import("../backend/real.js");
  const { setServices } = await import("../lib/services.js");
  const { MemoryKv, setKvStore } = await import("../lib/store.js");
  const { Vault } = await import("../lib/vault.js");
  const { UserSessions, SESSION_NS, setUserSessions } = await import("../lib/sessions.js");
  const { verifyAccessToken, realmKeys } = await import("../auth.js");
  const subs = await import("../lib/subscriptions.js");
  const w = await import("../lib/subscription-watcher.js");
  setKvStore(new MemoryKv());
  setServices(new RealServices(config));
  subs.setSubscriptionStore(new subs.KvSubscriptionStore());
  const s = config.sessions;
  const sessions = new UserSessions({
    issuer: config.oidc.issuer, audience: config.oidc.audience, vault: new Vault(config.vaultKey, SESSION_NS), verify: verifyAccessToken, keys: realmKeys,
    clients: [{ id: s.extraClientId, secret: s.extraClientSecret }],
  });
  setUserSessions(sessions);
  const li = await login();
  const id = claim(li.access, "sub");
  const sid = claim(li.access, "sid");
  cleanup.push(() => sessions.signOutAll(id, "test"));
  const caller = { id, username: "graph-test", email: ME, groups: [], scopes: [], token: li.access, claims: { sub: id, sid } };
  await sessions.register(caller, li.refresh);

  const got: { changeType?: string; resource?: string; lifecycleEvent?: string }[] = [];
  subs.setFetch(async (_u, init) => { got.push(...JSON.parse(String(init?.body)).value); return new Response(null, { status: 202 }); });
  const sub0 = {
    id: randomUUID(), ownerId: id, creatorId: id, resource: "me/drive/root", changeType: "updated", notificationUrl: "https://hook.example/n",
    lifecycleNotificationUrl: "https://hook.example/life",
    expirationDateTime: new Date(Date.now() + 3600_000).toISOString(), latestSupportedTlsVersion: "v1_2", owner: { username: "graph-test", email: ME },
  };
  await subs.subscriptionStore().create(sub0);
  assert.equal(await w.scanSubscription(sub0, { baseline: true }), 0);
  assert.equal(await w.scanSubscription(sub0), 0, "ohne Änderung keine Meldung");
  const name = `${TAG}-webhook.txt`;
  const up = await api("PUT", `/v1.0/me/drive/root:/${name}:/content`, { raw: "Webhook\n", headers: { "content-type": "text/plain" } });
  assert.ok(up.status === 201 || up.status === 200, why(up));
  cleanup.push(() => api("DELETE", `/v1.0/me/drive/items/${up.json.id}`));
  // OpenCloud gibt den ETag bis zur Wurzel weiter (ggf. nach kurzer Nachverarbeitung)
  let n = 0;
  for (let i = 0; i < 10 && !n; i++) { n = await w.scanSubscription(sub0); if (!n) await sleep(1000); }
  assert.equal(n, 1, "Änderung im Laufwerk gemeldet");
  assert.equal(got.at(-1)!.changeType, "updated");
  assert.equal(got.at(-1)!.resource, "me/drive/root");
  // abmelden -> nächste Runde meldet reauthorizationRequired
  await sessions.signOut(id, sid, "test");
  got.length = 0;
  await w.runSubscriptionTick();
  assert.ok(got.some((x) => x.lifecycleEvent === "reauthorizationRequired"), JSON.stringify(got));
  await subs.removeSubscription(sub0.id);
});

test("echt: Leerlauf (Leerlaufzeit 3 s im Testlauf) – ohne eigene Aktivität kein Auffrischen, eigene Aktivität erlaubt es wieder", { skip }, async () => {
  const { config } = await import("../config.js");
  const { MemoryKv, setKvStore } = await import("../lib/store.js");
  const { Vault } = await import("../lib/vault.js");
  const { UserSessions, SESSION_NS } = await import("../lib/sessions.js");
  const { verifyAccessToken, realmKeys } = await import("../auth.js");
  setKvStore(new MemoryKv());
  const s = config.sessions;
  const mk = () => new UserSessions({
    issuer: config.oidc.issuer, audience: config.oidc.audience, vault: new Vault(config.vaultKey, SESSION_NS), verify: verifyAccessToken, keys: realmKeys,
    clients: [{ id: s.extraClientId, secret: s.extraClientSecret }], idleMs: 3000,
  });
  const a = mk();
  const li = await login();
  const id = claim(li.access, "sub");
  const sid = claim(li.access, "sid");
  cleanup.push(() => a.signOutAll(id, "test"));
  await a.register({ id, username: "graph-test", email: ME, groups: [], scopes: [], token: li.access, claims: { sub: id, sid } }, li.refresh);
  assert.ok(await mk().accessToken(id), "innerhalb der Leerlaufzeit: Auffrischen bei Keycloak");
  await sleep(3500);
  await assert.rejects(mk().accessToken(id), (e: { status: number; message: string }) => e.status === 403 && /nicht an der IdiotenCloud angemeldet/.test(e.message));
  assert.equal((await a.list(id))[0].lastActivityDateTime, null);
  await a.touch(id, sid); // eigene Anfrage des Benutzers
  const t = await mk().accessToken(id);
  assert.equal(claim(t, "sid"), sid, "frisches Token derselben SSO-Sitzung");
  await a.signOutAll(id, "test");
});

test("echt: Abwesenheit als Unterpfad (GET/PATCH /me/mailboxSettings/automaticRepliesSetting)", async () => {
  const g = await api("GET", "/v1.0/me/mailboxSettings/automaticRepliesSetting");
  assert.equal(g.status, 200, why(g));
  const { "@odata.context": _c, ...prev } = g.json as Record<string, unknown>;
  try {
    const p = await api("PATCH", "/v1.0/me/mailboxSettings/automaticRepliesSetting", { body: { internalReplyMessage: `${TAG} intern` } });
    assert.equal(p.status, 200, why(p));
    assert.equal(p.json.internalReplyMessage, `${TAG} intern`);
    const g2 = await api("GET", `/v1.0/users/${ME}/mailboxSettings/automaticRepliesSetting`);
    assert.equal(g2.status, 200, why(g2));
    assert.equal(g2.json.internalReplyMessage, `${TAG} intern`);
  } finally {
    const back = await api("PATCH", "/v1.0/me/mailboxSettings/automaticRepliesSetting", { body: prev });
    assert.equal(back.status, 200, why(back));
  }
});

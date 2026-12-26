// Benutzer-Sitzungen (im Namen des Benutzers nur, solange er angemeldet ist) mit Attrappen: interne Schnittstelle,
// Prüfung per Auffrischen (nur normale Refresh-Tokens, Offline abgelehnt), Sitzungen je Gerät (sid), Ablage mit
// Ablaufzeit = exp, Auffrischen nur bei Bedarf, Abmelden (Gerät / überall), Back-Channel-Logout (OIDC),
// Anwendungszugriff auf Dateien, Upload-Sitzungen ohne fileSize, Datei-Webhooks.
// Keycloak-Token-Endpunkt und OpenCloud über injiziertes fetch, Logout-Tokens mit eigenem Testschlüssel signiert.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.PUBLIC_URL = "https://graph.test";
process.env.GRAPH_INTERNAL_SECRET = "intern-geheim";
process.env.LOG_LEVEL = "silent";
const { buildApp } = await import("../app.js");
const { setAuthOverride } = await import("../auth.js");
const { Vault } = await import("../lib/vault.js");
const { MemoryKv, setKvStore, kv } = await import("../lib/store.js");
const { UserSessions, SESSION_NS, setUserSessions, userAccessToken, NotSignedIn, sessionShortId, sessionEnded, clearEndedCache } = await import("../lib/sessions.js");
const { RealServices } = await import("../backend/real.js");
const { clearIdentityCache } = await import("../lib/identity.js");
const { installFakes, multistatus, FakeHttp } = await import("../files/testing.js");
const { setFetch } = await import("../files/runtime.js");
const { setServices, services } = await import("../lib/services.js");
const { config } = await import("../config.js");
const subs = await import("../lib/subscriptions.js");
const w = await import("../lib/subscription-watcher.js");
type Caller = import("../auth.js").Caller;

const KEY = randomBytes(32).toString("base64");
const USER = "aaaaaaaa-0000-0000-0000-000000000001";
const OTHER = "cccccccc-0000-0000-0000-000000000003";
const ISS = config.oidc.issuer;
const userWith = (sid?: string): Caller => ({
  id: USER, username: "graph-test", email: "graph-test@wolke.example", name: "Graph Test",
  groups: [], scopes: [], token: "tok-user", claims: { sub: USER, exp: Math.floor(Date.now() / 1000) + 300, ...(sid ? { sid } : {}) },
});
const user = userWith();
const appCaller = (roles: string[]): Caller => ({
  id: "bbbbbbbb-0000-0000-0000-000000000002", username: "service-account-app", groups: [], scopes: [], token: "tok-app",
  claims: { sub: "bbbbbbbb-0000-0000-0000-000000000002", client_id: "app", azp: "app" }, app: { clientId: "app", roles },
});

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (p: Record<string, unknown>) => `${b64({ alg: "RS256", typ: "JWT" })}.${b64(p)}.unterschrift`;
const claims = (t: string) => JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString()) as Record<string, unknown>;

/** Keycloak-Attrappe: SSO-Sitzungen (sid), Token-Endpunkt (refresh_token, client_credentials), Widerruf, Admin-API. */
function fakeKeycloak() {
  const f = new FakeHttp();
  const kc = {
    sessions: new Map<string, { sub: string; azp: string; alive: boolean }>(),
    n: 0, grants: 0, revoked: [] as string[], aud: ["idiotencloud-graph", "account"] as string[] | string, netDown: false,
    clients: { "idiotencloud-web": "web-secret", "idiotencloud-graph-test": "test-secret" } as Record<string, string>,
    dead: "Session not active",
    /** Leerlauf der SSO-Sitzung in Sekunden (Realm; die Graph kennt ihn nur aus exp) */
    idle: 1800,
    latest: new Map<string, string>(),
    /** Uhr des „Realms“ (Tests mit gestellter Uhr) */
    now: () => Date.now(),
  };
  /** Refresh-Token einer (neuen oder bestehenden) Anmeldung */
  const issue = (sub: string, o: { azp?: string; typ?: string; sid?: string; expIn?: number } = {}) => {
    const sid = o.sid ?? randomUUID();
    const azp = o.azp ?? "idiotencloud-web";
    if (!kc.sessions.has(sid)) kc.sessions.set(sid, { sub, azp, alive: true });
    const t = jwt({ typ: o.typ ?? "Refresh", sub, azp, sid, n: ++kc.n, exp: Math.floor(kc.now() / 1000) + (o.expIn ?? kc.idle) });
    kc.latest.set(sid, t);
    return { t, sid };
  };
  const access = (sub: string, azp: string, sid: string) => jwt({ sub, azp, sid, aud: kc.aud, typ: "Bearer", exp: Math.floor(kc.now() / 1000) + 300, n: ++kc.n });
  f.on("POST", "/realms/idiotencloud/protocol/openid-connect/token", (c) => {
    const p = new URLSearchParams(c.body.toString());
    if (p.get("grant_type") === "client_credentials") return { body: { access_token: "svc-token", expires_in: 300 } };
    assert.equal(p.get("grant_type"), "refresh_token");
    assert.equal(p.get("scope"), null, "ohne scope: Scopes der Anmeldung bleiben");
    if (kc.clients[p.get("client_id")!] !== p.get("client_secret")) return { status: 401, body: { error: "unauthorized_client", error_description: "Invalid client or Invalid client credentials" } };
    const c0 = claims(p.get("refresh_token")!);
    const s = kc.sessions.get(String(c0.sid));
    if (!s || !s.alive || Number(c0.exp) * 1000 < kc.now()) return { status: 400, body: { error: "invalid_grant", error_description: kc.dead } };
    if (s.azp !== p.get("client_id")) return { status: 400, body: { error: "invalid_grant", error_description: "Invalid refresh token. Token client and authorized client don't match" } };
    kc.grants++;
    const next = issue(s.sub, { azp: s.azp, typ: String(c0.typ), sid: String(c0.sid) });
    return { body: { access_token: access(s.sub, s.azp, next.sid), expires_in: 300, refresh_token: next.t, refresh_expires_in: kc.idle, token_type: "Bearer" } };
  });
  f.on("POST", "/realms/idiotencloud/protocol/openid-connect/revoke", (c) => {
    const p = new URLSearchParams(c.body.toString());
    assert.equal(p.get("token_type_hint"), "refresh_token");
    assert.equal(kc.clients[p.get("client_id")!], p.get("client_secret"));
    const sid = String(claims(p.get("token")!).sid);
    kc.revoked.push(sid);
    // normales Refresh-Token widerrufen = SSO-Sitzung beendet
    const s = kc.sessions.get(sid);
    if (s) s.alive = false;
    return { status: 200 };
  });
  const users: { id: string; username: string; email: string; firstName?: string; lastName?: string; enabled?: boolean }[] = [
    { id: USER, username: "graph-test", email: "graph-test@wolke.example", firstName: "Graph", lastName: "Test", enabled: true },
    { id: OTHER, username: "anna", email: "anna@wolke.example" },
  ];
  f.on("GET", /^\/admin\/realms\/idiotencloud\/users/, (c) => {
    const u = new URL(c.url);
    const id = /\/users\/([^/?]+)$/.exec(u.pathname)?.[1];
    if (id) { const hit = users.find((x) => x.id === id); return hit ? { body: hit } : { status: 404, body: {} }; }
    const email = u.searchParams.get("email");
    const name = u.searchParams.get("username");
    return { body: users.filter((x) => (email && x.email === email) || (name && x.username === name)) };
  });
  const fetch = (i: string, init?: RequestInit) => (kc.netDown ? Promise.reject(new Error("connect ECONNREFUSED")) : f.fetch(i, init));
  return { f, kc, issue, fetch, users };
}

// Schlüssel des „Realms“ für Logout-Tokens
const realm = await generateKeyPair("RS256");
const realmJwk = { ...(await exportJWK(realm.publicKey)), kid: "realm-1", alg: "RS256", use: "sig" };
const keys = createLocalJWKSet({ keys: [realmJwk] });
const BCL = "http://schemas.openid.net/event/backchannel-logout";
async function logoutToken(p: Record<string, unknown>, o: { key?: CryptoKey; iat?: number } = {}) {
  return new SignJWT({ events: { [BCL]: {} }, jti: randomUUID(), ...p })
    .setProtectedHeader({ alg: "RS256", kid: "realm-1", typ: "logout+jwt" })
    .setIssuer(ISS).setAudience("idiotencloud-web").setIssuedAt(o.iat ?? Math.floor(Date.now() / 1000)).setExpirationTime("2m")
    .sign(o.key ?? realm.privateKey);
}

const logs: { msg: string; extra?: Record<string, unknown> }[] = [];
let verified: string[] = [];
function newSessions(fetch: (i: string, init?: RequestInit) => Promise<Response>, extra: Partial<ConstructorParameters<typeof UserSessions>[0]> = {}) {
  return new UserSessions({
    issuer: ISS,
    audience: "idiotencloud-graph",
    clients: [{ id: "idiotencloud-web", secret: "web-secret" }, { id: "idiotencloud-graph-test", secret: "test-secret" }],
    vault: new Vault(KEY, SESSION_NS),
    fetch,
    verify: async (t) => { verified.push(t); },
    keys,
    log: (msg, x) => logs.push({ msg, extra: x }),
    lockWaitMs: 500,
    ...extra,
  });
}

const app = await buildApp();
let who: Caller = user;
after(async () => { await app.close(); setAuthOverride(undefined); setUserSessions(undefined); });
beforeEach(() => {
  setKvStore(new MemoryKv());
  clearEndedCache();
  clearIdentityCache();
  logs.length = 0;
  verified = [];
  who = user;
  setAuthOverride(async () => who);
});

const H = { "x-graph-internal-secret": "intern-geheim", "content-type": "application/json" };
const register = (refreshToken: unknown, headers: Record<string, string> = H) =>
  app.inject({ method: "POST", url: "/internal/v1/sessions", headers, payload: JSON.stringify({ refreshToken }) });
const stored = async (userId: string, sid: string) => {
  const key = `${userId}/${sid}`;
  const s = await kv().get<{ sealed: import("../lib/vault.js").Sealed; expires: number; clientId: string }>(SESSION_NS, key);
  return s && { ...s, refreshToken: new Vault(KEY, SESSION_NS).open<{ refreshToken: string }>(key, s.sealed)?.refreshToken };
};
const bcl = (form: string, ct = "application/x-www-form-urlencoded") => app.inject({ method: "POST", url: "/internal/v1/backchannel-logout", headers: { "content-type": ct }, payload: form });

// ---------------------------------------------------------------- Übernehmen

test("POST /internal/v1/sessions: Kennung + Benutzer-Token, nur normale Refresh-Tokens, Prüfung per Auffrischen, je Gerät", async () => {
  const { kc, issue, fetch } = fakeKeycloak();
  setUserSessions(newSessions(fetch));
  const a = issue(USER);

  // interne Kennung
  let r = await register(a.t, { "content-type": "application/json" });
  assert.equal(r.statusCode, 403);
  assert.equal(r.json().error.code, "accessDenied");
  r = await register(a.t, { ...H, "x-graph-internal-secret": "falsch" });
  assert.equal(r.statusCode, 403);
  assert.equal(kc.grants, 0, "ohne Kennung kein Kontakt zu Keycloak");
  // keine Graph-Route, nicht in der OpenAPI
  assert.equal((await app.inject({ method: "POST", url: "/v1.0/internal/v1/sessions", headers: H, payload: "{}" })).statusCode, 404);
  assert.ok(!JSON.stringify((await app.inject({ method: "GET", url: "/openapi.json" })).json()).includes("/internal/"));

  // Körper und Token prüfen
  assert.equal((await app.inject({ method: "POST", url: "/internal/v1/sessions", headers: H, payload: "{kaputt" })).statusCode, 400);
  assert.equal((await register(undefined)).statusCode, 400);
  assert.equal((await register("kein.jwt")).statusCode, 400);
  r = await register(issue(USER, { typ: "Offline" }).t);
  assert.equal(r.statusCode, 400, "Offline-Tokens werden abgelehnt");
  assert.match(r.json().error.message, /Offline tokens are not accepted/);
  r = await register(jwt({ typ: "Refresh", sub: USER, azp: "idiotencloud-web", exp: Math.floor(Date.now() / 1000) + 60 }));
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error.message, /without session identifier/);
  r = await register(issue(OTHER).t);
  assert.equal(r.statusCode, 403, "fremdes Token");
  r = await register(issue(USER, { azp: "fremder-client" }).t);
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error.message, /fremder-client.*not allowed/);
  who = userWith("andere-sid");
  r = await register(a.t);
  assert.equal(r.statusCode, 400, "Access-Token einer anderen Anmeldung");
  assert.match(r.json().error.message, /different sign-in/);
  who = user;
  const dead = issue(USER);
  kc.sessions.get(dead.sid)!.alive = false;
  r = await register(dead.t);
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error.message, /rejected by Keycloak/);
  who = appCaller(["Files.Read.All"]);
  assert.equal((await register(a.t)).statusCode, 403, "Anwendung darf nicht");
  who = user;
  kc.aud = "account";
  r = await register(a.t);
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error.message, /scope idiotencloud-graph/);
  kc.aud = ["idiotencloud-graph", "account"];

  // gültig: 201, Schlüssel Benutzer/sid, rotiertes Token verschlüsselt, Ablauf = exp
  const grants = kc.grants;
  who = userWith(a.sid);
  r = await register(a.t);
  assert.equal(r.statusCode, 201, r.body);
  const b = r.json();
  assert.equal(b.status, "registriert");
  assert.equal(b.userId, USER);
  assert.equal(b.clientId, "idiotencloud-web");
  assert.equal(b.id, sessionShortId(a.sid));
  assert.ok(Math.abs(Date.parse(b.expiresDateTime) - (Date.now() + kc.idle * 1000)) < 5000, "Ablauf aus exp des Tokens");
  assert.equal(kc.grants, grants + 1, "genau eine Auffrischung zur Prüfung");
  assert.equal(verified.length, 1, "Signatur des neuen Access-Tokens geprüft");
  const raw = JSON.stringify(await kv().list(SESSION_NS));
  assert.ok(!raw.includes(a.t) && !raw.includes(kc.latest.get(a.sid)!), "kein Refresh-Token im Klartext");
  assert.equal((await stored(USER, a.sid))!.refreshToken, kc.latest.get(a.sid), "rotiertes Token gespeichert");
  assert.ok(logs.some((l) => l.msg === "benutzer-sitzung übernommen" && l.extra?.benutzer === USER));
  assert.ok(!JSON.stringify(logs).includes(a.t), "Tokens nie im Protokoll");

  // zweites Gerät kommt dazu, dieselbe Anmeldung erneut = ersetzt
  const d2 = issue(USER, { azp: "idiotencloud-graph-test" });
  who = userWith(d2.sid);
  r = await register(d2.t);
  assert.equal(r.statusCode, 201, r.body);
  assert.equal(r.json().clientId, "idiotencloud-graph-test");
  r = await register(kc.latest.get(d2.sid)!);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().status, "ersetzt");
  assert.deepEqual(kc.revoked, [], "Ersetzen widerruft nichts (das wäre eine Abmeldung)");
  r = await app.inject({ method: "GET", url: "/internal/v1/sessions/me", headers: H });
  assert.equal(r.statusCode, 200);
  const list = r.json().value as { id: string; clientId: string; current: boolean; createdDateTime: string; lastRefreshDateTime: string }[];
  assert.equal(list.length, 2);
  assert.deepEqual(list.filter((x) => x.current).map((x) => x.id), [sessionShortId(d2.sid)]);
  assert.ok(!JSON.stringify(list).includes(a.sid) && !JSON.stringify(list).includes("refresh"), "keine Tokens, keine sid");
});

test("Ablage: Eintrag verfällt mit exp des Refresh-Tokens (nichts bleibt liegen)", async () => {
  const { issue, fetch, kc } = fakeKeycloak();
  const s = newSessions(fetch);
  kc.idle = 2; // Realm mit sehr kurzem Leerlauf: auch das rotierte Token läuft nach 2 s ab
  const a = issue(USER);
  await s.register(userWith(a.sid), a.t);
  assert.equal((await s.list(USER)).length, 1);
  await new Promise((r) => setTimeout(r, 2300));
  assert.equal((await kv().list(SESSION_NS)).length, 0);
  assert.deepEqual(await s.list(USER), []);
  await assert.rejects(s.accessToken(USER), (e: { status: number; message: string }) => e.status === 403 && /nicht an der IdiotenCloud angemeldet/.test(e.message));
});

// ---------------------------------------------------------------- Access-Tokens (nur bei Bedarf)

test("userAccessToken: kein Hintergrundjob, Cache nur solange die Sitzung lebt, beliebige lebende Sitzung, sonst 403", async () => {
  const { kc, issue, fetch } = fakeKeycloak();
  const a = newSessions(fetch);
  setUserSessions(a);
  assert.equal((a as unknown as Record<string, unknown>).startKeeper, undefined, "kein Auffrischen auf Vorrat");
  assert.equal((a as unknown as Record<string, unknown>).keepAlive, undefined);
  const d1 = issue(USER);
  await a.register(userWith(d1.sid), d1.t);
  const g0 = kc.grants;
  const t1 = await userAccessToken(USER);
  assert.equal(claims(t1).sub, USER);
  assert.equal(kc.grants, g0, "aus dem Cache der Übernahme");
  // zweite Instanz: parallel genau eine Auffrischung, rotiertes Token gespeichert
  const b = newSessions(fetch);
  const [x, y, z] = await Promise.all([b.accessToken(USER), b.accessToken(USER), b.accessToken(USER)]);
  assert.equal(kc.grants, g0 + 1);
  assert.ok(x === y && y === z);
  assert.equal((await stored(USER, d1.sid))!.refreshToken, kc.latest.get(d1.sid));
  // zweites Gerät; das erste wird bei Keycloak beendet -> Graph nimmt das zweite und räumt das erste ab
  const d2 = issue(USER);
  await a.register(userWith(d2.sid), d2.t);
  await kv().put(SESSION_NS, `${USER}/${d1.sid}`, { ...(await kv().get<Record<string, unknown>>(SESSION_NS, `${USER}/${d1.sid}`))!, refreshed: new Date(Date.now() + 60_000).toISOString() }, 600);
  kc.sessions.get(d1.sid)!.alive = false;
  const c = newSessions(fetch);
  assert.equal(claims(await c.accessToken(USER)).sid, d2.sid);
  assert.equal(await kv().get(SESSION_NS, `${USER}/${d1.sid}`), undefined);
  assert.ok(logs.some((l) => l.msg === "benutzer-sitzung verworfen" && /Session not active/.test(String(l.extra?.grund))));
  // Abmelden auf einer anderen Instanz wirkt sofort auf den Cache von a
  await c.signOut(USER, d2.sid, "test");
  await assert.rejects(a.accessToken(USER), (e: { status: number; code: string; message: string }) => e.status === 403 && e.code === "accessDenied" && /nicht an der IdiotenCloud angemeldet/.test(e.message));
  // nie angemeldet, nicht eingerichtet
  await assert.rejects(b.accessToken(OTHER), (e: { status: number }) => e.status === 403);
  setUserSessions(undefined);
  await assert.rejects(userAccessToken(USER), (e: { status: number }) => e.status === 503);
});

test("userAccessToken: Keycloak gestört -> Fehler gemeldet, Sitzung bleibt; Client-Fehler löscht nichts", async () => {
  const { kc, issue, fetch } = fakeKeycloak();
  const s = newSessions(fetch);
  const d = issue(USER);
  await s.register(userWith(d.sid), d.t);
  const t = newSessions(fetch); // ohne Cache
  kc.netDown = true;
  await assert.rejects(t.accessToken(USER), (e: { status: number }) => e.status === 502);
  assert.ok(await kv().get(SESSION_NS, `${USER}/${d.sid}`));
  kc.netDown = false;
  kc.clients["idiotencloud-web"] = "anderes";
  await assert.rejects(t.accessToken(USER), (e: { status: number }) => e.status === 500);
  assert.ok(await kv().get(SESSION_NS, `${USER}/${d.sid}`));
  assert.ok(logs.some((l) => l.msg === "benutzer-sitzung fehler"));
});

// ---------------------------------------------------------------- Leerlauf: Hintergrund verlängert die Sitzung nicht

test("Leerlauf (gestellte Uhr): Hintergrund frischt nur nach eigener Aktivität auf, ein geholtes Token gilt bis Ablauf, eigene Anfrage erlaubt es wieder", async () => {
  const { kc, issue, fetch } = fakeKeycloak();
  const T0 = Date.now();
  let clock = T0;
  kc.now = () => clock;
  const opts = { idleMs: 1800_000, now: () => clock };
  const min = 60_000;
  const s = newSessions(fetch, opts);
  setUserSessions(s);
  const d = issue(USER);
  await s.register(userWith(d.sid), d.t); // Übergabe = eigene Aktivität (T0)
  const g0 = kc.grants;

  // 29 min nach der letzten eigenen Aktivität: Hintergrund (andere Instanz, ohne Cache) darf auffrischen
  clock = T0 + 29 * min;
  const b = newSessions(fetch, opts);
  const tb = await b.accessToken(USER);
  assert.equal(kc.grants, g0 + 1);
  // 31 min: das geholte Token (gültig bis T0+34 min) wird weiter genutzt, ohne aufzufrischen
  clock = T0 + 31 * min;
  assert.equal(await b.accessToken(USER), tb);
  assert.equal(kc.grants, g0 + 1);
  // … aber eine Instanz ohne gültiges Token frischt NICHT auf: der Hintergrund verlängert die Sitzung nicht
  const c = newSessions(fetch, opts);
  await assert.rejects(c.accessToken(USER), (e: { status: number; message: string }) => e.status === 403 && /nicht an der IdiotenCloud angemeldet/.test(e.message));
  assert.equal(kc.grants, g0 + 1, "kein Auffrischen nach dem Leerlauf");
  assert.ok(logs.some((l) => l.msg === "benutzer-sitzung ruht" && l.extra?.benutzer === USER));
  assert.equal((await c.list(USER))[0].lastActivityDateTime, null);
  // 34 min: auch das geholte Token ist abgelaufen -> 403
  clock = T0 + 34 * min;
  await assert.rejects(b.accessToken(USER), (e: { status: number }) => e.status === 403);
  assert.equal(kc.grants, g0 + 1);

  // Anwendungen zählen nicht als eigene Aktivität
  const { touchUserActivity, ACTIVE_NS } = await import("../lib/sessions.js");
  await touchUserActivity({ ...appCaller(["Files.Read.All"]), claims: { sub: USER, sid: d.sid } });
  assert.equal(await s.list(USER).then((l) => l[0].lastActivityDateTime), null);

  // eigene Anfrage des Benutzers über die Graph (delegiertes Token mit sid) -> Hintergrund darf wieder auffrischen
  who = userWith(d.sid);
  assert.equal((await app.inject({ method: "GET", url: "/internal/v1/sessions/me", headers: H })).statusCode, 200);
  for (let i = 0; i < 50 && !(await kv().get(ACTIVE_NS, `${USER}/${d.sid}`).then((a) => a && (a as { at: number }).at === clock)); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal((await s.list(USER))[0].lastActivityDateTime, new Date(clock).toISOString());
  assert.ok(await c.accessToken(USER));
  assert.equal(kc.grants, g0 + 2);
  // vom Benutzer ausgelöste Übergabe frischt immer auf, auch nach langem Leerlauf
  clock = T0 + 90 * min;
  const d2 = issue(USER);
  await s.register(userWith(d2.sid), d2.t);
  assert.equal(kc.grants, g0 + 3);
});

// ---------------------------------------------------------------- Abmelden

test("DELETE …/current beendet genau dieses Gerät (Keycloak-Revoke), DELETE …/me alle; ohne sid 400, Keycloak weg 502", async () => {
  const { kc, issue, fetch } = fakeKeycloak();
  setUserSessions(newSessions(fetch));
  const d1 = issue(USER);
  const d2 = issue(USER);
  who = userWith(d1.sid);
  assert.equal((await register(d1.t)).statusCode, 201);
  who = userWith(d2.sid);
  assert.equal((await register(d2.t)).statusCode, 201);

  who = userWith(d1.sid);
  assert.equal((await app.inject({ method: "DELETE", url: "/internal/v1/sessions/current", headers: { "x-graph-internal-secret": "falsch" } })).statusCode, 403);
  let r = await app.inject({ method: "DELETE", url: "/internal/v1/sessions/current", headers: H });
  assert.equal(r.statusCode, 204, r.body);
  assert.deepEqual(kc.revoked, [d1.sid]);
  assert.equal(await kv().get(SESSION_NS, `${USER}/${d1.sid}`), undefined);
  assert.ok(await kv().get(SESSION_NS, `${USER}/${d2.sid}`), "anderes Gerät bleibt angemeldet");
  assert.ok(logs.some((l) => l.msg === "benutzer-sitzung abgemeldet" && l.extra?.anlass === "abmelden" && l.extra?.keycloak === "ok"));
  assert.ok(await userAccessToken(USER), "Hintergrundzugriff, solange ein Gerät angemeldet ist");
  r = await app.inject({ method: "GET", url: "/internal/v1/sessions/me", headers: H });
  assert.equal(r.json().value.length, 1);
  assert.equal(r.json().value[0].current, false);
  assert.equal((await app.inject({ method: "DELETE", url: "/internal/v1/sessions/current", headers: H })).statusCode, 204, "idempotent");
  who = user; // Token ohne sid
  assert.equal((await app.inject({ method: "DELETE", url: "/internal/v1/sessions/current", headers: H })).statusCode, 400);

  // überall abmelden
  const d3 = issue(USER);
  who = userWith(d3.sid);
  assert.equal((await register(d3.t)).statusCode, 201);
  r = await app.inject({ method: "DELETE", url: "/internal/v1/sessions/me", headers: H });
  assert.equal(r.statusCode, 204);
  assert.deepEqual(kc.revoked.sort(), [d1.sid, d2.sid, d3.sid].sort());
  assert.deepEqual((await app.inject({ method: "GET", url: "/internal/v1/sessions/me", headers: H })).json().value, []);
  await assert.rejects(userAccessToken(USER), (e: { status: number }) => e.status === 403);

  // Keycloak nicht erreichbar: lokal weg, ehrlich 502
  const d4 = issue(USER);
  who = userWith(d4.sid);
  assert.equal((await register(d4.t)).statusCode, 201);
  kc.netDown = true;
  r = await app.inject({ method: "DELETE", url: "/internal/v1/sessions/current", headers: H });
  assert.equal(r.statusCode, 502);
  assert.equal(await kv().get(SESSION_NS, `${USER}/${d4.sid}`), undefined);
});

// ---------------------------------------------------------------- Back-Channel-Logout

test("POST /internal/v1/backchannel-logout: Prüfung nach OIDC (Signatur, aud, iat, events, kein nonce, jti), passende Sitzungen weg", async () => {
  const { kc, issue, fetch } = fakeKeycloak();
  const s = newSessions(fetch);
  setUserSessions(s);
  const d1 = issue(USER);
  const d2 = issue(USER);
  const o1 = issue(OTHER);
  await s.register(userWith(d1.sid), d1.t);
  await s.register(userWith(d2.sid), d2.t);
  await s.register({ ...userWith(o1.sid), id: OTHER, claims: { sub: OTHER, sid: o1.sid } }, o1.t);
  const bad = async (form: string, why: RegExp, ct?: string) => {
    const r = await bcl(form, ct);
    assert.equal(r.statusCode, 400, `${why}: ${r.body}`);
    assert.equal(r.json().error, "invalid_request");
    assert.match(r.json().error_description, why);
    assert.equal(r.headers["cache-control"], "no-store");
  };
  const tk = (p: Record<string, unknown>, o?: { key?: CryptoKey; iat?: number }) => logoutToken(p, o).then((t) => `logout_token=${t}`);
  // ohne Kennung erreichbar (Keycloak schickt keine), aber nur mit gültigem Logout-Token
  await bad("", /fehlt/);
  await bad(JSON.stringify({ logout_token: "x" }), /fehlt/, "application/json");
  await bad("logout_token=kaputt", /ungültig/);
  await bad(await tk({ sub: USER, sid: d1.sid }, { key: (await generateKeyPair("RS256")).privateKey }), /ungültig/);
  await bad(await tk({ sub: USER, sid: d1.sid, nonce: "n" }), /nonce/);
  await bad(await tk({ sub: USER, sid: d1.sid, events: { "http://example.org/anders": {} } }), /events/);
  await bad(await tk({ sub: USER, sid: d1.sid, events: { [BCL]: "kein Objekt" } }), /events/);
  await bad(await tk({}), /ohne sub und sid/);
  await bad(await tk({ sub: USER, sid: d1.sid }, { iat: Math.floor(Date.now() / 1000) - 3600 }), /ungültig/);
  const fremd = await new SignJWT({ events: { [BCL]: {} }, sub: USER, sid: d1.sid }).setProtectedHeader({ alg: "RS256", kid: "realm-1" })
    .setIssuer(ISS).setAudience("anderer-client").setIssuedAt().sign(realm.privateKey);
  await bad(`logout_token=${fremd}`, /ungültig/);
  const anderer = await new SignJWT({ events: { [BCL]: {} }, sub: USER, sid: d1.sid }).setProtectedHeader({ alg: "RS256", kid: "realm-1" })
    .setIssuer("https://boese.example/realms/x").setAudience("idiotencloud-web").setIssuedAt().sign(realm.privateKey);
  await bad(`logout_token=${anderer}`, /ungültig/);
  assert.equal((await kv().list(SESSION_NS)).length, 3, "nichts entfernt");

  // gültig mit sid: genau dieses Gerät
  const good = await tk({ sub: USER, sid: d1.sid });
  let r = await bcl(good);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.headers["cache-control"], "no-store");
  assert.equal(await kv().get(SESSION_NS, `${USER}/${d1.sid}`), undefined);
  assert.ok(await kv().get(SESSION_NS, `${USER}/${d2.sid}`));
  assert.ok(logs.some((l) => l.msg === "benutzer-sitzung abgemeldet" && l.extra?.anlass === "back-channel-logout"));
  assert.deepEqual(kc.revoked, [], "bei Keycloak schon beendet: kein Widerruf");
  await bad(good, /schon verwendet/);
  // nur sid (ohne sub)
  r = await bcl(await tk({ sid: o1.sid }));
  assert.equal(r.statusCode, 200);
  assert.equal(await kv().get(SESSION_NS, `${OTHER}/${o1.sid}`), undefined);
  // nur sub: alle Sitzungen des Benutzers; unbekannte Sitzung ist kein Fehler
  assert.equal((await bcl(await tk({ sub: USER }))).statusCode, 200);
  assert.deepEqual(await s.list(USER), []);
  assert.equal((await bcl(await tk({ sub: USER, sid: "gibt-es-nicht" }))).statusCode, 200);
  await assert.rejects(userAccessToken(USER), (e: { status: number }) => e.status === 403);
});

test("Gemeinsames Abmelden: Back-Channel-Logout und Abmelden beenden die Anmeldung sofort (Access-Tokens abgelehnt), andere bleiben", async () => {
  const { issue, fetch } = fakeKeycloak();
  setUserSessions(newSessions(fetch));
  const d1 = issue(USER);
  const d2 = issue(USER);
  const o1 = issue(OTHER);
  const now = Math.floor(Date.now() / 1000);
  const tok = (sub: string, sid: string, iat = now) => ({ sub, sid, iat });
  assert.equal(await sessionEnded(tok(USER, d1.sid)), false);
  // Abmelden in einem anderen Dienst (z. B. OpenCloud): Keycloak meldet die Sitzung, auch wenn die Graph sie nicht abgelegt hat
  assert.equal((await bcl(`logout_token=${await logoutToken({ sub: USER, sid: d1.sid })}`)).statusCode, 200);
  assert.equal(await sessionEnded(tok(USER, d1.sid)), true, "sofort, nicht erst bei Ablauf des Access-Tokens");
  assert.equal(await sessionEnded(tok(USER, d2.sid)), false, "anderes Gerät bleibt angemeldet");
  assert.ok(logs.some((l) => l.msg === "anmeldung beendet" && l.extra?.anlass === "back-channel-logout"));
  clearEndedCache(); // andere Instanz: liest die gemeinsame Ablage
  assert.equal(await sessionEnded(tok(USER, d1.sid)), true);

  // Abmelden dieses Geräts über die Oberfläche
  who = userWith(d2.sid);
  assert.equal((await register(d2.t)).statusCode, 201);
  assert.equal((await app.inject({ method: "DELETE", url: "/internal/v1/sessions/current", headers: H })).statusCode, 204);
  assert.equal(await sessionEnded(tok(USER, d2.sid)), true, "trotz kurz zwischengespeichertem „nicht beendet“");

  // Logout-Token ohne sid: alle Anmeldungen des Benutzers bis iat, eine spätere Anmeldung gilt
  assert.equal((await bcl(`logout_token=${await logoutToken({ sub: OTHER }, { iat: now })}`)).statusCode, 200);
  assert.equal(await sessionEnded(tok(OTHER, o1.sid, now - 10)), true);
  assert.equal(await sessionEnded(tok(OTHER, "spaeter", now + 5)), false);

  // überall abmelden: jede beendete Sitzung; eine Anmeldung, die die Graph nicht kennt (bei Keycloak nicht widerrufen), gilt weiter
  const d3 = issue(USER);
  const d4 = issue(USER);
  for (const d of [d3, d4]) {
    who = userWith(d.sid);
    assert.equal((await register(d.t)).statusCode, 201);
  }
  assert.equal(await sessionEnded(tok(USER, d3.sid)), false);
  assert.equal((await app.inject({ method: "DELETE", url: "/internal/v1/sessions/me", headers: H })).statusCode, 204);
  assert.equal(await sessionEnded(tok(USER, d3.sid)), true);
  assert.equal(await sessionEnded(tok(USER, d4.sid)), true);
  assert.equal(await sessionEnded(tok(USER, "unbekannt")), false);

  // ohne eingerichtete Sitzungen: nichts abgelehnt
  setUserSessions(undefined);
  assert.equal(await sessionEnded(tok(USER, d1.sid)), false);
});

// ---------------------------------------------------------------- Nutzen: Anwendungen, Upload-Sitzungen, Webhooks

function realOpenCloud() {
  const k = fakeKeycloak();
  const D = "st$graphtest";
  const seen: string[] = [];
  // OpenCloud-Attrappe: App-Tokens (auth-app, Vertretung durch das Dienstkonto) und Basic-Anmeldung damit
  const oc = { minted: [] as string[], deny: 0 };
  k.f.on("POST", "/auth-app/tokens", (c) => {
    assert.equal(c.headers.authorization, "Bearer svc-token", "nur das Dienstkonto stellt aus");
    if (oc.deny) return { status: oc.deny, body: {} };
    const u = new URL(c.url);
    assert.equal(u.searchParams.get("userName"), "graph-test");
    assert.equal(u.searchParams.get("expiry"), "3600s");
    const t = `app-tok-${oc.minted.length + 1}`;
    oc.minted.push(t);
    return { body: { token: t, expiration_date: new Date(Date.now() + 3600_000).toISOString(), label: "Generated via Impersonation API" } };
  });
  const asUser = (h: string | undefined) => {
    const v = h ?? "";
    if (v.startsWith("Basic ")) {
      const [name, t] = Buffer.from(v.slice(6), "base64").toString().split(":");
      seen.push(`basic:${name}:${t}`);
      return name === "graph-test" && oc.minted.includes(t);
    }
    const t = v.replace(/^Bearer /, "");
    seen.push(t);
    return claims(t).sub === USER;
  };
  k.f.on("GET", "/graph/v1.0/me/drive", (c) => (asUser(c.headers.authorization) ? { body: { id: D, driveType: "personal", owner: { user: { id: "oc-graph-test" } } } } : { status: 401, body: {} }));
  k.f.on("GET", `/graph/v1.0/drives/${D}`, (c) => (asUser(c.headers.authorization) ? { body: { id: D, driveType: "personal", name: "Graph Test" } } : { status: 401, body: {} }));
  k.f.on("GET", `/graph/v1.0/drives/${D}/root/children`, (c) =>
    asUser(c.headers.authorization) ? { body: { value: [{ id: `${D}!a`, name: "a.txt", size: 1, file: { mimeType: "text/plain" }, parentReference: { driveId: D } }] } } : { status: 401, body: {} });
  setFetch(k.f.fetch);
  const cfg = {
    ...config,
    keycloak: { ...config.keycloak, adminUrl: "https://kc.test/admin/realms/idiotencloud", clientSecret: "s", tokenUrl: "https://kc.test/realms/idiotencloud/protocol/openid-connect/token" },
    opencloudUrl: "https://cloud.test",
    vaultKey: KEY,
  };
  const real = new RealServices(cfg, { fetch: k.fetch, log: (msg, extra) => logs.push({ msg, extra }) });
  setServices(real);
  const s = newSessions(k.fetch);
  setUserSessions(s);
  return { ...k, D, seen, s, oc, real };
}

test("Anwendung mit Files.Read.All auf /users/{id}/drive…: wie bei Microsoft ohne Anmeldung des Benutzers (App-Token, Basic), nichts abgelegt", async () => {
  const { seen, D, oc, kc } = realOpenCloud();
  who = appCaller(["Files.Read.All"]);
  const url = "/v1.0/users/graph-test@wolke.example/drive/root/children";
  const r = await app.inject({ method: "GET", url });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().value.map((x: { name: string }) => x.name), ["a.txt"]);
  assert.equal(kc.grants, 0, "keine Benutzer-Sitzung beteiligt");
  assert.ok(seen.length >= 2 && seen.every((t) => t === "basic:graph-test:app-tok-1"), "OpenCloud sieht das App-Token des Benutzers");
  assert.equal((await app.inject({ method: "GET", url: "/v1.0/users/graph-test@wolke.example/drive" })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/users/${USER}/drive/root/children` })).statusCode, 200);
  assert.deepEqual(oc.minted, ["app-tok-1"], "ein App-Token, wiederverwendet");
  assert.ok(!JSON.stringify(await kv().list(SESSION_NS)).includes("app-tok") && !JSON.stringify(await kv().list("vault")).includes("app-tok"), "App-Token nur im Arbeitsspeicher");
  assert.ok(logs.some((l) => l.msg === "app-token ausgestellt" && l.extra?.appId === "app" && !JSON.stringify(l.extra).includes("app-tok")), "Log ohne Token");
  assert.equal((await app.inject({ method: "GET", url: "/v1.0/users/niemand@wolke.example/drive/root/children" })).statusCode, 404);
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/drives/${D}/root/children` })).statusCode, 501);
  who = appCaller(["Mail.Read"]);
  assert.equal((await app.inject({ method: "GET", url })).statusCode, 403, "ohne Files-Rolle (Admin-Freigabe in Keycloak) kein Zugriff");
  // delegiert bleibt beim eigenen Token
  assert.deepEqual(await services().opencloud(user), { baseUrl: "https://cloud.test", token: "tok-user" });
});

test("Anwendung auf Dateien: gesperrter Benutzer, OpenCloud verweigert (Dienstkonto kein Admin), Benutzer ohne Laufwerk -> verständliche Fehler", async () => {
  let k = realOpenCloud();
  who = appCaller(["Files.Read.All"]);
  const url = "/v1.0/users/graph-test@wolke.example/drive/root/children";
  k.users[0].enabled = false;
  let r = await app.inject({ method: "GET", url });
  assert.equal(r.statusCode, 403, r.body);
  assert.equal(r.json().error.code, "accessDenied");
  assert.match(r.json().error.message, /disabled/);
  assert.equal(k.oc.minted.length, 0, "für gesperrte Benutzer wird nichts ausgestellt");
  assert.ok(logs.some((l) => l.msg === "app-token verweigert" && l.extra?.grund === "gesperrt"));

  k = realOpenCloud();
  k.oc.deny = 403;
  r = await app.inject({ method: "GET", url });
  assert.equal(r.statusCode, 403, r.body);
  assert.match(r.json().error.message, /Admin role/);

  k = realOpenCloud();
  k.oc.deny = 404;
  r = await app.inject({ method: "GET", url });
  assert.equal(r.statusCode, 404, r.body);
  assert.match(r.json().error.message, /no drive yet/);
});

test("Upload-Sitzung ohne fileSize: andere Instanz, Anmeldung des Aufrufers abgelaufen -> Token aus der laufenden Sitzung", async () => {
  const f = installFakes();
  const { testCaller } = await import("../files/testing.js");
  const D = "st$sp";
  const SP = `/remote.php/dav/spaces/${D}`;
  f.on("GET", "/graph/v1.0/me/drive", { body: { id: D, driveType: "personal" } });
  f.on("PROPFIND", `${SP}/gross.bin`, { status: 404 });
  f.on("POST", SP, { status: 201, headers: { location: "https://cloud.test/data/tus/TRANSFER.X" } });
  f.on("PATCH", "/data/tus/TRANSFER.X", (c) => ({ status: 204, headers: { "upload-offset": String(Number(c.headers["upload-offset"]) + c.body.length), "oc-fileid": `${D}!g` } }));
  const s = await app.inject({ method: "POST", url: "/v1.0/me/drive/root:/gross.bin:/createUploadSession", payload: {} });
  assert.equal(s.statusCode, 200, s.body);
  const sid = new URL(s.json().uploadUrl).pathname.split("/").pop()!;
  assert.equal(f.find("POST", SP).length, 0, "TUS erst mit dem ersten Fragment");
  const st = await import("../files/state.js");
  const sess = (await st.getSession(sid))!;
  assert.equal(sess.tokenUserId, testCaller.id);
  assert.ok(!JSON.stringify(sess).includes("tok-oc"), "kein Bearer in der Ablage");
  await st.dropSession(sid);
  await kv().put("files.uploadSession", sid, sess);
  setAuthOverride(undefined);
  const put = (from: number, data: string, total: number) => app.inject({
    method: "PUT", url: `/v1.0/uploadSessions/${sid}`, payload: Buffer.from(data),
    headers: { "content-type": "application/octet-stream", "content-range": `bytes ${from}-${from + data.length - 1}/${total}` },
  });
  assert.equal((await put(0, "abc", 6)).statusCode, 202);
  assert.equal(f.find("POST", SP)[0].headers.authorization, `Bearer tok-sitzung-${testCaller.id}`);
  const done = await put(3, "def", 6);
  assert.equal(done.statusCode, 201, done.body);
  assert.equal(done.json().id, `${D}!g`);
});

test("Datei-Webhook: Abgleich nur mit laufender Anmeldung, ETag der Wurzel -> 'updated'; abgemeldet -> reauthorizationRequired", async () => {
  const f = installFakes();
  const { testCaller } = await import("../files/testing.js");
  subs.setSubscriptionStore(new subs.KvSubscriptionStore());
  const got: { value: { changeType?: string; resource?: string; lifecycleEvent?: string; resourceData?: { "@odata.type": string; id: string } }[] }[] = [];
  subs.setFetch(async (u, init) => {
    const tok = new URL(String(u)).searchParams.get("validationToken");
    if (tok) return new Response(tok, { status: 200 });
    got.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 202 });
  });
  const D = "st$sp";
  let etag = '"e1"';
  f.on("GET", "/graph/v1.0/me/drive", { body: { id: D, driveType: "personal" } });
  f.on("PROPFIND", `/remote.php/dav/spaces/${D}`, () => ({ status: 207, body: multistatus([{ href: `/remote.php/dav/spaces/${D}/`, id: `${D}!root`, folder: true, etag }]) }));
  const create = (changeType: string, resource = "me/drive/root") => app.inject({
    method: "POST", url: "/v1.0/subscriptions",
    payload: { changeType, resource, notificationUrl: "https://hook.example/n", lifecycleNotificationUrl: "https://hook.example/life", expirationDateTime: new Date(Date.now() + 3600_000).toISOString() },
  });
  let r = await create("created,updated");
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error.message, /only changeType 'updated'/);
  r = await create("updated");
  assert.equal(r.statusCode, 201, r.body);
  assert.equal((await w.runSubscriptionTick()).notified, 0, "Grundstand beim Anlegen");
  const props = f.find("PROPFIND", `/remote.php/dav/spaces/${D}`);
  assert.ok(props.length >= 1 && props.every((c) => c.headers.authorization === `Bearer tok-sitzung-${testCaller.id}`), "Token aus der Anmeldung des Eigentümers");
  etag = '"e2"';
  assert.equal((await w.runSubscriptionTick()).notified, 1);
  const n = got.at(-1)!.value[0];
  assert.equal(n.changeType, "updated");
  assert.equal(n.resource, "me/drive/root");
  assert.equal(n.resourceData!["@odata.type"], "#Microsoft.Graph.DriveItem");
  assert.equal(n.resourceData!.id, `${D}!root`);
  assert.equal((await w.runSubscriptionTick()).notified, 0);
  // abgemeldet / Sitzung abgelaufen -> reauthorizationRequired, Abgleich ruht
  setServices({ ...services(), opencloudFor: async () => { throw NotSignedIn(); } });
  got.length = 0;
  etag = '"e3"';
  await w.runSubscriptionTick();
  assert.deepEqual(got.map((g) => g.value[0].lifecycleEvent), ["reauthorizationRequired"]);
  got.length = 0;
  await w.runSubscriptionTick();
  assert.equal(got.length, 0, "ruht bis reauthorize");
  // Anwendungen: nur users/{id}/drive/root
  setAuthOverride(async () => appCaller(["Files.Read.All"]));
  r = await create("updated", `drives/${D}/root`);
  assert.equal(r.statusCode, 400);
  setAuthOverride(undefined);
});

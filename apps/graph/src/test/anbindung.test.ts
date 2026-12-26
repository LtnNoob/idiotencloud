// Echte Anbindung mit Attrappen: Tresor, App-Passwörter (Selbstheilung), RealServices, Berechtigungen, Upload-Sitzungen
// ohne gespeichertes Token, Bereitschaft.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.PUBLIC_URL = "https://graph.test";
const { buildApp } = await import("../app.js");
const { setAuthOverride, appOf } = await import("../auth.js");
const { Vault, parseVaultKey } = await import("../lib/vault.js");
const { MemoryKv, setKvStore, kv } = await import("../lib/store.js");
const { AppPasswords, generateAppPassword } = await import("../backend/apppass.js");
const { MailcowApi } = await import("../backend/mailcow.js");
const { RealServices } = await import("../backend/real.js");
const { MailZugaenge, IDLE_MS, sitzungsKuerzel } = await import("../backend/mailzugang.js");
const { setMailDauerZugangFest } = await import("../lib/einstellungen.js");
const { decide, setSharingCheck } = await import("../lib/permissions.js");
const { clearIdentityCache } = await import("../lib/identity.js");
const { addReadinessCheck, clearReadinessChecks } = await import("../lib/health.js");
const { setMailTestHooks } = await import("../mail/context.js");
const { FakeMailBackend } = await import("../mail/fake.js");
const { forgetSharedMailboxes } = await import("../mail/shared.js");
const { installFakes, multistatus, FakeHttp } = await import("../files/testing.js");
const { setFetch } = await import("../files/runtime.js");
const { setServices } = await import("../lib/services.js");
const { config } = await import("../config.js");
type Caller = import("../auth.js").Caller;

const KEY = randomBytes(32).toString("base64");
const user: Caller = {
  id: "aaaaaaaa-0000-0000-0000-000000000001", username: "graph-test", email: "graph-test@wolke.example", name: "Graph Test",
  groups: [], scopes: ["idiotencloud-graph"], token: "tok-user", claims: { sub: "aaaaaaaa-0000-0000-0000-000000000001", exp: Math.floor(Date.now() / 1000) + 300 },
};
const appCaller = (roles: string[]): Caller => ({
  id: "bbbbbbbb-0000-0000-0000-000000000002", username: "service-account-app", groups: [], scopes: [], token: "tok-app",
  claims: { sub: "bbbbbbbb-0000-0000-0000-000000000002", client_id: "app" }, app: { clientId: "app", roles },
});

const app = await buildApp();
after(async () => { await app.close(); setAuthOverride(undefined); });
beforeEach(() => { setKvStore(new MemoryKv()); clearIdentityCache(); setSharingCheck(undefined); clearReadinessChecks(); });

// ---------------------------------------------------------------- Tresor

test("Tresor: AES-256-GCM, falscher Schlüssel oder anderer Name -> unlesbar, Schlüssel hex/base64", async () => {
  const v = new Vault(KEY);
  await v.put("a", { pass: "geheim" });
  const raw = await kv().get<{ data: string }>("vault", "a");
  assert.ok(raw && !JSON.stringify(raw).includes("geheim"));
  assert.deepEqual(await v.get("a"), { pass: "geheim" });
  assert.equal(await new Vault(randomBytes(32)).get("a"), undefined);
  await kv().put("vault", "b", raw);
  assert.equal(await v.get("b"), undefined, "AAD bindet an den Namen");
  assert.equal(parseVaultKey("00".repeat(32)).length, 32);
  assert.throws(() => parseVaultKey("zu-kurz"));
});

// ---------------------------------------------------------------- KvStore: atomares Anlegen, Sperre des Abo-Abgleichs

test("KvStore.putIfAbsent: nur wenn frei oder abgelaufen; Watcher-Sperre darauf", async () => {
  const s = new MemoryKv();
  setKvStore(s);
  assert.equal(await s.putIfAbsent("n", "k", 1, 1), true);
  assert.equal(await s.putIfAbsent("n", "k", 2), false);
  assert.equal(await s.get("n", "k"), 1);
  const ok = await Promise.all([s.putIfAbsent("n", "x", "a"), s.putIfAbsent("n", "x", "b")]);
  assert.deepEqual(ok.filter(Boolean).length, 1, "gleichzeitig gewinnt genau einer");
  await new Promise((r) => setTimeout(r, 1100));
  assert.equal(await s.putIfAbsent("n", "k", 3), true, "abgelaufen zählt als frei");
  const { acquireLock, releaseLock } = await import("../lib/subscription-watcher.js");
  assert.equal(await acquireLock(60_000), true);
  assert.equal(await acquireLock(60_000), true, "eigene Sperre wird verlängert");
  await releaseLock();
  await kv().put("subscription-lock", "watcher", { holder: "andere", until: Date.now() + 60_000 }, 60);
  assert.equal(await acquireLock(60_000), false);
});

test("Abo einer Anwendung: synthetischer Aufrufer trägt die App-Rollen", async () => {
  const { syntheticCaller } = await import("../lib/subscription-watcher.js");
  const c = syntheticCaller({ id: "s", ownerId: "o", creatorId: "o", resource: "users/a@b/messages", changeType: "created", notificationUrl: "https://x", expirationDateTime: new Date().toISOString(), latestSupportedTlsVersion: "v1_2", owner: { username: "service-account-x", mailbox: "a@b", app: { clientId: "x", roles: ["Mail.Read"] } } });
  assert.deepEqual(c.app, { clientId: "x", roles: ["Mail.Read"] });
});

// ---------------------------------------------------------------- App-Passwörter

interface McEntry { id: number; name: string; mailbox: string; active: number; imap_access: number; smtp_access: number; dav_access: number; sieve_access: number; password: string }
function fakeMailcow() {
  const f = new FakeHttp();
  const st = { entries: [] as McEntry[], next: 10, mailboxes: new Set(["graph-test@wolke.example", "anna@wolke.example"]) };
  st.entries.push({ id: 1, name: "Fremdes Gerät", mailbox: "graph-test@wolke.example", active: 1, imap_access: 1, smtp_access: 0, dav_access: 0, sieve_access: 0, password: "x" });
  f.on("GET", /^\/api\/v1\/get\/mailbox\//, (c) => {
    const a = decodeURIComponent(c.path.split("/").pop()!);
    return { body: st.mailboxes.has(a) ? { username: a, active: 1 } : {} };
  });
  f.on("GET", /^\/api\/v1\/get\/app-passwd\/all\//, (c) => {
    const a = decodeURIComponent(c.path.split("/").pop()!);
    return { body: st.entries.filter((e) => e.mailbox === a).map(({ password: _p, ...e }) => e) };
  });
  f.on("POST", "/api/v1/add/app-passwd", (c) => {
    const b = JSON.parse(c.body.toString());
    assert.equal(c.headers["x-api-key"], "mc-key");
    assert.equal(b.app_passwd, b.app_passwd2);
    const has = (p: string) => (b.protocols.includes(p) ? 1 : 0);
    st.entries.push({ id: st.next++, name: b.app_name, mailbox: b.username, active: Number(b.active), imap_access: has("imap_access"), smtp_access: has("smtp_access"), dav_access: has("dav_access"), sieve_access: has("sieve_access"), password: b.app_passwd });
    return { body: [{ type: "success", msg: ["app_passwd_added"] }] };
  });
  f.on("POST", "/api/v1/delete/app-passwd", (c) => {
    const ids = (JSON.parse(c.body.toString()) as string[]).map(Number);
    st.entries = st.entries.filter((e) => !ids.includes(e.id));
    return { body: [{ type: "success", msg: ["app_passwd_removed"] }] };
  });
  // IMAP-Anmeldung prüft gegen den Mailcow-Stand
  const login = async (address: string, pass: string) => st.entries.some((e) => e.mailbox === address && e.password === pass && e.active === 1 && e.imap_access === 1);
  return { f, st, login };
}

test("App-Passwort: anlegen, verschlüsselt ablegen, wiederverwenden, Selbstheilung bei Löschung/Rechten/Anmeldung", async () => {
  const { f, st, login } = fakeMailcow();
  let logins = 0;
  const pw = new AppPasswords(new MailcowApi("https://mc.test", "mc-key", f.fetch), new Vault(KEY), "IdiotenCloud Graph", async (a, p) => { logins++; return login(a, p); }, { settleMs: 1 });
  const p1 = await pw.get("Graph-Test@wolke.example");
  const mine = st.entries.filter((e) => e.name === "IdiotenCloud Graph");
  assert.equal(mine.length, 1);
  assert.deepEqual([mine[0].imap_access, mine[0].smtp_access, mine[0].dav_access, mine[0].sieve_access], [1, 1, 1, 1]);
  assert.equal(mine[0].password, p1);
  assert.ok(/[A-Z]/.test(p1) && /[a-z]/.test(p1) && /\d/.test(p1) && /[-_.!]/.test(p1) && p1.length >= 32);
  // zweiter Abruf: aus dem Tresor, ohne Mailcow
  const calls = f.calls.length;
  assert.equal(await pw.get("graph-test@wolke.example"), p1);
  assert.equal(f.calls.length, calls);
  // gleichzeitige Abrufe legen nur eins an
  pw.invalidate("graph-test@wolke.example");
  const [a, b] = await Promise.all([pw.get("graph-test@wolke.example"), pw.get("graph-test@wolke.example")]);
  assert.equal(a, b);
  assert.equal(st.entries.filter((e) => e.name === "IdiotenCloud Graph").length, 1);
  // in Mailcow gelöscht -> neu
  st.entries = st.entries.filter((e) => e.name !== "IdiotenCloud Graph");
  pw.invalidate("graph-test@wolke.example");
  const p2 = await pw.get("graph-test@wolke.example");
  assert.notEqual(p2, p1);
  // Rechte entzogen -> altes gelöscht, neues angelegt
  st.entries.find((e) => e.name === "IdiotenCloud Graph")!.dav_access = 0;
  pw.invalidate("graph-test@wolke.example");
  const p3 = await pw.get("graph-test@wolke.example");
  assert.notEqual(p3, p2);
  assert.equal(st.entries.filter((e) => e.name === "IdiotenCloud Graph").length, 1);
  // Anmeldung schlägt fehl (z. B. Passwort geändert) -> neu
  st.entries.find((e) => e.name === "IdiotenCloud Graph")!.password = "anders";
  pw.invalidate("graph-test@wolke.example");
  assert.notEqual(await pw.get("graph-test@wolke.example"), p3);
  // fremde App-Passwörter bleiben unberührt
  assert.ok(st.entries.some((e) => e.name === "Fremdes Gerät"));
  assert.ok(logins > 0);
  assert.equal(generateAppPassword(40).length, 40);
});

test("Mailcow-API: ein Netzfehler (geschlossene Keep-Alive-Verbindung) wird einmal wiederholt, ein zweiter gemeldet", async () => {
  let n = 0;
  const api = new MailcowApi("https://mc.test", "k", async () => {
    n++;
    if (n === 1 || n >= 3) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_SOCKET" } });
    return new Response("[]", { status: 200 });
  });
  assert.deepEqual(await api.appPasswords("a@b"), []);
  // Rohtext nur im Server-Log (intern), nicht in der Meldung (Pentest F-19)
  await assert.rejects(api.appPasswords("a@b"), (e: Error & { intern?: string }) =>
    /fetch failed \(UND_ERR_SOCKET\)/.test(e.intern ?? "") && !/fetch failed/.test(e.message));
});

test("App-Passwort: Netzfehler bei der Prüfung heilt nicht (kein Löschen)", async () => {
  const { f, st, login } = fakeMailcow();
  let down = false;
  const pw = new AppPasswords(new MailcowApi("https://mc.test", "mc-key", f.fetch), new Vault(KEY), "IdiotenCloud Graph", async (a, p) => { if (down) throw new Error("Netz weg"); return login(a, p); }, { settleMs: 1 });
  await pw.get("graph-test@wolke.example");
  const before = st.entries.map((e) => e.id);
  down = true;
  pw.invalidate("graph-test@wolke.example");
  await assert.rejects(pw.get("graph-test@wolke.example"));
  assert.deepEqual(st.entries.map((e) => e.id), before);
});

// ---------------------------------------------------------------- RealServices

function realSetup() {
  const { f, st, login } = fakeMailcow();
  const kc = [
    { id: user.id, username: "graph-test", email: "graph-test@wolke.example", firstName: "Graph", lastName: "Test" },
    { id: "cccccccc-0000-0000-0000-000000000003", username: "anna", email: "anna@wolke.example" },
    { id: "dddddddd-0000-0000-0000-000000000004", username: "ohnepost", email: "ohne@wolke.example" },
  ];
  f.on("POST", "/realms/idiotencloud/protocol/openid-connect/token", (c) => {
    assert.match(c.body.toString(), /grant_type=client_credentials/);
    return { body: { access_token: "svc-token", expires_in: 300 } };
  });
  f.on("GET", /^\/admin\/realms\/idiotencloud\/users/, (c) => {
    assert.equal(c.headers.authorization, "Bearer svc-token");
    const u = new URL(c.url);
    const id = /\/users\/([^/?]+)$/.exec(u.pathname)?.[1];
    if (id) { const hit = kc.find((x) => x.id === id); return hit ? { body: hit } : { status: 404, body: {} }; }
    const email = u.searchParams.get("email");
    const name = u.searchParams.get("username");
    return { body: kc.filter((x) => (email && x.email === email) || (name && x.username === name)) };
  });
  setFetch(f.fetch);
  const cfg = {
    ...config,
    keycloak: { ...config.keycloak, adminUrl: "https://kc.test/admin/realms/idiotencloud", clientSecret: "s", tokenUrl: "https://kc.test/realms/idiotencloud/protocol/openid-connect/token" },
    mailcow: { ...config.mailcow, url: "https://mc.test", apiKey: "mc-key" },
    mail: { host: "mail.test", imapPort: 993, smtpPort: 587, sievePort: 4190 },
    sogoDavUrl: "https://mail.test/SOGo/dav",
    opencloudUrl: "https://cloud.test",
    vaultKey: KEY,
  };
  const real = new RealServices(cfg, { fetch: f.fetch, login });
  setServices(real);
  // die Tests dieser Datei prüfen den Zugang ohne Anmeldung (Anwendung, Abgleich): Dauer-Zugang ein, wenn nicht anders gesagt
  setMailDauerZugangFest(true);
  return { real, f, st };
}

// ---------------------------------------------------------------- Mail-Zugang je Anmeldung (Standard) und Dauer-Zugang

const mitSid = (sid: string): Caller => ({ ...user, claims: { ...user.claims, sid } });
const NAME = "IdiotenCloud Graph";

test("App-Passwort je Anmeldung: eigener Eintrag je Sitzung, einzeln widerrufbar, das Dauer-Passwort bleibt davon getrennt", async () => {
  const { f, st, login } = fakeMailcow();
  const pw = new AppPasswords(new MailcowApi("https://mc.test", "mc-key", f.fetch), new Vault(KEY), NAME, login, { settleMs: 1 });
  const A = "graph-test@wolke.example";
  const [p1, p2, dauer] = [await pw.get(A, "sitzung1"), await pw.get(A, "sitzung2"), await pw.get(A)];
  assert.equal(new Set([p1, p2, dauer]).size, 3, "drei verschiedene Passwörter");
  assert.deepEqual(st.entries.filter((e) => e.name.startsWith(NAME)).map((e) => e.name).sort(), [NAME, `${NAME} #sitzung1`, `${NAME} #sitzung2`]);
  assert.equal(await pw.get(A, "sitzung1"), p1, "wiederverwendet");
  // Heilen einer Sitzung lässt die anderen stehen
  st.entries.find((e) => e.name === `${NAME} #sitzung1`)!.password = "anders";
  pw.invalidate(A);
  assert.notEqual(await pw.get(A, "sitzung1"), p1);
  assert.equal(await pw.get(A, "sitzung2"), p2);
  assert.equal(await pw.get(A), dauer);
  // Widerruf einer Sitzung: nur ihr Eintrag und ihr Tresor-Eintrag
  assert.equal(await pw.revoke(A, "sitzung2"), 1);
  assert.deepEqual(st.entries.filter((e) => e.name.startsWith(NAME)).map((e) => e.name).sort(), [NAME, `${NAME} #sitzung1`]);
  assert.equal(await new Vault(KEY).get(`mailcow-app-password:${A}#sitzung2`), undefined);
  assert.ok(await new Vault(KEY).get(`mailcow-app-password:${A}#sitzung1`));
  assert.equal(await pw.revoke(A), 1);
  assert.equal(await pw.revoke(A), 0, "nichts mehr da");
  assert.ok(st.entries.some((e) => e.name === "Fremdes Gerät"), "fremde App-Passwörter bleiben");
});

test("Standard (Dauer-Zugang aus): Postfach nur mit Anmeldung einer Person; Anwendung, Abgleich und Token ohne sid 403", async () => {
  const { real, st } = realSetup();
  setMailDauerZugangFest(false);
  try {
    const { syntheticCaller } = await import("../lib/subscription-watcher.js");
    const verweigert = (e: { status: number; code: string; message: string }) => e.status === 403 && e.code === "ErrorAccessDenied" && /standing access|Dauer-Zugang/.test(e.message);
    await assert.rejects(real.mail(user), verweigert, "Token ohne sid");
    await assert.rejects(real.mail(appCaller(["Mail.Read"]), "anna"), verweigert, "Anwendung");
    await assert.rejects(real.dav(appCaller(["Calendars.Read"]), "anna"), verweigert);
    const abo = syntheticCaller({ id: "s", ownerId: user.id, creatorId: user.id, resource: "me/messages", changeType: "created", notificationUrl: "https://x", expirationDateTime: new Date().toISOString(), latestSupportedTlsVersion: "v1_2", owner: { username: "graph-test", email: "graph-test@wolke.example" } });
    await assert.rejects(real.mail(abo), verweigert, "Hintergrund-Abgleich eines Abos");
    assert.equal(st.entries.filter((e) => e.name.startsWith(NAME)).length, 0, "nichts angelegt");
    assert.equal(await real.standingMailAccess(), false);

    // angemeldet: Passwort dieser Anmeldung, für Mail und DAV dasselbe; eine zweite Anmeldung bekommt ein eigenes
    const a = await real.mail(mitSid("sid-laptop"));
    const k = sitzungsKuerzel("sid-laptop");
    assert.match(k, /^[\w-]{16}$/);
    assert.ok(!k.includes("sid-laptop"), "die sid selbst steht nicht im Namen");
    assert.equal(st.entries.find((e) => e.name === `${NAME} #${k}`)!.password, a.pass);
    assert.equal((await real.dav(mitSid("sid-laptop"))).pass, a.pass);
    const b = await real.mail(mitSid("sid-handy"));
    assert.notEqual(b.pass, a.pass);
    assert.equal(st.entries.filter((e) => e.name === NAME).length, 0, "kein Dauer-Passwort");
    assert.equal(await real.zugaenge.anzahl(), 2);
    const buch = await kv().list<{ userId: string; address: string }>("mailZugang");
    assert.ok(buch.every((e) => e.value.userId === user.id && e.value.address === "graph-test@wolke.example"));
    assert.ok(!JSON.stringify(buch).includes(a.pass), "das Buch enthält kein Passwort");

    // Abmelden einer Anmeldung: ihr Passwort ist sofort weg, die andere arbeitet weiter
    assert.equal(await real.zugaenge.beendeSitzung(user.id, "sid-laptop", "abgemeldet"), 1);
    assert.equal(st.entries.some((e) => e.name === `${NAME} #${k}`), false);
    assert.equal((await real.mail(mitSid("sid-handy"))).pass, b.pass);
    assert.equal(await real.zugaenge.anzahl(), 1);
    // fremde Benutzer-ID mit derselben sid löscht nichts
    assert.equal(await real.zugaenge.beendeSitzung("jemand-anders", "sid-handy", "x"), 0);
  } finally {
    setMailDauerZugangFest(true);
  }
});

test("Aufräumen: beendete Anmeldungen und lange ungenutzte Passwörter verschwinden; Umschalten löscht die jeweils andere Art", async () => {
  const { f, st, login } = fakeMailcow();
  const sessions = await import("../lib/sessions.js");
  const pw = new AppPasswords(new MailcowApi("https://mc.test", "mc-key", f.fetch), new Vault(KEY), NAME, login, { settleMs: 1 });
  let jetzt = Date.now();
  const logs: string[] = [];
  const z = new MailZugaenge(pw, (m) => logs.push(m), () => jetzt);
  const A = "graph-test@wolke.example";
  // Sitzungsverwaltung "eingerichtet" (sessionEnded prüft sonst nichts)
  sessions.setUserSessions({ touch: async () => undefined } as unknown as InstanceType<typeof sessions.UserSessions>);
  try {
    await z.passwort(user.id, "sid-1", A);
    await z.passwort(user.id, "sid-2", A);
    await z.passwort(user.id, "sid-3", "anna@wolke.example");
    assert.deepEqual(await z.raeumeAuf(), { geprueft: 3, entfernt: 0 });
    // sid-1 per Back-Channel-Logout beendet
    await kv().put(sessions.ENDED_NS, "sid:sid-1", { at: Math.floor(jetzt / 1000), anlass: "test" }, 600);
    sessions.clearEndedCache();
    assert.deepEqual(await z.raeumeAuf(), { geprueft: 3, entfernt: 1 });
    assert.equal(st.entries.some((e) => e.name === `${NAME} #${sitzungsKuerzel("sid-1")}`), false);
    // sid-2 wird weiter benutzt, sid-3 nicht: nach der Leerlaufzeit ist nur sid-3 weg
    jetzt += IDLE_MS - 60_000;
    await z.passwort(user.id, "sid-2", A);
    jetzt += 120_000;
    assert.deepEqual(await z.raeumeAuf(), { geprueft: 2, entfernt: 1 });
    assert.deepEqual(st.entries.filter((e) => e.name.startsWith(`${NAME} #`)).map((e) => e.name), [`${NAME} #${sitzungsKuerzel("sid-2")}`]);
    // Mailcow nicht erreichbar: der Eintrag bleibt im Buch und wird beim nächsten Mal erneut versucht
    f.on("POST", "/api/v1/delete/app-passwd", { status: 500 });
    assert.equal(await z.entferneAlleSitzungen("test"), 0);
    assert.equal(await z.anzahl(), 1);
    assert.ok(logs.includes("mail-zugang fehler"));
    f.on("POST", "/api/v1/delete/app-passwd", (c) => {
      const ids = (JSON.parse(c.body.toString()) as string[]).map(Number);
      st.entries = st.entries.filter((e) => !ids.includes(e.id));
      return { body: [{ type: "success", msg: ["app_passwd_removed"] }] };
    });
    assert.equal(await z.entferneAlleSitzungen("dauer-zugang eingeschaltet"), 1);
    assert.equal(await z.anzahl(), 0);
    // Dauer-Passwörter aller Postfächer löschen (Dauer-Zugang aus)
    await pw.get(A);
    await pw.get("anna@wolke.example");
    assert.equal(await z.entferneDauerPasswoerter([A, "anna@wolke.example", "ohne@wolke.example"], "start"), 2);
    assert.equal(st.entries.filter((e) => e.name.startsWith(NAME)).length, 0);
    assert.ok(st.entries.some((e) => e.name === "Fremdes Gerät"));
  } finally {
    sessions.setUserSessions(undefined);
    sessions.clearEndedCache();
  }
});

test("RealServices: delegiert eigenes Postfach, fremdes 403; App per UPN/ID; /me für App 400; ohne Postfach 404", async () => {
  const { real, st } = realSetup();
  const m = await real.mail(user);
  assert.equal(m.user, "graph-test@wolke.example");
  assert.equal(m.host, "mail.test");
  assert.equal(m.sievePort, 4190);
  assert.equal(m.pass, st.entries.find((e) => e.name === "IdiotenCloud Graph")!.password);
  assert.equal((await real.mail(user, "GRAPH-TEST@wolke.example")).user, "graph-test@wolke.example");
  const d = await real.dav(user);
  assert.equal(d.baseUrl, "https://mail.test/SOGo/dav/graph-test@wolke.example/");
  await assert.rejects(real.mail(user, "anna@wolke.example"), (e: { status: number; code: string }) => e.status === 403 && e.code === "ErrorAccessDenied");
  const a = appCaller(["Mail.Read"]);
  assert.equal((await real.mail(a, "anna")).user, "anna@wolke.example");
  assert.equal((await real.mail(a, "cccccccc-0000-0000-0000-000000000003")).user, "anna@wolke.example");
  await assert.rejects(real.mail(a), (e: { status: number }) => e.status === 400);
  await assert.rejects(real.mail(a, "niemand@wolke.example"), (e: { status: number; code: string }) => e.status === 404 && e.code === "ErrorInvalidUser");
  await assert.rejects(real.mail(a, "ohnepost"), (e: { status: number; code: string }) => e.status === 404 && e.code === "MailboxNotEnabledForRESTAPI");
  await assert.rejects(real.opencloud(a), (e: { status: number }) => e.status === 501);
  assert.deepEqual(await real.opencloud(user), { baseUrl: "https://cloud.test", token: "tok-user" });
  const dir = await real.directory();
  assert.equal(await dir.getServiceToken(), "svc-token");
});

test("RealServices: Dienstkonto-Token wird bis kurz vor Ablauf wiederverwendet", async () => {
  const { real, f } = realSetup();
  await real.serviceToken();
  await real.serviceToken();
  await Promise.all([real.serviceToken(), real.serviceToken()]);
  assert.equal(f.find("POST", "/realms/idiotencloud/protocol/openid-connect/token").length, 1);
});

// ---------------------------------------------------------------- Berechtigungen

test("Berechtigungen: Tabelle Pfad -> Recht", () => {
  const roles = (m: string, p: string) => { const d = decide(m, p); return d.kind === "check" ? d.roles : d.kind; };
  assert.deepEqual(roles("GET", "/v1.0/users/x/messages"), ["Mail.Read", "Mail.ReadWrite", "Mail.ReadBasic", "Mail.ReadBasic.All"]);
  assert.deepEqual(roles("POST", "/v1.0/users/x/sendMail"), ["Mail.Send"]);
  assert.deepEqual(roles("POST", "/v1.0/users/x/messages/abc/reply"), ["Mail.Send"]);
  assert.deepEqual(roles("PATCH", "/v1.0/users/x/messages/abc"), ["Mail.ReadWrite"]);
  assert.deepEqual(roles("GET", "/v1.0/users/x/mailboxSettings"), ["MailboxSettings.Read", "MailboxSettings.ReadWrite"]);
  assert.deepEqual(roles("POST", "/v1.0/users/x/mailFolders/inbox/messageRules"), ["MailboxSettings.ReadWrite"]);
  assert.deepEqual(roles("POST", "/v1.0/users/x/calendar/getSchedule"), ["Calendars.Read", "Calendars.ReadWrite", "Calendars.ReadBasic"]);
  assert.deepEqual(roles("DELETE", "/v1.0/users/x/events/1"), ["Calendars.ReadWrite"]);
  assert.deepEqual(roles("GET", "/v1.0/users/x/contacts"), ["Contacts.Read", "Contacts.ReadWrite"]);
  assert.deepEqual(roles("POST", "/v1.0/users/x/todo/lists"), ["Tasks.ReadWrite.All"]);
  assert.deepEqual(roles("GET", "/v1.0/users/x/drive/root/children"), ["Files.Read.All", "Files.ReadWrite.All", "Sites.Read.All", "Sites.ReadWrite.All"]);
  assert.ok((roles("GET", "/v1.0/users") as string[]).includes("User.Read.All"));
  assert.ok((roles("POST", "/v1.0/users/x/checkMemberGroups") as string[]).includes("User.Read.All"));
  assert.ok((roles("GET", "/v1.0/groups/g/members") as string[]).includes("Group.Read.All"));
  assert.ok((roles("GET", "/v1.0/groups/g/drive/root") as string[]).includes("Files.Read.All"));
  assert.equal(roles("PUT", "/v1.0/uploadSessions/abc"), "public");
  assert.equal(roles("PUT", "/v1.0/attachmentSessions/abc"), "public");
  assert.equal(roles("GET", "/readyz"), "public");
  assert.equal(roles("POST", "/v1.0/search/query"), "delegatedOnly");
  assert.equal(roles("GET", "/v1.0/users/x/irgendwas"), "unmapped");
});

test("Berechtigungen (Hook): App braucht Rolle, /me ist für Apps 400, delegiert fremd 403", async () => {
  const fake = new FakeMailBackend();
  let who: Caller = appCaller([]);
  setAuthOverride(async () => who);
  setMailTestHooks({ auth: async () => who, backend: async () => fake });
  const get = (url: string) => app.inject({ method: "GET", url });

  let r = await get("/v1.0/users/anna@wolke.example/mailFolders");
  assert.equal(r.statusCode, 403);
  assert.equal(r.json().error.code, "ErrorAccessDenied");
  who = appCaller(["Mail.Read"]);
  assert.equal((await get("/v1.0/users/anna@wolke.example/mailFolders")).statusCode, 200);
  r = await app.inject({ method: "POST", url: "/v1.0/users/anna@wolke.example/sendMail", payload: { message: { subject: "x", toRecipients: [] } } });
  assert.equal(r.statusCode, 403);
  r = await get("/v1.0/me/mailFolders");
  assert.equal(r.statusCode, 400);
  assert.equal(r.json().error.code, "BadRequest");
  r = await get("/v1.0/me");
  assert.equal(r.statusCode, 400);
  r = await get("/v1.0/groups");
  assert.equal(r.statusCode, 403);
  assert.equal(r.json().error.code, "Authorization_RequestDenied");
  r = await app.inject({ method: "POST", url: "/v1.0/search/query", payload: { requests: [] } });
  assert.equal(r.statusCode, 403);
  r = await app.inject({ method: "POST", url: "/v1.0/subscriptions", payload: { resource: "users/anna@wolke.example/events", changeType: "created", notificationUrl: "https://x.test/h", expirationDateTime: new Date(Date.now() + 3600e3).toISOString() } });
  assert.equal(r.statusCode, 403);
  assert.equal((await get("/v1.0/gibtsnicht")).statusCode, 404);

  // delegiert: eigenes ok (auch per UPN), fremdes 403, mit Freigabe ok
  who = user;
  assert.equal((await get("/v1.0/me/mailFolders")).statusCode, 200);
  assert.equal((await get("/v1.0/users/Graph-Test@wolke.example/mailFolders")).statusCode, 200);
  assert.equal((await get(`/v1.0/users/${user.id}/mailFolders`)).statusCode, 200);
  r = await get("/v1.0/users/anna@wolke.example/mailFolders");
  assert.equal(r.statusCode, 403);
  assert.equal(r.json().error.code, "ErrorAccessDenied");
  assert.equal((await get("/v1.0/users/anna@wolke.example/events")).statusCode, 403);
  assert.equal((await get("/v1.0/users/anna@wolke.example/todo/lists")).statusCode, 403);
  // Freigabe = Dovecot-ACL: das Postfach erscheint im eigenen IMAP-Konto unter Shared/ (mail/shared.ts); die Route
  // bedient es dann über die eigene Anmeldung, ohne das fremde Postfach selbst zu öffnen
  fake.addSharedFolder("anna@wolke.example", "INBOX");
  forgetSharedMailboxes(); // die Liste der Freigaben ist je Benutzer kurz gemerkt
  assert.equal((await get("/v1.0/users/anna@wolke.example/mailFolders")).statusCode, 200);
  assert.equal((await get("/v1.0/users/anna@wolke.example/events")).statusCode, 403, "Kalender-Freigaben gibt es noch nicht");
  setAuthOverride(undefined);
});

test("Berechtigungen: Anwendungs-Token wird an client_id + service-account erkannt, Rollen aus resource_access", () => {
  const a = appOf({ sub: "s", azp: "idiotencloud-graph-app-test", client_id: "idiotencloud-graph-app-test", preferred_username: "service-account-idiotencloud-graph-app-test", resource_access: { "idiotencloud-graph": { roles: ["Mail.Read", "User.Read.All"] }, account: { roles: ["view-profile"] } } });
  assert.deepEqual(a, { clientId: "idiotencloud-graph-app-test", roles: ["Mail.Read", "User.Read.All"] });
  assert.equal(appOf({ sub: "u", azp: "idiotencloud-graph-test", preferred_username: "graph-test" }), undefined);
});

// ---------------------------------------------------------------- Upload-Sitzungen

test("Upload-Sitzung mit fileSize: TUS sofort, Fragmente ohne Bearer, nichts Geheimes in der Ablage, Ende ohne Token", async () => {
  const f = installFakes();
  const D = "st$sp";
  const SP = `/remote.php/dav/spaces/${D}`;
  f.on("GET", "/graph/v1.0/me/drive", { body: { id: D, driveType: "personal", root: { id: `${D}!sp` } } });
  f.on("PROPFIND", `${SP}/neu.bin`, { status: 404 });
  f.on("POST", SP, { status: 201, headers: { location: "https://cloud.test/data/tus/TRANSFER.TOKEN.X" } });
  f.on("PATCH", "/data/tus/TRANSFER.TOKEN.X", (c) => ({
    status: 204,
    headers: { "upload-offset": String(Number(c.headers["upload-offset"]) + c.body.length), "upload-expires": String(Math.floor(Date.now() / 1000) + 3600), "oc-fileid": `${D}!neu`, "oc-etag": '"e9"' },
  }));
  const s = await app.inject({ method: "POST", url: "/v1.0/me/drive/root:/neu.bin:/createUploadSession", payload: { item: { fileSize: 6 } } });
  assert.equal(s.statusCode, 200);
  const post = f.find("POST", SP)[0];
  assert.equal(post.headers.authorization, "Bearer tok-oc");
  assert.equal(post.headers["upload-length"], "6");
  const stored = await kv().list("files.uploadSession");
  assert.equal(stored.length, 1);
  assert.ok(!JSON.stringify(stored).includes("tok-oc"), "kein Bearer-Token in der Ablage");
  // Anmeldung weg: Fragmente laufen trotzdem (vorab berechtigte URL)
  setAuthOverride(undefined);
  const path = new URL(s.json().uploadUrl).pathname;
  const r1 = await app.inject({ method: "PUT", url: path, payload: Buffer.from("abc"), headers: { "content-type": "application/octet-stream", "content-range": "bytes 0-2/6" } });
  assert.equal(r1.statusCode, 202);
  const r2 = await app.inject({ method: "PUT", url: path, payload: Buffer.from("def"), headers: { "content-type": "application/octet-stream", "content-range": "bytes 3-5/6" } });
  assert.equal(r2.statusCode, 201);
  assert.equal(r2.json().id, `${D}!neu`);
  assert.equal(r2.json().name, "neu.bin");
  assert.equal(r2.json().size, 6);
  for (const p of f.find("PATCH", "/data/tus/TRANSFER.TOKEN.X")) assert.equal(p.headers.authorization, undefined);
  assert.equal((await kv().list("files.uploadSession")).length, 0);
});

test("Upload-Sitzung ohne fileSize: andere Instanz ohne Token, Benutzer nicht angemeldet -> sauberer Graph-Fehler statt Absturz", async () => {
  const f = installFakes();
  const { services } = await import("../lib/services.js");
  const { NotSignedIn } = await import("../lib/sessions.js");
  setServices({ ...services(), opencloudFor: async () => { throw NotSignedIn(); } });
  const D = "st$sp";
  f.on("GET", "/graph/v1.0/me/drive", { body: { id: D, driveType: "personal" } });
  f.on("PROPFIND", `/remote.php/dav/spaces/${D}/x.bin`, { status: 404 });
  const s = await app.inject({ method: "POST", url: "/v1.0/me/drive/root:/x.bin:/createUploadSession", payload: {} });
  const sid = new URL(s.json().uploadUrl).pathname.split("/").pop()!;
  // andere Instanz: Sitzung in der Ablage, Token nicht
  const st = await import("../files/state.js");
  const sess = await st.getSession(sid);
  await st.dropSession(sid);
  await kv().put("files.uploadSession", sid, sess);
  const r = await app.inject({ method: "PUT", url: `/v1.0/uploadSessions/${sid}`, payload: Buffer.from("ab"), headers: { "content-type": "application/octet-stream", "content-range": "bytes 0-1/2" } });
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error.code, "uploadSessionIncomplete");
  assert.match(r.json().error.message, /not signed in to IdiotenCloud/);
  setAuthOverride(undefined);
});

test("Kopier-Monitor liegt in der Ablage", async () => {
  const f = installFakes();
  const D = "st$sp";
  f.on("GET", "/graph/v1.0/me/drive", { body: { id: D, driveType: "personal" } });
  f.on("COPY", `/remote.php/dav/spaces/${D}!f1`, { status: 201 });
  // Vorprüfung der Element-ID (F-19)
  f.on("PROPFIND", `/remote.php/dav/spaces/${D}!f1`, { status: 207, body: multistatus([{ href: `/remote.php/dav/spaces/${D}!f1`, id: `${D}!f1` }]) });
  f.on("PROPFIND", `/remote.php/dav/spaces/${D}!o2/K.txt`, { status: 207, body: multistatus([{ href: `/remote.php/dav/spaces/${D}!o2/K.txt`, id: `${D}!k` }]) });
  const r = await app.inject({ method: "POST", url: `/v1.0/me/drive/items/${D}!f1/copy`, payload: { parentReference: { id: `${D}!o2` }, name: "K.txt" } });
  assert.equal(r.statusCode, 202);
  assert.equal((await kv().list("files.copyMonitor")).length, 1);
  setAuthOverride(undefined);
});

// ---------------------------------------------------------------- SOGo-Eigenheiten (gemessen)

test("CalDAV gegen SOGo: Komponenten-Filter VEVENT/VTODO, numerische Entitäten in sync-collection", async () => {
  const { CalDavBackend } = await import("../dav/caldav.js");
  const orig = globalThis.fetch;
  const bodies: string[] = [];
  const ms = (name: string, data: string) =>
    `<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:response><D:href>/SOGo/dav/a@b/Calendar/personal/${name}</D:href><D:propstat><D:prop><D:getetag>&quot;e1&quot;</D:getetag><C:calendar-data>${data}</C:calendar-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response><D:sync-token>t2</D:sync-token></D:multistatus>`;
  globalThis.fetch = (async (_u: string, init: RequestInit) => {
    const b = String(init.body ?? "");
    bodies.push(b);
    if (b.includes("sync-collection")) return new Response(ms("x.ics", "BEGIN:VCALENDAR&#13;\nSUMMARY:ge&#228;ndert &#x20AC; &amp;#228;&#13;\nEND:VCALENDAR"), { status: 207 });
    const comp = /comp-filter name="(VEVENT|VTODO)"/.exec(b)?.[1];
    return new Response(comp ? ms(`${comp}.ics`, `BEGIN:${comp}`) : "<D:multistatus xmlns:D=\"DAV:\"></D:multistatus>", { status: 207 });
  }) as typeof fetch;
  try {
    const be = new CalDavBackend({ baseUrl: "https://sogo.test/SOGo/dav/a@b/", user: "a@b", pass: "p" }, "a@b");
    const objs = await be.listObjects("Calendar/personal");
    assert.deepEqual(objs.map((o) => o.name).sort(), ["VEVENT.ics", "VTODO.ics"]);
    assert.ok(bodies.every((b) => !/<c:comp-filter name="VCALENDAR"\/>/.test(b)), "kein nackter VCALENDAR-Filter");
    const s = await be.sync("Calendar/personal");
    assert.match(s.changed[0].data, /SUMMARY:geändert € &#228;\r/);
  } finally {
    globalThis.fetch = orig;
  }
});

// ---------------------------------------------------------------- Betrieb

test("/healthz lebt immer, /readyz meldet Prüfungen (503 bei Fehler)", async () => {
  assert.equal((await app.inject({ method: "GET", url: "/healthz" })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/readyz" })).statusCode, 200);
  addReadinessCheck("postgres", async () => {});
  addReadinessCheck("jwks", async () => { throw new Error("weg"); });
  const r = await app.inject({ method: "GET", url: "/readyz" });
  assert.equal(r.statusCode, 503);
  // öffentlich: nur "ok"/"nicht bereit", der Fehlertext steht im Log
  assert.deepEqual(r.json().checks, { postgres: "ok", jwks: "nicht bereit" });
});

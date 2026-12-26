// Sicherheits-Audit (Kern), zweiter Teil: Drosselung, Rechteprüfung auf dem Routenmuster, Abos, Delta-Token, Auffächerung.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import type { AddressInfo } from "node:net";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.PUBLIC_URL = "https://graph.test";
process.env.LOG_LEVEL = "silent";
process.env.MAIL_UPLOAD_DIR = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "igraph-sec-kern2-"));
const { default: Fastify } = await import("fastify");
const { buildApp } = await import("../app.js");
const { setAuthOverride } = await import("../auth.js");
const { sendError } = await import("../errors.js");
const { MemoryKv, setKvStore } = await import("../lib/store.js");
const { authorize, decide, decisionPath } = await import("../lib/permissions.js");
const { installThrottle, ipKey } = await import("../lib/throttle.js");
const { signToken, verifyToken } = await import("../lib/tokensign.js");
const subs = await import("../lib/subscriptions.js");
const watcher = await import("../lib/subscription-watcher.js");
const { MAX_SUBSCRIPTIONS } = await import("../routes/subscriptions.js");
const { MAX_ENTITY_TYPES, MAX_REQUESTS } = await import("../routes/search.js");
const { setMailTestHooks, resetMailHooks } = await import("../mail/context.js");
const { FakeMailBackend } = await import("../mail/fake.js");
const { SieveSettingsStore, MemorySieveClient } = await import("../mail/sieve.js");
const ids = await import("../mail/ids.js");
const upload = await import("../mail/upload.js");
type Caller = import("../auth.js").Caller;
type FastifyRequest = import("fastify").FastifyRequest;

const user: Caller = {
  id: "aaaaaaaa-0000-0000-0000-000000000001", username: "graph-test", email: "graph-test@wolke.example", name: "Graph Test",
  groups: [], scopes: [], token: "tok-user", claims: { sub: "aaaaaaaa-0000-0000-0000-000000000001" },
};
const appCaller = (roles: string[]): Caller => ({
  id: "bbbbbbbb-0000-0000-0000-000000000002", username: "service-account-app", groups: [], scopes: [], token: "tok-app",
  claims: { sub: "bbbbbbbb-0000-0000-0000-000000000002", client_id: "app" }, app: { clientId: "app", roles },
});
const ANNA = "anna@wolke.example";

const app = await buildApp();
after(async () => { await app.close(); setAuthOverride(undefined); resetMailHooks(); });

let who: Caller = user;
let fake: InstanceType<typeof FakeMailBackend>;
let backends = 0;
beforeEach(() => {
  setKvStore(new MemoryKv());
  subs.setSubscriptionStore(new subs.MemoryStore());
  subs.setFetch(async (u) => new Response(new URL(String(u)).searchParams.get("validationToken") ?? "", { status: 200 }));
  who = user;
  fake = new FakeMailBackend(user.email);
  backends = 0;
  setAuthOverride(async () => who);
  setMailTestHooks({
    auth: async () => who,
    backend: async () => { backends++; return fake; },
    settings: async () => new SieveSettingsStore(new MemorySieveClient(), user.email!),
    contacts: async () => [],
  });
});

const mail = (n: number) => `From: Anna <anna@example.org>\r\nTo: Bert <bert@example.org>\r\nSubject: Test ${String(n).padStart(5, "0")}\r\nMessage-ID: <m${n}@example.org>\r\nDate: Mon, 02 Nov 2026 10:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHallo ${n}\r\n`;

// ---------------------------------------------------------------- 3: Drosselung

test("Drosselung: ungültiger Wert fällt auf den Standard, Eimer-Map ist begrenzt, IPv6 zählt je /64", async () => {
  const alt = process.env.THROTTLE_PER_MINUTE;
  process.env.THROTTLE_PER_MINUTE = "abc"; // früher NaN -> Drosselung still abgeschaltet
  const f = Fastify();
  f.setErrorHandler((err, req, reply) => sendError(req, reply, err));
  const t = installThrottle(f, { maxBuckets: 100 });
  f.get("/x", async () => ({ ok: true }));
  let last = 0;
  for (let i = 0; i < 700; i++) last = (await f.inject({ method: "GET", url: "/x", remoteAddress: "192.0.2.1" })).statusCode;
  assert.equal(last, 429, "Standard 600 je Minute greift");
  for (let i = 0; i < 500; i++) await f.inject({ method: "GET", url: "/x", remoteAddress: `10.1.${i >> 8}.${i & 255}` });
  assert.ok(t.size() <= 100, `Map begrenzt (${t.size()})`);
  await f.close();
  if (alt === undefined) delete process.env.THROTTLE_PER_MINUTE; else process.env.THROTTLE_PER_MINUTE = alt;
  assert.equal(ipKey("2001:db8:1:2:3:4:5:6"), ipKey("2001:0db8:0001:0002::1"));
  assert.notEqual(ipKey("2001:db8:1:2::1"), ipKey("2001:db8:1:3::1"));
  assert.equal(ipKey("::ffff:192.0.2.7"), "192.0.2.7");
  assert.equal(ipKey("192.0.2.7"), "192.0.2.7");
});

test("Drosselung: ungeprüfter Authorization-Kopf bekommt keinen eigenen Eimer; nach der Prüfung je Benutzer", async () => {
  const alt = process.env.THROTTLE_PER_MINUTE;
  process.env.THROTTLE_PER_MINUTE = "3";
  const a = await buildApp();
  try {
    // jede Anfrage mit einem anderen (ungültigen) Token und anderem X-Forwarded-For: früher je ein frischer Eimer
    setAuthOverride(undefined);
    const codes: number[] = [];
    for (let i = 0; i < 8; i++)
      codes.push((await a.inject({ method: "GET", url: "/v1.0/me", remoteAddress: "198.51.100.9", headers: { authorization: `Bearer zufall-${i}-${"x".repeat(40)}`, "x-forwarded-for": `203.0.113.${i}` } })).statusCode);
    assert.deepEqual(codes.slice(0, 3), [401, 401, 401]);
    assert.ok(codes.slice(3).every((c) => c === 429), codes.join(","));
    // geprüfte Aufrufer: je Benutzer ein Eimer, auch von derselben Adresse; der leere Eimer des einen bremst den anderen nicht
    const ada = { ...user, id: "ada", username: "ada", email: "ada@wolke.example" };
    const ben = { ...user, id: "ben", username: "ben", email: "ben@wolke.example" };
    setAuthOverride(async (req: FastifyRequest) => (req.headers.authorization === "Bearer ada" ? ada : ben));
    const get = (tok: string) => a.inject({ method: "GET", url: "/v1.0/me/mailFolders", remoteAddress: "198.51.100.20", headers: { authorization: `Bearer ${tok}` } });
    who = ada;
    const adaCodes = [];
    for (let i = 0; i < 5; i++) adaCodes.push((await get("ada")).statusCode);
    assert.deepEqual(adaCodes.map((c) => c === 429), [false, false, false, true, true]);
    assert.notEqual((await get("ben")).statusCode, 429, "anderer Benutzer, gleiche Adresse");
    // tokenlose Wege derselben Adresse (Upload-Fragment, Monitor) hängen nicht am Eimer des Benutzers
    assert.equal((await a.inject({ method: "GET", url: "/v1.0/monitor/gibtsnicht", remoteAddress: "198.51.100.20" })).statusCode, 404);
  } finally {
    await a.close();
    if (alt === undefined) delete process.env.THROTTLE_PER_MINUTE; else process.env.THROTTLE_PER_MINUTE = alt;
  }
});

test("TRUST_PROXY: nur benannte Adressen/Netze, nie pauschal", async () => {
  const alt = process.env.TRUST_PROXY;
  const laden = async (v: string | undefined, n: number) => {
    if (v === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = v;
    const spec = `../config.js?tp=${n}`;
    return ((await import(spec)) as typeof import("../config.js")).config.trustProxy;
  };
  try {
    assert.equal(await laden(undefined, 1), false);
    assert.equal(await laden("", 2), false);
    assert.equal(await laden("false", 3), false);
    assert.equal(await laden("10.20.30.10, 10.0.0.0/8", 4), "10.20.30.10, 10.0.0.0/8");
    await assert.rejects(laden("true", 5), /TRUST_PROXY/);
    await assert.rejects(laden("1", 6), /TRUST_PROXY/);
    // Wirkung in Fastify: ohne Angabe zählt die Gegenstelle, mit der Adresse des Proxys dessen X-Forwarded-For
    const ipMit = async (tp: unknown, remote: string) => {
      const f = Fastify({ trustProxy: tp as boolean });
      f.get("/ip", async (req) => ({ ip: req.ip }));
      const r = await f.inject({ method: "GET", url: "/ip", remoteAddress: remote, headers: { "x-forwarded-for": "203.0.113.5" } });
      await f.close();
      return r.json().ip;
    };
    assert.equal(await ipMit(false, "10.20.30.10"), "10.20.30.10");
    assert.equal(await ipMit("10.20.30.10, 10.0.0.0/8", "10.20.30.10"), "203.0.113.5");
    assert.equal(await ipMit("10.20.30.10, 10.0.0.0/8", "198.51.100.1"), "198.51.100.1", "fremde Gegenstelle: ihr Kopf zählt nicht");
  } finally {
    if (alt === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = alt;
  }
});

// ---------------------------------------------------------------- 5: Rechteprüfung auf dem Routenmuster

/** Rohe HTTP-Anfrage (ohne Normalisierung der Adresse durch einen Client); liefert den Statuscode. */
function roh(port: number, method: string, target: string, body = "{}"): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1", () => {
      s.write(`${method} ${target} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    });
    let data = "";
    s.on("data", (d) => { data += d.toString("latin1"); });
    s.on("end", () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(data)?.[1] ?? 0)));
    s.on("error", reject);
  });
}

test("Rechte: %-kodierte statische Segmente und '#' führen nicht an den Regeln vorbei (Senden, Regeln, Schreiben)", async () => {
  assert.equal(decisionPath("/v1.0/users/:userId/messages/:messageId/send", { userId: "a@b", messageId: "x/y" }), "/v1.0/users/a%40b/messages/x%2Fy/send");
  assert.equal(decisionPath("/v1.0/me/drive/*", { "*": "root:/a b:/content" }), "/v1.0/me/drive/root%3A%2Fa%20b%3A%2Fcontent");

  const uid = fake.put("Drafts", mail(1).replace("anna@example.org", user.email!), ["\\Draft"]);
  const st = await fake.status("Drafts");
  const id = ids.encodeMessageId("Drafts", st.uidValidity, uid);
  const post = (url: string) => app.inject({ method: "POST", url, payload: {} });

  // Senden: nur mit Mail.Send – auch wenn das letzte Segment "sen%64" geschrieben ist (der Router stellt es an …/send zu)
  who = appCaller(["Mail.ReadWrite"]);
  assert.equal((await post(`/v1.0/users/${ANNA}/messages/${id}/sen%64`)).statusCode, 403);
  assert.equal((await post(`/v1.0/users/${ANNA}/messages/${id}/%73end`)).statusCode, 403);
  assert.equal((await post(`/v1.0/users/${ANNA}/messages/${id}/send`)).statusCode, 403);
  assert.equal(fake.sent.length, 0, "nichts gesendet");
  who = appCaller(["Mail.Send"]);
  assert.equal((await post(`/v1.0/users/${ANNA}/messages/${id}/sen%64`)).statusCode, 202, "der Router stellt die kodierte Schreibweise zu");
  assert.equal(fake.sent.length, 1);

  // Posteingangsregeln: MailboxSettings.*, nicht Mail.Read – auch als "%6dessageRules"
  who = appCaller(["Mail.Read"]);
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/users/${ANNA}/mailFolders/inbox/%6dessageRules` })).statusCode, 403);
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/users/${ANNA}/mailFolders/inbox/messageRules` })).statusCode, 403);
  who = appCaller(["MailboxSettings.Read"]);
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/users/${ANNA}/mailFolders/inbox/%6dessageRules` })).statusCode, 200);

  // "#": der Router schneidet dort ab – entschieden wird über die zugestellte Route (POST …/messages = schreiben),
  // nicht über das, was hinter dem "#" steht ("…/reply" sähe wie Senden aus)
  await app.listen({ port: 0, host: "127.0.0.1" });
  const port = (app.server.address() as AddressInfo).port;
  who = appCaller(["Mail.Send"]);
  const vorher = fake.boxes.get("Drafts")!.msgs.length;
  const code = await roh(port, "POST", `/v1.0/users/${ANNA}/messages#/reply`, JSON.stringify({ subject: "x" }));
  assert.ok(code === 403 || code === 404 || code === 400, `Status ${code}`);
  assert.equal(fake.boxes.get("Drafts")!.msgs.length, vorher, "kein Entwurf ohne Mail.ReadWrite");
  who = appCaller(["Mail.Read"]);
  assert.equal(await roh(port, "POST", `/v1.0/users/${ANNA}/messages/${id}/sen%64`), 403, "roh über das Netz");
});

test("Rechte: /users/{fremd}/people und Wege ohne Regel sind für delegierte Aufrufer gesperrt; jede Route unter /users/{id} hat eine Regel", async () => {
  const d = decide("GET", "/v1.0/users/x/people");
  assert.equal(d.kind, "check");
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/users/${ANNA}/people` })).statusCode, 403, "delegiert, fremd");
  assert.equal(backends, 0, "kein Postfach geöffnet");
  who = appCaller(["Mail.Read"]);
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/users/${ANNA}/people` })).statusCode, 403, "Anwendung ohne People.Read.All");
  // ohne Regel: nur der Aufrufer selbst
  await assert.rejects(authorize(user, "GET", `/v1.0/users/${encodeURIComponent(ANNA)}/irgendwas`), (e: { status: number }) => e.status === 403);
  await authorize(user, "GET", `/v1.0/users/${encodeURIComponent(user.email!)}/irgendwas`);
  await authorize(user, "GET", `/v1.0/users/${user.id}/irgendwas`);
  // Bestandsaufnahme: keine angemeldete Route unter /users/{id} fällt auf "ohne Regel"
  const paths = (app.swagger() as { paths?: Record<string, Record<string, unknown>> }).paths ?? {};
  const ohne: string[] = [];
  assert.ok(Object.keys(paths).filter((p) => p.startsWith("/v1.0/users/{")).length > 50, "Routen unter /users/{id} gefunden");
  for (const [p, methods] of Object.entries(paths)) {
    if (!p.startsWith("/v1.0/users/{")) continue;
    const konkret = p.replace(/\{[^}]+\}/g, "x").replace(/\/\*$/, "/x");
    for (const m of Object.keys(methods)) if (decide(m.toUpperCase(), konkret).kind === "unmapped") ohne.push(`${m.toUpperCase()} ${p}`);
  }
  assert.deepEqual(ohne, []);
});

// ---------------------------------------------------------------- 6: Abos

test("Abos: Ressource nur als Zeichenkette, berechtigt in der Zerlegung des Abgleichs, Obergrenze, erneute Prüfung beim Abgleich", async () => {
  const create = (resource: unknown) => app.inject({
    method: "POST", url: "/v1.0/subscriptions",
    payload: { changeType: "created", notificationUrl: "https://hook.example/n", resource, expirationDateTime: new Date(Date.now() + 3600_000).toISOString() },
  });
  // Anwendung ohne Rolle: Array statt Zeichenkette ging früher an der Prüfung vorbei und wurde zu "users/…/messages"
  who = appCaller([]);
  assert.equal((await create([`users/${ANNA}/messages`])).statusCode, 400);
  for (const r of [`users/${ANNA}/messages`, `users('${ANNA}')/messages`, `V1.0/users/${ANNA}/messages`, `/v1.0/Users/${ANNA}/Messages`, `users/${ANNA}/Events?x=1`, `USERS/${ANNA}/contacts`])
    assert.equal((await create(r)).statusCode, 403, r);
  who = appCaller(["Mail.Read"]);
  assert.equal((await create(`users('${ANNA}')/messages`)).statusCode, 201);
  assert.equal((await create(`users/${ANNA}/events`)).statusCode, 403, "Rolle für Mail gilt nicht für Termine");
  assert.equal((await create("me/messages")).statusCode, 400, "/me gibt es für Anwendungen nicht");
  // delegiert: fremde Ressource in anderer Schreibweise (früher "ohne Regel" -> durchgelassen)
  who = user;
  for (const r of [`users('${ANNA}')/events`, `Users/${ANNA}/Events`, `v1.0/users/${ANNA}/contacts`, `users/${ANNA}/todo/lists/abc/tasks`])
    assert.equal((await create(r)).statusCode, 403, r);
  assert.equal((await create("users/x/irgendwas")).statusCode, 400, "nicht abgleichbare Ressource");
  assert.equal((await create("me/messages")).statusCode, 201);
  assert.equal((await create("Me/MailFolders('inbox')/Messages")).statusCode, 201);

  // Obergrenze je Aufrufer
  const store = subs.subscriptionStore();
  const basis = { ownerId: user.id, creatorId: user.id, resource: "me/messages", changeType: "created", notificationUrl: "https://hook.example/n", expirationDateTime: new Date(Date.now() + 3600_000).toISOString(), latestSupportedTlsVersion: "v1_2" };
  for (let i = (await store.list(user.id)).length; i < MAX_SUBSCRIPTIONS; i++) await store.create({ ...basis, id: `voll-${i}` });
  const voll = await create("me/messages");
  assert.equal(voll.statusCode, 429);
  assert.equal(voll.json().error.code, "TooManyRequests");

  // Abgleich: Abo einer Anwendung ohne passende Rolle (z. B. aus der Zeit vor der Prüfung) öffnet kein Postfach
  const alt = { ...basis, id: "alt-app", ownerId: "app-sub", creatorId: "app-sub", resource: `users/${ANNA}/messages`, owner: { username: "service-account-app", mailbox: ANNA, app: { clientId: "app", roles: [] as string[] } } };
  backends = 0;
  await assert.rejects(watcher.scanSubscription(alt), (e: { status: number }) => e.status === 403);
  assert.equal(backends, 0);
  await watcher.scanSubscription({ ...alt, owner: { ...alt.owner, app: { clientId: "app", roles: ["Mail.Read"] } } }, { baseline: true });
  assert.equal(backends, 1);

  // Verlängern/Reaktivieren: die Rollen der Anwendung gelten von jetzt, nicht mehr die vom Anlegen
  who = appCaller(["Mail.Read"]);
  const neu = await create(`users/${ANNA}/messages`);
  assert.equal(neu.statusCode, 201, neu.body);
  const sid = neu.json().id as string;
  const laenger = () => app.inject({ method: "PATCH", url: `/v1.0/subscriptions/${sid}`, payload: { expirationDateTime: new Date(Date.now() + 7200_000).toISOString() } });
  who = appCaller([]); // Rolle inzwischen entzogen
  const vorher = (await store.get(sid))!.expirationDateTime;
  assert.equal((await laenger()).statusCode, 403);
  assert.equal((await app.inject({ method: "POST", url: `/v1.0/subscriptions/${sid}/reauthorize` })).statusCode, 403);
  assert.equal((await store.get(sid))!.expirationDateTime, vorher, "abgelehnte Verlängerung ändert nichts");
  assert.deepEqual((await store.get(sid))!.owner!.app!.roles, ["Mail.Read"]);
  who = appCaller(["Mail.Read", "Calendars.Read"]);
  assert.equal((await laenger()).statusCode, 200);
  assert.deepEqual((await store.get(sid))!.owner!.app!.roles, ["Mail.Read", "Calendars.Read"], "gespeicherte Rollen folgen dem Token");
});

// ---------------------------------------------------------------- 7: Delta-Token

test("Mail-Delta: Token sind signiert und gebunden; gefälschte UID-Mengen werden nicht ausgerollt", async () => {
  assert.throws(() => ids.decodeUidSet("1:4294967295"), RangeError);
  for (const s of ["5:1", "a", "1:", "0", "1:2:3", "4294967296", "-1", "1,,2"]) assert.throws(() => ids.decodeUidSet(s), RangeError, s);
  assert.deepEqual(ids.decodeUidSet("1:3,5,9:10"), [1, 2, 3, 5, 9, 10]);
  const tok = signToken("zweck", "abc");
  assert.equal(verifyToken("zweck", tok), "abc");
  assert.equal(verifyToken("anderer", tok), undefined);
  assert.equal(verifyToken("zweck", "abd" + tok.slice(3)), undefined);
  assert.equal(verifyToken("zweck", "abc"), undefined);

  fake.put("INBOX", mail(1));
  fake.put("INBOX", mail(2));
  const erste = await app.inject({ method: "GET", url: "/v1.0/me/mailFolders/inbox/messages/delta" });
  assert.equal(erste.statusCode, 200);
  const link = new URL(erste.json()["@odata.deltaLink"]);
  const echt = link.searchParams.get("$deltatoken")!;
  fake.put("INBOX", mail(3));
  const zweite = await app.inject({ method: "GET", url: link.pathname + link.search });
  assert.equal(zweite.statusCode, 200);
  assert.equal(zweite.json().value.length, 1);

  const uidValidity = (await fake.status("INBOX")).uidValidity;
  const delta = (t: string, folder = "inbox") => app.inject({ method: "GET", url: `/v1.0/me/mailFolders/${folder}/messages/delta?$deltatoken=${encodeURIComponent(t)}` });
  // der Angriff: selbst gebautes Token mit riesiger UID-Menge (früher: synchrone Schleife bis zum Speicherüberlauf)
  const t0 = performance.now();
  const boese = await delta(ids.encodeToken({ v: uidValidity, m: null, s: "1:4294967295" }));
  assert.equal(boese.statusCode, 410);
  assert.equal(boese.json().error.code, "SyncStateNotFound");
  assert.ok(performance.now() - t0 < 2000);
  // Inhalt verändert, Signatur behalten; Token eines anderen Ordners; Skip-Token ohne Signatur
  const [payload, sig] = echt.split(".");
  const state = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  assert.equal((await delta(`${ids.encodeToken({ ...state, s: "1:4294967295" })}.${sig}`)).statusCode, 410);
  assert.equal((await delta(echt, "drafts")).statusCode, 410);
  assert.equal((await delta(echt)).statusCode, 200);
  const skip = ids.encodeToken({ p: null, o: 0, t: { v: uidValidity, m: null, s: "1:4294967295" } });
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=${skip}` })).statusCode, 410);
});

// ---------------------------------------------------------------- 9: Auffächerung

test("Suche: Zahl der Anfragen und entityTypes ist begrenzt", async () => {
  const q = (requests: unknown[]) => app.inject({ method: "POST", url: "/v1.0/search/query", payload: { requests } });
  const eine = { entityTypes: ["message"], query: { queryString: "x" } };
  assert.equal((await q(Array.from({ length: MAX_REQUESTS + 1 }, () => eine))).statusCode, 400);
  assert.equal((await q([{ ...eine, entityTypes: Array.from({ length: MAX_ENTITY_TYPES + 1 }, () => "message") }])).statusCode, 400);
  assert.equal((await q([{ ...eine, entityTypes: "message" }])).statusCode, 400);
  assert.equal((await q([{ ...eine, size: -1 }])).statusCode, 400);
  assert.equal((await q([null])).statusCode, 400);
  const ok = await q(Array.from({ length: MAX_REQUESTS }, () => ({ ...eine, entityTypes: ["message", "message"] })));
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().value[0].hitsContainers.length, 1, "doppelte entityTypes werden nur einmal gesucht");
});

test("Mail-Listen: Prefer odata.maxpagesize ist gedeckelt, $orderby auf Nicht-Datumsfeldern lädt nicht das ganze Postfach", async () => {
  for (let i = 1; i <= 1001; i++) fake.put("INBOX", mail(i));
  const r = await app.inject({ method: "GET", url: "/v1.0/me/mailFolders/inbox/messages?$select=subject", headers: { prefer: "odata.maxpagesize=100000000" } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().value.length, 1000);
  assert.ok(r.json()["@odata.nextLink"]);
  const s = await app.inject({ method: "GET", url: "/v1.0/me/mailFolders/inbox/messages?$orderby=subject&$top=5" });
  assert.equal(s.statusCode, 400);
  assert.equal(s.json().error.code, "InefficientFilter");
  // unter der Grenze geht es wie bisher
  for (const n of [3, 1, 2]) fake.put("Archive", mail(n));
  const e = await app.inject({ method: "GET", url: "/v1.0/me/mailFolders/archive/messages?$orderby=subject&$select=subject" });
  assert.equal(e.statusCode, 200);
  assert.deepEqual(e.json().value.map((m: { subject: string }) => m.subject), ["Test 00001", "Test 00002", "Test 00003"]);
});

test("Anhang-Upload-Sitzungen: höchstens zehn gleichzeitig je Aufrufer", async () => {
  const { token: _t, claims: _c, ...caller } = user;
  const sitzung = (c: typeof caller) => upload.createUploadSession({ caller: c, owner: c.id, messageId: "m", name: "x.bin", size: 4_000_000, contentType: "application/octet-stream", isInline: false });
  const offen = [];
  for (let i = 0; i < upload.MAX_OPEN_SESSIONS; i++) offen.push(await sitzung(caller));
  await assert.rejects(sitzung(caller), (e: { status: number; code: string }) => e.status === 429 && e.code === "TooManyRequests");
  await sitzung({ ...caller, id: "anderer" });
  await upload.dropUploadSession(offen[0].id);
  await sitzung(caller);
});

// ---------------------------------------------------------------- 10–12: /readyz, fremde Inhalte, Upload-Sitzung nach Abmeldung

test("/readyz: nach aussen nur ok/nicht bereit, Ergebnis wird kurz gemerkt", async () => {
  const { addReadinessCheck, clearReadinessChecks } = await import("../lib/health.js");
  let laeufe = 0;
  try {
    addReadinessCheck("mssql", async () => { laeufe++; throw new Error("connect ECONNREFUSED sql01.intern.example:1433"); });
    addReadinessCheck("jwks", async () => {});
    const r = await app.inject({ method: "GET", url: "/readyz" });
    assert.equal(r.statusCode, 503);
    assert.deepEqual(r.json(), { status: "nicht bereit", checks: { mssql: "nicht bereit", jwks: "ok" } });
    assert.ok(!r.body.includes("intern.example") && !r.body.includes("ECONNREFUSED"));
    for (let i = 0; i < 20; i++) assert.equal((await app.inject({ method: "GET", url: "/readyz" })).statusCode, 503);
    assert.equal(laeufe, 1, "20 weitere Aufrufe lösen keine weitere Prüfung aus");
  } finally {
    clearReadinessChecks();
  }
});

test("Anhänge: nosniff und Content-Disposition attachment mit kodiertem Dateinamen", async () => {
  const { attachmentDisposition } = await import("../routes/mail.js");
  assert.equal(attachmentDisposition('Größe "x".pdf'), `attachment; filename="Gr__e _x_.pdf"; filename*=UTF-8''Gr%C3%B6%C3%9Fe%20%22x%22.pdf`);
  assert.equal(attachmentDisposition("a\r\nSet-Cookie: x=1"), `attachment; filename="aSet-Cookie: x=1"; filename*=UTF-8''aSet-Cookie%3A%20x%3D1`);
  assert.equal(attachmentDisposition(undefined), `attachment; filename="attachment"; filename*=UTF-8''attachment`);
  const roh = [
    "From: Boese <boese@example.org>", `To: ${user.email}`, "Subject: Anhang", "Message-ID: <a@example.org>", "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="grenze"', "", "--grenze", "Content-Type: text/plain; charset=utf-8", "", "Hallo", "--grenze",
    'Content-Type: text/html; name="rechnung (1).html"', 'Content-Disposition: attachment; filename="rechnung (1).html"', "Content-Transfer-Encoding: base64", "",
    Buffer.from("<script>alert(document.domain)</script>").toString("base64"), "--grenze--", "",
  ].join("\r\n");
  const uid = fake.put("INBOX", roh);
  const id = ids.encodeMessageId("INBOX", (await fake.status("INBOX")).uidValidity, uid);
  const r = await app.inject({ method: "GET", url: `/v1.0/me/messages/${id}/attachments/${ids.encodeAttachmentId(0)}/$value` });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body, "<script>alert(document.domain)</script>");
  assert.equal(r.headers["x-content-type-options"], "nosniff");
  assert.equal(r.headers["content-disposition"], `attachment; filename="rechnung (1).html"; filename*=UTF-8''rechnung%20%281%29.html`);
  assert.equal((await app.inject({ method: "GET", url: "/v1.0/me/mailFolders" })).headers["x-content-type-options"], "nosniff");
});

test("Anhang-Upload-Sitzung endet mit der Anmeldung, mit der sie angelegt wurde", async () => {
  const sessions = await import("../lib/sessions.js");
  const { kv } = await import("../lib/store.js");
  // Sitzungsverwaltung "eingerichtet" (sessionEnded prüft sonst nichts); nur touch wird hier gebraucht
  sessions.setUserSessions({ touch: async () => undefined } as unknown as InstanceType<typeof sessions.UserSessions>);
  try {
    who = { ...user, claims: { sub: user.id, sid: "sid-geraet-1", iat: Math.floor(Date.now() / 1000) } };
    const uid = fake.put("Drafts", mail(1), ["\\Draft"]);
    const id = ids.encodeMessageId("Drafts", (await fake.status("Drafts")).uidValidity, uid);
    const s = await app.inject({ method: "POST", url: `/v1.0/me/messages/${id}/attachments/createUploadSession`, payload: { AttachmentItem: { attachmentType: "file", name: "x.bin", size: 4_000_000 } } });
    assert.equal(s.statusCode, 201);
    const path = new URL(s.json().uploadUrl).pathname;
    // Fragmente kommen ohne Token
    setAuthOverride(undefined);
    const put = (start: number, len: number) => app.inject({ method: "PUT", url: path, payload: Buffer.alloc(len), headers: { "content-type": "application/octet-stream", "content-range": `bytes ${start}-${start + len - 1}/4000000` } });
    assert.equal((await put(0, 1000)).statusCode, 200);
    // abgemeldet (Back-Channel-Logout vermerkt die sid); der kurze Merker "nicht beendet" ist abgelaufen
    await kv().put(sessions.ENDED_NS, "sid:sid-geraet-1", { at: Math.floor(Date.now() / 1000), anlass: "test" }, 600);
    sessions.clearEndedCache();
    const nach = await put(1000, 1000);
    assert.equal(nach.statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: path })).statusCode, 404, "Sitzung verworfen");
  } finally {
    sessions.setUserSessions(undefined);
    sessions.clearEndedCache();
  }
});

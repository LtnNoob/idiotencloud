import { test } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.LOG_LEVEL = "silent";
process.env.ALLOW_HTTP_WEBHOOKS = "1";
const { buildApp } = await import("../app.js");
const { setAuthOverride } = await import("../auth.js");
const { useFake } = await import("../dav/testkit.js");
const { FakeDavBackend } = await import("../dav/fake.js");
const { setDavBackendFactory } = await import("../dav/context.js");
const { collectionId, objectId } = await import("../dav/ids.js");
const { setMailTestHooks } = await import("../mail/context.js");
const { FakeMailBackend } = await import("../mail/fake.js");
const { encodeMessageId } = await import("../mail/ids.js");
const { MemoryKv, setKvStore, kv } = await import("../lib/store.js");
const subs = await import("../lib/subscriptions.js");
const w = await import("../lib/subscription-watcher.js");
const { Upstream } = await import("../errors.js");

type Note = { subscriptionId: string; changeType?: string; resource?: string; clientState?: string | null; lifecycleEvent?: string; resourceData?: { id: string; "@odata.type": string } };

/** Empfänger-Attrappe: beantwortet validationToken, sammelt Meldungen; failN = so viele Zustellungen mit 500 ablehnen. */
function receiver() {
  const got: { url: string; value: Note[] }[] = [];
  const r = { got, failN: 0, validations: [] as string[] };
  subs.setFetch(async (u, init) => {
    const url = new URL(String(u));
    const tok = url.searchParams.get("validationToken");
    if (tok) { r.validations.push(url.origin + url.pathname); return new Response(tok, { status: 200, headers: { "content-type": "text/plain" } }); }
    if (r.failN > 0) { r.failN--; return new Response("kaputt", { status: 500 }); }
    got.push({ url: url.origin + url.pathname, value: JSON.parse(String(init?.body)).value });
    return new Response(null, { status: 202 });
  });
  return r;
}

const ICS = (uid: string, summary: string) => [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:aussen", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20261101T000000Z",
  "DTSTART:20270101T100000Z", "DTEND:20270101T110000Z", `SUMMARY:${summary}`, "END:VEVENT", "END:VCALENDAR", "",
].join("\r\n");

async function setup() {
  setKvStore(new MemoryKv());
  subs.setSubscriptionStore(new subs.KvSubscriptionStore());
  const fake = useFake(new FakeDavBackend());
  const caller = { id: "u1", username: "alex", email: fake.owner, name: fake.ownerName, groups: [], scopes: [], token: "t", claims: { azp: "app1" } };
  setAuthOverride(async () => caller);
  const mail = new FakeMailBackend();
  setMailTestHooks({ backend: async () => mail, auth: async () => caller });
  const rcv = receiver();
  const app = await buildApp();
  const create = async (resource: string, extra: Record<string, unknown> = {}) => {
    const r = await app.inject({
      method: "POST", url: "/v1.0/subscriptions",
      payload: { changeType: "created,updated,deleted", notificationUrl: "https://hook.example/n", lifecycleNotificationUrl: "https://hook.example/life", resource, expirationDateTime: new Date(Date.now() + 3600_000).toISOString(), clientState: "geheim", ...extra },
    });
    return r;
  };
  return { app, fake, mail, rcv, create };
}

test("KvSubscriptionStore ist Standard und dauerhaft im Namensraum subscriptions", async () => {
  setKvStore(new MemoryKv());
  const st = new subs.KvSubscriptionStore();
  const s = { id: "k1", ownerId: "u1", creatorId: "u1", resource: "me/events", changeType: "created", notificationUrl: "https://x", expirationDateTime: new Date(Date.now() + 60_000).toISOString(), latestSupportedTlsVersion: "v1_2" };
  await st.create(s);
  assert.deepEqual(await kv().get("subscriptions", "k1"), s);
  assert.equal((await st.list("u1")).length, 1);
  assert.equal((await st.list("u2")).length, 0);
  await st.update({ ...s, changeType: "deleted" });
  assert.equal((await st.get("k1"))!.changeType, "deleted");
  await st.delete("k1");
  assert.equal(await st.get("k1"), undefined);
});

test("Anlegen wie Graph: beide URLs validiert, Felder, Höchstlaufzeit je Ressource, includeResourceData", async () => {
  const { app, rcv, create, fake } = await setup();
  const r = await create("me/events");
  assert.equal(r.statusCode, 201, r.body);
  const s = r.json();
  assert.deepEqual(rcv.validations.sort(), ["https://hook.example/life", "https://hook.example/n"]);
  assert.equal(s.clientState, "geheim");
  assert.equal(s.applicationId, "app1");
  assert.equal(s.includeResourceData, false);
  assert.equal(s.notificationQueryOptions, null);
  assert.equal(s.ownerId, undefined);
  assert.equal(s.owner, undefined);
  // intern gemerkt: synthetischer Aufrufer
  const stored = await subs.subscriptionStore().get(s.id);
  assert.equal(stored!.owner!.username, "alex");
  // Outlook-Ressourcen bis 10080 Minuten, To Do nur 4230
  assert.equal((await create("me/messages", { expirationDateTime: new Date(Date.now() + 10_000 * 60_000).toISOString() })).statusCode, 201);
  assert.equal((await create(`me/todo/lists/${collectionId("Calendar/personal")}/tasks`, { expirationDateTime: new Date(Date.now() + 5000 * 60_000).toISOString() })).statusCode, 400);
  assert.equal((await create("me/events", { includeResourceData: true })).statusCode, 400);
  assert.equal((await create("me/events", { notificationUrl: "kaputt" })).statusCode, 400);
  // Netzschutz (Pentest F-16): private/lokale Ziele schon beim Anlegen abgelehnt, ohne Prüf-Anfrage
  const vorher = rcv.validations.length;
  for (const bad of ["https://10.0.0.1/x", "https://127.0.0.1:8080/x", "https://[::1]/x", "https://169.254.169.254/latest", "https://localhost/x", "https://dc.homelab.internal/x", "https://keycloak/x", "https://u:p@hook.example/x"]) {
    const rb = await create("me/events", { notificationUrl: bad });
    assert.equal(rb.statusCode, 400, bad);
    assert.match(rb.body, /private|privat|URL|https/, bad);
    assert.equal((await create("me/events", { lifecycleNotificationUrl: bad })).statusCode, 400, bad);
  }
  assert.equal(rcv.validations.length, vorher, "keine Prüf-Anfrage an gesperrte Ziele");
  // Postfach aus users/{x}/… gemerkt (eigenes; fremdes ohne Freigabe ist wie bei Graph 403)
  const u = (await create(`users/${fake.owner}/mailFolders('inbox')/messages`)).json();
  assert.equal((await subs.subscriptionStore().get(u.id))!.owner!.mailbox, fake.owner);
  assert.equal((await create("users/anna@wolke.example/mailFolders('inbox')/messages")).statusCode, 403);
  // Liste, verlängern, Ziel ändern, löschen
  assert.equal((await app.inject({ method: "GET", url: "/v1.0/subscriptions" })).json().value.length, 3);
  const p = await app.inject({ method: "PATCH", url: `/v1.0/subscriptions/${s.id}`, payload: { notificationUrl: "https://hook.example/neu", expirationDateTime: new Date(Date.now() + 7200_000).toISOString() } });
  assert.equal(p.statusCode, 200, p.body);
  assert.equal(p.json().notificationUrl, "https://hook.example/neu");
  assert.equal((await app.inject({ method: "DELETE", url: `/v1.0/subscriptions/${s.id}` })).statusCode, 204);
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/subscriptions/${s.id}` })).statusCode, 404);
  await app.close();
});

test("Ressourcenpfade -> beobachtete Ziele", () => {
  assert.deepEqual(w.parseResource("/me/events"), { mailbox: undefined, target: { kind: "events" } });
  assert.deepEqual(w.parseResource("me/calendar/events"), { mailbox: undefined, target: { kind: "events", calendar: "default" } });
  assert.deepEqual(w.parseResource("users('anna@x.de')/mailFolders('Inbox')/messages?$filter=isRead eq false"), { mailbox: "anna@x.de", target: { kind: "messages", folder: "Inbox" } });
  assert.deepEqual(w.parseResource("me/contactFolders/abc/contacts"), { mailbox: undefined, target: { kind: "contacts", folder: "abc" } });
  assert.deepEqual(w.parseResource("me/todo/lists/L1/tasks"), { mailbox: undefined, target: { kind: "tasks", list: "L1" } });
  assert.deepEqual(w.parseResource("me/drive/root"), { mailbox: undefined, target: { kind: "drive" } });
  assert.deepEqual(w.parseResource("users/anna@x.de/drive/root"), { mailbox: "anna@x.de", target: { kind: "drive" } });
  assert.deepEqual(w.parseResource("/drives/st$sp/root"), { target: { kind: "drive", drive: "st$sp" } });
  assert.equal(w.parseResource("me/drive/root/children"), undefined);
});

test("Kalender: Änderungen von außen werden erkannt und wie Graph gemeldet (created/updated/deleted, clientState)", async () => {
  const { app, fake, rcv, create } = await setup();
  await fake.putObject("Calendar/personal", "alt.ics", ICS("alt", "Vorher da"));
  const s = (await create("me/events")).json();
  // Grundstand: vorhandene Termine nicht melden
  assert.equal((await w.runSubscriptionTick()).notified, 0);
  // jemand legt in Thunderbird einen Termin an
  await fake.putObject("Calendar/personal", "neu.ics", ICS("neu", "Von außen"));
  let t = await w.runSubscriptionTick();
  assert.equal(t.notified, 1);
  let n = rcv.got.at(-1)!;
  assert.equal(n.url, "https://hook.example/n");
  assert.equal(n.value[0].changeType, "created");
  assert.equal(n.value[0].subscriptionId, s.id);
  assert.equal(n.value[0].clientState, "geheim");
  assert.equal(n.value[0].resourceData!.id, objectId("Calendar/personal", "neu.ics"));
  assert.equal(n.value[0].resourceData!["@odata.type"], "#Microsoft.Graph.Event");
  assert.equal(n.value[0].resource, `Users/u1/Events/${objectId("Calendar/personal", "neu.ics")}`);
  // keine Änderung -> keine Meldung
  assert.equal((await w.runSubscriptionTick()).notified, 0);
  // ändern und löschen von außen
  await fake.putObject("Calendar/personal", "neu.ics", ICS("neu", "Geändert"));
  await fake.deleteObject("Calendar/personal", "alt.ics");
  t = await w.runSubscriptionTick();
  assert.equal(t.notified, 2);
  n = rcv.got.at(-1)!;
  assert.deepEqual(n.value.map((x) => x.changeType).sort(), ["deleted", "updated"]);
  // Aufgaben im selben Kalender lösen keine Termin-Meldung aus
  await fake.putObject("Calendar/personal", "t.ics", ICS("t", "x").replace(/VEVENT/g, "VTODO"));
  assert.equal((await w.runSubscriptionTick()).notified, 0);
  await app.close();
});

test("SOGo-Verhalten: Sync liefert Unverändertes erneut (gleiche Sekunde/ungültiges Token) -> keine Doppelmeldung", async () => {
  const { app, rcv, create } = await setup();
  class Wiederholer extends FakeDavBackend {
    override async sync(path: string) { return super.sync(path, undefined); } // immer alles, wie SOGo bei ungültigem Token
  }
  const b = new Wiederholer();
  setDavBackendFactory(async () => b);
  await b.putObject("Calendar/personal", "a.ics", ICS("a", "A"));
  await create("me/events");
  await b.putObject("Calendar/personal", "b.ics", ICS("b", "B"));
  assert.equal((await w.runSubscriptionTick()).notified, 1);
  assert.equal((await w.runSubscriptionTick()).notified, 0);
  assert.equal((await w.runSubscriptionTick()).notified, 0);
  assert.equal(rcv.got.length, 1);
  await app.close();
});

test("Nur gewünschte Änderungsarten; Kontakte und Aufgaben", async () => {
  const { app, fake, rcv, create } = await setup();
  await create("me/contacts", { changeType: "created" });
  const list = await fake.createCollection("calendar", "Liste", { components: ["VTODO"] });
  await create(`me/todo/lists/${collectionId(list.path)}/tasks`, { changeType: "updated,deleted" });
  await fake.putObject("Contacts/personal", "c.vcf", "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:c\r\nFN:Anna\r\nEND:VCARD\r\n");
  await fake.putObject(list.path, "t.ics", ICS("t", "Aufgabe").replace(/VEVENT/g, "VTODO"));
  await w.runSubscriptionTick();
  assert.deepEqual(rcv.got.flatMap((g) => g.value.map((v) => `${v.changeType}:${v.resourceData!["@odata.type"]}`)), ["created:#Microsoft.Graph.Contact"]);
  await fake.putObject("Contacts/personal", "c.vcf", "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:c\r\nFN:Anna B\r\nEND:VCARD\r\n");
  await fake.putObject(list.path, "t.ics", ICS("t", "Aufgabe 2").replace(/VEVENT/g, "VTODO"));
  rcv.got.length = 0;
  await w.runSubscriptionTick();
  const got = rcv.got.flatMap((g) => g.value);
  assert.equal(got.length, 1);
  assert.equal(got[0].changeType, "updated");
  assert.match(got[0].resource!, new RegExp(`^Users/u1/todo/lists/${collectionId(list.path)}/tasks/`));
  await app.close();
});

test("Mail: neue, geänderte (Flags) und gelöschte Nachrichten über IMAP-Abgleich", async () => {
  const { app, mail, rcv, create } = await setup();
  mail.put("INBOX", "Subject: alt\r\n\r\nx");
  await create("me/mailFolders('inbox')/messages");
  assert.equal((await w.runSubscriptionTick()).notified, 0);
  const uid = mail.put("INBOX", "Subject: neu\r\n\r\ny");
  mail.put("Sent", "Subject: gesendet\r\n\r\nz"); // anderer Ordner: nicht abonniert
  await w.runSubscriptionTick();
  const v = (await mail.status("INBOX")).uidValidity;
  assert.deepEqual(rcv.got.flatMap((g) => g.value.map((x) => [x.changeType, x.resourceData!.id])), [["created", encodeMessageId("INBOX", v, uid)]]);
  assert.equal(rcv.got[0].value[0].resource, `Users/u1/Messages/${encodeMessageId("INBOX", v, uid)}`);
  rcv.got.length = 0;
  await mail.addFlags("INBOX", [1], ["\\Seen"]);
  await mail.expunge("INBOX", [uid]);
  await w.runSubscriptionTick();
  assert.deepEqual(rcv.got.flatMap((g) => g.value.map((x) => x.changeType)).sort(), ["deleted", "updated"]);
  // me/messages: alle Ordner
  rcv.got.length = 0;
  await create("me/messages", { changeType: "created" });
  mail.put("Archive", "Subject: archiv\r\n\r\nq");
  await w.runSubscriptionTick();
  assert.equal(rcv.got.flatMap((g) => g.value).length, 1);
  await app.close();
});

test("Zustellung mit Wiederholung (Backoff) und missed nach Aufgabe", async () => {
  const { app, fake, rcv, create } = await setup();
  await create("me/events");
  rcv.failN = 1;
  await fake.putObject("Calendar/personal", "x.ics", ICS("x", "X"));
  await w.runSubscriptionTick();
  assert.equal(rcv.got.length, 0);
  const pending = await kv().list<{ next: number; attempts: number }>(subs.OUTBOX_NS);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].value.attempts, 1);
  assert.ok(pending[0].value.next - Date.now() > 25_000, "Backoff 30 s");
  assert.equal(await subs.retryPending(Date.now()), 0, "noch nicht fällig");
  assert.equal(await subs.retryPending(Date.now() + 31_000), 1);
  assert.equal(rcv.got.length, 1);
  assert.equal((await kv().list(subs.OUTBOX_NS)).length, 0);
  assert.deepEqual([1, 2, 3, 8, 20].map(subs.backoffMs), [30_000, 60_000, 120_000, 3_600_000, 3_600_000]);
  // dauerhaft kaputt: nach 4 h aufgeben, missed an lifecycleNotificationUrl
  rcv.failN = 1000;
  await fake.putObject("Calendar/personal", "y.ics", ICS("y", "Y"));
  await w.runSubscriptionTick();
  rcv.failN = 0;
  rcv.got.length = 0;
  // zum Aufgeben: erster Versuch liegt über 4 h zurück
  for (const e of await kv().list<{ first: number; next: number }>(subs.OUTBOX_NS)) await kv().put(subs.OUTBOX_NS, e.key, { ...e.value, first: Date.now() - 5 * 3600_000, next: 0 });
  rcv.failN = 1;
  await subs.retryPending(Date.now());
  assert.deepEqual(rcv.got.map((g) => [g.url, g.value[0].lifecycleEvent]), [["https://hook.example/life", "missed"]]);
  await app.close();
});

test("Lebenszyklus: subscriptionRemoved bei gelöschtem Kalender, reauthorizationRequired bei fehlender Berechtigung, reauthorize", async () => {
  const { app, fake, rcv, create } = await setup();
  const cal = await fake.createCollection("calendar", "Verein");
  const s1 = (await create(`me/calendars/${collectionId(cal.path)}/events`)).json();
  await fake.deleteCollection(cal.path);
  await w.runSubscriptionTick();
  assert.ok(rcv.got.some((g) => g.url === "https://hook.example/life" && g.value[0].lifecycleEvent === "subscriptionRemoved" && g.value[0].subscriptionId === s1.id));
  assert.equal(await subs.subscriptionStore().get(s1.id), undefined);
  // Berechtigung weg
  const s2 = (await create("me/events")).json();
  setDavBackendFactory(async () => { throw Upstream("SOGo", "REPORT Calendar/personal/: HTTP 401"); });
  rcv.got.length = 0;
  await w.runSubscriptionTick();
  assert.deepEqual(rcv.got.map((g) => g.value[0].lifecycleEvent), ["reauthorizationRequired"]);
  assert.equal((await subs.subscriptionStore().get(s2.id))!.needsReauth, true);
  // ruht bis reauthorize; danach meldet der Abgleich, was inzwischen geschah
  setDavBackendFactory(async () => fake);
  await fake.putObject("Calendar/personal", "z.ics", ICS("z", "Z"));
  rcv.got.length = 0;
  await w.runSubscriptionTick();
  assert.equal(rcv.got.length, 0);
  assert.equal((await app.inject({ method: "POST", url: `/v1.0/subscriptions/${s2.id}/reauthorize` })).statusCode, 204);
  await w.runSubscriptionTick();
  assert.deepEqual(rcv.got.flatMap((g) => g.value.map((v) => v.changeType)), ["created"]);
  await app.close();
});

test("Ablauf: abgelaufene Abos verschwinden samt Zustand, ohne Meldung", async () => {
  const { app, rcv, create } = await setup();
  const s = (await create("me/events")).json();
  const st = (await subs.subscriptionStore().get(s.id))!;
  await subs.subscriptionStore().update({ ...st, expirationDateTime: new Date(Date.now() - 1000).toISOString() });
  rcv.got.length = 0;
  const t = await w.runSubscriptionTick();
  assert.equal(t.removed, 1);
  assert.equal(rcv.got.length, 0);
  assert.equal(await subs.subscriptionStore().get(s.id), undefined);
  assert.equal(await kv().get(w.STATE_NS, s.id), undefined);
  await app.close();
});

test("Sperre: hält eine andere Instanz die Lease, setzt diese Runde aus; danach übernimmt sie", async () => {
  const { app } = await setup();
  await kv().put("subscription-lock", "watcher", { holder: "andere-instanz", until: Date.now() + 60_000 });
  assert.equal((await w.runSubscriptionTick()).skipped, "gesperrt");
  await kv().put("subscription-lock", "watcher", { holder: "andere-instanz", until: Date.now() - 1 });
  assert.equal((await w.runSubscriptionTick()).skipped, undefined);
  assert.equal(await kv().get("subscription-lock", "watcher"), undefined, "nach der Runde freigegeben");
  // gleichzeitiger Aufruf im selben Prozess läuft nicht doppelt
  const [a, b] = await Promise.all([w.runSubscriptionTick(), w.runSubscriptionTick()]);
  assert.ok(a.skipped === "läuft" || b.skipped === "läuft");
  await app.close();
});

test("startSubscriptionWatcher läuft im Intervall und lässt sich stoppen", async () => {
  const { app, fake, rcv, create } = await setup();
  await create("me/events");
  const stop = w.startSubscriptionWatcher({ intervalMs: 50 });
  await fake.putObject("Calendar/personal", "i.ics", ICS("i", "I"));
  for (let i = 0; i < 40 && !rcv.got.length; i++) await new Promise((r) => setTimeout(r, 50));
  stop();
  assert.equal(rcv.got.length, 1);
  await app.close();
});

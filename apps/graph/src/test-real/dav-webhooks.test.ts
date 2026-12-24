// Echt-Test Hintergrund-Abgleich der Webhooks gegen SOGo: Änderungen "von außen" (direkt per CalDAV/CardDAV, wie
// Thunderbird oder Handy) werden erkannt und genau einmal gemeldet. Zustellung an eine Empfänger-Attrappe.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { name, realApp, realBackend, removeLeftovers, skip, sleep } from "./dav-env.js";

process.env.ALLOW_HTTP_WEBHOOKS = "1";
const subs = await import("../lib/subscriptions.js");
const w = await import("../lib/subscription-watcher.js");
const { MemoryKv, setKvStore } = await import("../lib/store.js");
const { collectionId, objectId } = await import("../dav/ids.js");

const ICS = (uid: string, summary: string) => [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:graphtest-aussen", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20261101T000000Z",
  "DTSTART:20271201T100000Z", "DTEND:20271201T110000Z", `SUMMARY:${summary}`, "END:VEVENT", "END:VCALENDAR", "",
].join("\r\n");

let app: Awaited<ReturnType<typeof realApp>>;
const b = realBackend();
let cal = "";
let book = "";
const got: { changeType: string; resourceData: { id: string }; clientState: string | null; lifecycleEvent?: string }[] = [];

before(async () => {
  if (skip) return;
  await removeLeftovers();
  setKvStore(new MemoryKv());
  subs.setSubscriptionStore(new subs.KvSubscriptionStore());
  subs.setFetch(async (u, init) => {
    const tok = new URL(String(u)).searchParams.get("validationToken");
    if (tok) return new Response(tok, { status: 200 });
    got.push(...JSON.parse(String(init?.body)).value);
    return new Response(null, { status: 202 });
  });
  app = await realApp();
  cal = (await b.createCollection("calendar", name("webhook-kal"))).path;
  book = (await b.createCollection("addressbook", name("webhook-kontakte"))).path;
});
after(async () => {
  if (skip) return;
  for (const p of [cal, book]) if (p) await b.deleteCollection(p).catch(() => undefined);
  await removeLeftovers();
  await app?.close();
});

const create = async (resource: string) => {
  const r = await app.inject({
    method: "POST", url: "/v1.0/subscriptions",
    payload: { changeType: "created,updated,deleted", notificationUrl: "https://hook.example/n", lifecycleNotificationUrl: "https://hook.example/life", resource, expirationDateTime: new Date(Date.now() + 3600_000).toISOString(), clientState: "graphtest" },
  });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
};

test("Kalender: Termin von außen anlegen, ändern, löschen -> je genau eine Meldung", { skip }, async () => {
  await b.putObject(cal, "vorher.ics", ICS("graphtest-vorher", "graphtest-vorher"), null);
  const s = await create(`me/calendars/${collectionId(cal)}/events`);
  assert.equal((await w.runSubscriptionTick()).notified, 0, "Grundstand darf nichts melden");
  await b.putObject(cal, "aussen.ics", ICS("graphtest-aussen", "graphtest-aussen"), null);
  let t = await w.runSubscriptionTick();
  assert.equal(t.notified, 1, JSON.stringify(got));
  assert.equal(got[0].changeType, "created");
  assert.equal(got[0].resourceData.id, objectId(cal, "aussen.ics"));
  assert.equal(got[0].clientState, "graphtest");
  // SOGo liefert Änderungen derselben Sekunde beim nächsten Abgleich erneut – darf nicht doppelt melden
  assert.equal((await w.runSubscriptionTick()).notified, 0);
  await sleep(1100);
  assert.equal((await w.runSubscriptionTick()).notified, 0);
  const cur = (await b.getObject(cal, "aussen.ics"))!;
  await b.putObject(cal, "aussen.ics", ICS("graphtest-aussen", "graphtest-aussen geändert"), cur.etag);
  t = await w.runSubscriptionTick();
  assert.equal(t.notified, 1);
  assert.equal(got.at(-1)!.changeType, "updated");
  await sleep(1100);
  await b.deleteObject(cal, "vorher.ics");
  t = await w.runSubscriptionTick();
  assert.equal(t.notified, 1);
  assert.equal(got.at(-1)!.changeType, "deleted");
  assert.equal(got.at(-1)!.resourceData.id, objectId(cal, "vorher.ics"));
  await app.inject({ method: "DELETE", url: `/v1.0/subscriptions/${s.id}` });
});

test("Kontakte: Kontakt von außen -> created", { skip }, async () => {
  const before = got.length;
  await create(`me/contactFolders/${collectionId(book)}/contacts`);
  await b.putObject(book, "k.vcf", "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:graphtest-k\r\nFN:graphtest-Kontakt\r\nEND:VCARD\r\n", null);
  assert.equal((await w.runSubscriptionTick()).notified, 1);
  assert.equal(got[before].changeType, "created");
  assert.equal(got[before].resourceData.id, objectId(book, "k.vcf"));
});

test("Kalender gelöscht -> subscriptionRemoved", { skip }, async () => {
  const s = await create(`me/calendars/${collectionId(cal)}/events`);
  await b.deleteCollection(cal);
  cal = "";
  await w.runSubscriptionTick();
  assert.ok(got.some((x) => x.lifecycleEvent === "subscriptionRemoved"));
  assert.equal(await subs.subscriptionStore().get(s.id), undefined);
});

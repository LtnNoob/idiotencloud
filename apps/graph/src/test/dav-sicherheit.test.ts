// Sicherheit der DAV-Anbindung: Pfade aus IDs und Delta-Token dürfen die DAV-Wurzel des Postfachs nie verlassen
// (jede Anfrage trägt das App-Passwort), Delta-Token sind signiert, Umleitungen werden nicht verfolgt.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.LOG_LEVEL = "silent";
const { buildApp } = await import("../app.js");
const { useFake } = await import("../dav/testkit.js");
const { FakeDavBackend } = await import("../dav/fake.js");
const { setDavBackendFactory } = await import("../dav/context.js");
const { CalDavBackend } = await import("../dav/caldav.js");
const { encodeToken, decodeToken, objectId, parseObjectId, parseCollectionId, collectionId } = await import("../dav/ids.js");
const { parse, serialize, newComp } = await import("../dav/ical.js");
const { expand, parseRRule, patternedToRRule } = await import("../dav/recurrence.js");
const { stripHtmlTags, MAX_HTML } = await import("../dav/html.js");

const OWNER = "alex@wolke.example";
const BASE = `https://sogo.test/SOGo/dav/${OWNER}/`;
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");

const coll = (home: string, seg: string, type: string) =>
  `<D:response><D:href>/SOGo/dav/${OWNER}/${home}/${seg}/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/>${type}</D:resourcetype><D:displayname>${seg}</D:displayname></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
const MS = (inner: string) => `<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:CARD="urn:ietf:params:xml:ns:carddav">${inner}</D:multistatus>`;

interface Call { url: string; method: string; auth: boolean; redirect?: string; body: string }
/** SOGo-Attrappe auf fetch-Ebene: zeichnet jede ausgehende Anfrage auf. */
function sogo(opts: { outbox?: string; status?: number } = {}) {
  const calls: Call[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (u: string | URL, init: RequestInit = {}) => {
    const url = String(u);
    const h = new Headers(init.headers);
    calls.push({ url, method: init.method ?? "GET", auth: h.has("authorization"), redirect: init.redirect, body: String(init.body ?? "") });
    if (opts.status) return new Response("", { status: opts.status, headers: { location: "https://angreifer.tld/weiter" } });
    const body = String(init.body ?? "");
    if (init.method === "PROPFIND" && url === `${BASE}Calendar/`) return new Response(MS(coll("Calendar", "personal", "<C:calendar/>")), { status: 207 });
    if (init.method === "PROPFIND" && url === `${BASE}Contacts/`) return new Response(MS(coll("Contacts", "personal", "<CARD:addressbook/>")), { status: 207 });
    if (init.method === "PROPFIND" && body.includes("schedule-outbox-URL")) {
      return new Response(MS(`<D:response><D:propstat><D:prop><C:schedule-outbox-URL><D:href>${opts.outbox ?? ""}</D:href></C:schedule-outbox-URL></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`), { status: 207 });
    }
    if (init.method === "REPORT") return new Response(MS("<D:sync-token>t1</D:sync-token>"), { status: 207 });
    if (init.method === "POST") return new Response(MS(""), { status: 200 });
    return new Response("", { status: 404 });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = orig; } };
}
const inside = (c: Call) => c.url.startsWith(BASE);

async function realSetup() {
  useFake(new FakeDavBackend(OWNER));
  const be = new CalDavBackend({ baseUrl: BASE, user: OWNER, pass: "app-passwort" }, OWNER);
  setDavBackendFactory(async () => be);
  return { app: await buildApp(), be };
}

// Pfade, wie sie ein Angreifer in eine Objekt-ID oder ein Delta-Token legt
const BOESE = [
  "https://angreifer.tld/x",
  "HTTPS://angreifer.tld/x",
  " https://angreifer.tld/x",
  "//angreifer.tld/x",
  "\\\\angreifer.tld\\x",
  "/SOGo/dav/opfer@wolke.example/Calendar/personal",
  "Calendar/..",
  "Calendar/.",
  "../opfer@wolke.example",
  "Calendar/%2e%2e",
  "Calendar/%2E%2e",
  "Calendar/..%2f..%2fopfer",
  "Calendar/personal/../../../opfer@wolke.example/Calendar/personal",
  "Contacts/../../opfer@wolke.example/Contacts/personal",
  "Contacts/..",
  "Calendar/x?y",
  "Calendar/x#y",
  "Calendar/a\r\nb",
];

test("IDs: Pfad und Name werden streng geprüft (keine URL, kein .., keine kodierten Varianten)", () => {
  for (const p of BOESE) {
    assert.throws(() => parseObjectId(objectId(p, "a.ics")), /./, `Objekt-ID mit Pfad ${JSON.stringify(p)}`);
    assert.throws(() => parseCollectionId(collectionId(p)), /./, `Sammlungs-ID ${JSON.stringify(p)}`);
  }
  for (const n of ["..", ".", "a/b.ics", "a\\b.ics", "a\nb.ics"]) assert.throws(() => parseObjectId(objectId("Calendar/personal", n)), /./, `Name ${JSON.stringify(n)}`);
  assert.deepEqual(parseObjectId(objectId("Calendar/personal", "a b@c.ics", "20261102T090000Z")), { path: "Calendar/personal", name: "a b@c.ics", rid: "20261102T090000Z" });
  assert.equal(parseCollectionId(collectionId("Contacts/3F2A-5B")), "Contacts/3F2A-5B");
});

test("SSRF: gebaute Termin-/Kontakt-IDs lösen keine Anfrage außerhalb der DAV-Wurzel aus (App-Passwort bleibt im Haus)", async () => {
  const { app } = await realSetup();
  const s = sogo();
  try {
    // dazu Pfade, die der Form nach gültig, aber keine Sammlung des Postfachs (bzw. der falschen Art) sind
    for (const p of [...BOESE, "Calendar/gibt-es-nicht", "Contacts/gibt-es-nicht", "Opfer/personal"]) {
      for (const url of [
        `/v1.0/me/events/${objectId(p, "a.ics")}`,
        `/v1.0/me/events/${objectId(p, "a.ics")}/instances?startDateTime=2026-01-01T00:00:00Z&endDateTime=2026-02-01T00:00:00Z`,
        `/v1.0/me/contacts/${objectId(p, "a.vcf")}`,
        `/v1.0/me/contacts/${objectId(p, "a.vcf")}/photo/$value`,
      ]) {
        const r = await app.inject({ method: "GET", url });
        assert.equal(r.statusCode, 404, `${url} (${JSON.stringify(p)}): ${r.body}`);
      }
      for (const [method, url] of [["DELETE", `/v1.0/me/events/${objectId(p, "a.ics")}`], ["PATCH", `/v1.0/me/contacts/${objectId(p, "a.vcf")}`], ["POST", `/v1.0/me/events/${objectId(p, "a.ics")}/accept`]] as const) {
        const r = await app.inject({ method, url, payload: {} });
        assert.equal(r.statusCode, 404, `${method} ${url}: ${r.body}`);
      }
    }
    // ".." als Ressourcenname träfe die Sammlung darüber
    assert.equal((await app.inject({ method: "DELETE", url: `/v1.0/me/events/${objectId("Calendar/personal", "..")}` })).statusCode, 404);
    assert.ok(s.calls.length > 0, "die Sammlungen des Postfachs wurden abgefragt");
    const fremd = s.calls.filter((c) => !inside(c));
    assert.deepEqual(fremd, [], "keine Anfrage außerhalb der DAV-Wurzel");
    assert.deepEqual(s.calls.filter((c) => !/\/(Calendar|Contacts)\/$/.test(c.url)), [], "nur die Auflistung der eigenen Sammlungen");
  } finally {
    s.restore();
  }
});

test("SSRF: der Adapter selbst lehnt jeden Pfad ab, der die DAV-Wurzel verließe (Rückfallschicht)", async () => {
  const be = new CalDavBackend({ baseUrl: BASE, user: OWNER, pass: "app-passwort" }, OWNER);
  const s = sogo();
  try {
    for (const p of BOESE) {
      assert.equal(await be.getObject(p, "a.ics"), undefined, `getObject ${JSON.stringify(p)}`);
      await assert.rejects(be.sync(p), `sync ${JSON.stringify(p)}`);
      await assert.rejects(be.listObjects(p), `listObjects ${JSON.stringify(p)}`);
      await assert.rejects(be.putObject(p, "a.ics", "x"), `putObject ${JSON.stringify(p)}`);
      await assert.rejects(be.deleteObject(p, "a.ics"), `deleteObject ${JSON.stringify(p)}`);
      await assert.rejects(be.deleteCollection(p), `deleteCollection ${JSON.stringify(p)}`);
    }
    assert.equal(await be.getObject("Calendar/personal", ".."), undefined);
    await assert.rejects(be.deleteObject("Calendar/personal", ".."));
    assert.equal(s.calls.length, 0, "keine einzige Anfrage");
    // rechtmäßige Pfade gehen weiter
    await be.sync("Calendar/personal");
    assert.equal(s.calls[s.calls.length - 1].url, `${BASE}Calendar/personal/`);
    assert.equal(await be.getObject("Calendar/personal", "a b.ics"), undefined);
    assert.equal(s.calls[s.calls.length - 1].url, `${BASE}Calendar/personal/a%20b.ics`);
  } finally {
    s.restore();
  }
});

test("Umleitungen: kein DAV-Abruf folgt einer Umleitung, sie ist ein Fehler", async () => {
  const be = new CalDavBackend({ baseUrl: BASE, user: OWNER, pass: "app-passwort" }, OWNER);
  const s = sogo({ status: 302 });
  try {
    await assert.rejects(be.listCollections("calendar"), (e: { status?: number }) => e.status === 502);
    await assert.rejects(be.sync("Calendar/personal"), (e: { status?: number }) => e.status === 502);
    await assert.rejects(be.getObject("Calendar/personal", "a.ics"), (e: { status?: number }) => e.status === 502);
    await assert.rejects(be.putObject("Calendar/personal", "a.ics", "x", "e1"), (e: { status?: number }) => e.status === 502);
    await assert.rejects(be.deleteObject("Calendar/personal", "a.ics"), (e: { status?: number }) => e.status === 502);
    const fb = await be.freeBusy(["anna@wolke.example"], 0, 86400000);
    assert.ok("error" in fb["anna@wolke.example"]);
    assert.ok(s.calls.length >= 7);
    assert.deepEqual(s.calls.filter((c) => c.redirect !== "manual"), [], "jeder Abruf mit redirect: manual");
    assert.deepEqual(s.calls.filter((c) => !c.url.startsWith("https://sogo.test/")), []);
  } finally {
    s.restore();
  }
});

test("Outbox: eine schedule-outbox-URL außerhalb der DAV-Wurzel wird nicht benutzt", async () => {
  for (const outbox of ["https://angreifer.tld/outbox/", "//angreifer.tld/outbox/", "/SOGo/dav/opfer@wolke.example/Calendar/personal/"]) {
    const be = new CalDavBackend({ baseUrl: BASE, user: OWNER, pass: "app-passwort" }, OWNER);
    const s = sogo({ outbox });
    try {
      await be.freeBusy(["anna@wolke.example"], 0, 86400000);
      const post = s.calls.find((c) => c.method === "POST");
      assert.equal(post?.url, `${BASE}Calendar/personal/`, outbox);
      assert.deepEqual(s.calls.filter((c) => !inside(c)), []);
    } finally {
      s.restore();
    }
  }
  // die echte Angabe von SOGo (absoluter Pfad, Postfach kodiert) gilt weiter
  const be = new CalDavBackend({ baseUrl: BASE, user: OWNER, pass: "app-passwort" }, OWNER);
  const s = sogo({ outbox: "/SOGo/dav/alex%40wolke.example/Calendar/personal/" });
  try {
    await be.freeBusy(["anna@wolke.example"], 0, 86400000);
    assert.equal(s.calls.find((c) => c.method === "POST")?.url, `${BASE}Calendar/personal/`);
  } finally {
    s.restore();
  }
});

test("Delta-Token: unsigniert, gefälscht oder für eine fremde Sammlung -> 410, keine Anfrage nach außen", async () => {
  const { app } = await realSetup();
  const s = sogo();
  try {
    const routes = ["/v1.0/me/events/delta", "/v1.0/me/calendarView/delta", "/v1.0/me/contacts/delta", `/v1.0/me/todo/lists/${collectionId("Calendar/personal")}/tasks/delta`];
    for (const route of routes) {
      for (const p of ["https://angreifer.tld/x", "Calendar/..", "Contacts/../../opfer@wolke.example/Contacts/personal", "Calendar/personal", "Contacts/personal"]) {
        // altes Format: nacktes base64url(JSON)
        const alt = b64(JSON.stringify({ p, s: "", f: 0, t: 86400000 }));
        for (const param of ["$deltatoken", "$skiptoken"]) {
          const r = await app.inject({ method: "GET", url: `${route}?${encodeURIComponent(param)}=${alt}` });
          assert.equal(r.statusCode, 410, `${route} ${param} ${p}: ${r.body}`);
          assert.equal(r.json().error.code, "SyncStateNotFound");
        }
        // echte Signatur an gefälschtem Inhalt
        const echt = encodeToken({ p: "Calendar/personal", s: "" });
        const r = await app.inject({ method: "GET", url: `${route}?$deltatoken=${alt}.${echt.split(".")[1]}` });
        assert.equal(r.statusCode, 410, `${route} umgehängte Signatur ${p}`);
      }
      // gültig signiert, aber keine Sammlung dieses Postfachs / dieser Art
      for (const p of ["Calendar/gibt-es-nicht", "Contacts/gibt-es-nicht"]) {
        const r = await app.inject({ method: "GET", url: `${route}?$deltatoken=${encodeToken({ p, s: "", f: 0, t: 86400000 })}` });
        assert.equal(r.statusCode, 410, `${route} fremde Sammlung ${p}: ${r.body}`);
      }
    }
    assert.deepEqual(s.calls.filter((c) => !inside(c)), [], "keine Anfrage außerhalb der DAV-Wurzel");
    assert.deepEqual(s.calls.filter((c) => c.method === "REPORT"), [], "kein Abgleich mit ungültigem Token");
    // der ausgegebene deltaLink gilt
    const d = await app.inject({ method: "GET", url: "/v1.0/me/events/delta" });
    assert.equal(d.statusCode, 200, d.body);
    const link = new URL(d.json()["@odata.deltaLink"]);
    const tok = link.searchParams.get("$deltatoken")!;
    assert.deepEqual(decodeToken(tok), { p: "Calendar/personal", s: "t1" });
    assert.equal((await app.inject({ method: "GET", url: link.pathname.replace(/^\/graph/, "") + link.search })).statusCode, 200);
    // ein Zeichen geändert -> ungültig
    // nicht das letzte: dessen untere Bits sind bei base64url Füllung, ein Tausch dort ändert die Signatur nicht immer
    const i = tok.length - 4;
    const kaputt = tok.slice(0, i) + (tok[i] === "A" ? "B" : "A") + tok.slice(i + 1);
    assert.throws(() => decodeToken(kaputt), (e: { status?: number }) => e.status === 410);
  } finally {
    s.restore();
  }
});

// ---------------------------------------------------------------- Obergrenzen (eine Anfrage blockiert den Prozess nicht)
async function fakeSetup() {
  const fake = useFake(new FakeDavBackend(OWNER));
  return { fake, app: await buildApp() };
}
const dtz = (dateTime: string) => ({ dateTime, timeZone: "UTC" });

test("Obergrenzen: findMeetingTimes, getSchedule und calendarView lehnen Riesenbereiche mit 400 ab", async () => {
  const { app, fake } = await fakeSetup();
  fake.busy[OWNER] = [];
  const fmt = (payload: object) => app.inject({ method: "POST", url: "/v1.0/me/findMeetingTimes", payload });
  // der Angriff aus dem Audit: 1970–9999 in 30-Minuten-Schritten
  const riesig = await fmt({ timeConstraint: { timeSlots: [{ start: dtz("1970-01-01T00:00:00"), end: dtz("9999-01-01T00:00:00") }] }, meetingDuration: "PT11H", isOrganizerOptional: true });
  assert.equal(riesig.statusCode, 400, riesig.body);
  const slot = { start: dtz("2026-11-02T00:00:00"), end: dtz("2026-11-03T00:00:00") };
  assert.equal((await fmt({ timeConstraint: { timeSlots: [slot] }, maxCandidates: 1e9 })).statusCode, 400);
  assert.equal((await fmt({ timeConstraint: { timeSlots: [slot] }, maxCandidates: "viele" })).statusCode, 400);
  assert.equal((await fmt({ timeConstraint: { timeSlots: Array.from({ length: 21 }, () => slot) } })).statusCode, 400);
  assert.equal((await fmt({ timeConstraint: { timeSlots: [slot] }, attendees: Array.from({ length: 101 }, (_x, i) => ({ emailAddress: { address: `a${i}@example.org` } })) })).statusCode, 400);
  assert.equal((await fmt({ timeConstraint: { timeSlots: [{ start: dtz("kaputt"), end: dtz("2026-11-03T00:00:00") }] } })).statusCode, 400);
  // innerhalb der Grenzen wie bisher
  const ok = await fmt({ timeConstraint: { timeSlots: [{ start: dtz("2026-11-02T00:00:00"), end: dtz("2027-01-03T00:00:00") }] }, maxCandidates: 100, meetingDuration: "PT1H" });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().meetingTimeSuggestions.length, 100);

  const gs = (payload: object) => app.inject({ method: "POST", url: "/v1.0/me/calendar/getSchedule", payload });
  const zeit = { startTime: dtz("2026-11-02T00:00:00"), endTime: dtz("2026-11-03T00:00:00") };
  assert.equal((await gs({ schedules: [OWNER], startTime: dtz("1970-01-01T00:00:00"), endTime: dtz("9999-01-01T00:00:00"), availabilityViewInterval: 5 })).statusCode, 400);
  assert.equal((await gs({ schedules: [OWNER], startTime: dtz("2026-11-02T00:00:00"), endTime: dtz("2027-01-04T00:00:00") })).statusCode, 400, "63 Tage");
  assert.equal((await gs({ schedules: Array.from({ length: 101 }, (_x, i) => `a${i}@example.org`), ...zeit })).statusCode, 400);
  assert.equal((await gs({ schedules: "alex", ...zeit })).statusCode, 400);
  assert.equal((await gs({ schedules: [OWNER], ...zeit, availabilityViewInterval: "x" })).statusCode, 400);
  assert.equal((await gs({ schedules: [OWNER], ...zeit, availabilityViewInterval: 1 })).statusCode, 400);
  const g = await gs({ schedules: [OWNER], startTime: dtz("2026-11-02T00:00:00"), endTime: dtz("2027-01-03T00:00:00"), availabilityViewInterval: 5 });
  assert.equal(g.statusCode, 200, g.body);
  assert.equal(g.json().value[0].availabilityView.length, 62 * 288);

  const view = (a: string, b: string) => app.inject({ method: "GET", url: `/v1.0/me/calendarView?startDateTime=${a}&endDateTime=${b}` });
  assert.equal((await view("1970-01-01T00:00:00Z", "9999-01-01T00:00:00Z")).statusCode, 400);
  assert.equal((await view("2024-01-01T00:00:00Z", "2029-01-01T00:00:00Z")).statusCode, 200, "fünf Jahre gehen");
  assert.equal((await app.inject({ method: "GET", url: "/v1.0/me/calendarView/delta?startDateTime=1970-01-01T00:00:00Z&endDateTime=9999-01-01T00:00:00Z" })).statusCode, 400);
});

test("Serien: INTERVAL/COUNT nur als positive Ganzzahl, alte Serien werden zum Fenster vorgespult", () => {
  const utc = (y: number, mo: number, d: number, h = 0) => ({ ms: Date.UTC(y, mo - 1, d, h), tz: "UTC", allDay: false });
  const tage = (ms: number[]) => ms.map((x) => new Date(x).toISOString().slice(0, 10));
  const nov = (a: number, b: number): [number, number] => [Date.UTC(2026, 10, a), Date.UTC(2026, 10, b)];
  for (const kaputt of ["x", "0", "-3", "1.5", "1e9", ""]) {
    assert.equal(parseRRule(`FREQ=DAILY;INTERVAL=${kaputt}`).interval, 1, `INTERVAL=${kaputt}`);
    assert.equal(parseRRule(`FREQ=DAILY;COUNT=${kaputt}`).count, undefined, `COUNT=${kaputt}`);
  }
  assert.equal(parseRRule("FREQ=DAILY;INTERVAL=3;COUNT=12").interval, 3);
  assert.equal(parseRRule("FREQ=DAILY;INTERVAL=3;COUNT=12").count, 12);
  // INTERVAL=x ergab NaN: 100000 Durchläufe ohne ein einziges Vorkommen
  assert.deepEqual(tage(expand("FREQ=DAILY;INTERVAL=x", utc(2026, 11, 1, 9), 3600000, ...nov(2, 5))), ["2026-11-02", "2026-11-03", "2026-11-04"]);
  // Serie seit 1601 (so schreibt Outlook Zeitzonen-Regeln): mehr als 100000 Tage bis zum Fenster
  assert.deepEqual(tage(expand("FREQ=DAILY", utc(1601, 1, 1, 9), 3600000, ...nov(2, 9))), ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07", "2026-11-08"]);
  assert.deepEqual(tage(expand("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE", utc(2000, 1, 3, 10), 3600000, ...nov(2, 16))), ["2026-11-02", "2026-11-04"]);
  assert.deepEqual(tage(expand("FREQ=MONTHLY;BYDAY=2TU", utc(1990, 1, 9, 10), 3600000, Date.UTC(2026, 10, 1), Date.UTC(2027, 1, 1))), ["2026-11-10", "2026-12-08", "2027-01-12"]);
  assert.deepEqual(tage(expand("FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU", utc(1980, 3, 30, 10), 3600000, Date.UTC(2027, 0, 1), Date.UTC(2028, 0, 1))), ["2027-03-28"]);
  assert.deepEqual(tage(expand("FREQ=DAILY;UNTIL=20000101T000000Z", utc(1990, 1, 1), 0, ...nov(1, 30))), []);
  // COUNT zählt weiter von vorn (2026-11-03 ist das 13456. Vorkommen seit 1990-01-01)
  assert.deepEqual(tage(expand("FREQ=DAILY;COUNT=13456", utc(1990, 1, 1), 0, ...nov(1, 30))), ["2026-11-01", "2026-11-02", "2026-11-03"]);
  assert.deepEqual(tage(expand("FREQ=DAILY;COUNT=10", utc(1990, 1, 1), 0, ...nov(1, 30))), []);
  // Schreiben: Zahlen aus dem Anfragekörper nur als Ganzzahlen
  const s = utc(2026, 11, 2, 10);
  assert.throws(() => patternedToRRule({ pattern: { type: "daily", interval: 1.5 } }, s));
  assert.throws(() => patternedToRRule({ pattern: { type: "daily", interval: "2;COUNT=1" as unknown as number } }, s));
  assert.throws(() => patternedToRRule({ pattern: { type: "daily", interval: 1 }, range: { type: "numbered", numberOfOccurrences: "5\r\nX-EVIL:1" as unknown as number } }, s));
  assert.equal(patternedToRRule({ pattern: { type: "daily", interval: 2, month: 0, dayOfMonth: 0 }, range: { type: "numbered", numberOfOccurrences: 5 } }, s), "FREQ=DAILY;INTERVAL=2;COUNT=5");
});

// ---------------------------------------------------------------- iCalendar/vCard: keine eingeschleusten Zeilen
test("iCalendar: Zeilenumbrüche und Anführungszeichen in Adressen, Namen und Werten schleusen nichts ein", async () => {
  const { app, fake } = await fakeSetup();
  const termin = (extra: object) => app.inject({ method: "POST", url: "/v1.0/me/events", payload: { subject: "T", start: dtz("2026-11-02T10:00:00"), end: dtz("2026-11-02T11:00:00"), ...extra } });
  for (const address of ["anna@example.org\r\nATTENDEE:mailto:opfer@example.org", "anna@example.org\nX-EVIL:1", "anna@exa mple.org", "mailto:anna@example.org", "anna", "a@b.de;CN=x", 'a"b@example.org']) {
    assert.equal((await termin({ attendees: [{ emailAddress: { address } }] })).statusCode, 400, JSON.stringify(address));
    assert.equal((await termin({ organizer: { emailAddress: { address } } })).statusCode, 400, JSON.stringify(address));
  }
  assert.equal((await fake.listObjects("Calendar/personal")).length, 0, "nichts gespeichert");
  // Name mit Anführungszeichen und Zeilenumbruch: bleibt ein Parameterwert (RFC 6868) und kommt unverändert zurück
  const name = 'Anna "die Erste"\r\nATTENDEE;CN=Opfer:mailto:opfer@example.org';
  const r = await termin({ attendees: [{ emailAddress: { address: "anna@example.org", name } }] });
  assert.equal(r.statusCode, 201, r.body);
  const data = (await fake.listObjects("Calendar/personal"))[0].data;
  const ve = parse(data).comps.find((c) => c.name === "VEVENT")!;
  const att = ve.props.filter((p) => p.name === "ATTENDEE");
  assert.equal(att.length, 1, data);
  assert.equal(att[0].value, "mailto:anna@example.org");
  assert.equal(att[0].params.CN, name.replace("\r\n", "\n"));
  assert.equal(r.json().attendees.length, 1);
  assert.equal(r.json().attendees[0].emailAddress.name, name.replace("\r\n", "\n"));
  // Serialisierer selbst: kein Wert, Parameter oder Name bringt eine neue Zeile mit
  const out = serialize(newComp("VCALENDAR", [
    { name: "X-A", params: { P: 'a"b\r\nX-EVIL:1', Q: "c^d" }, value: "v\r\nX-EVIL:2\nX-EVIL:3\rX-EVIL:4\u0000" },
    { name: "X-B\r\nX-EVIL:5", params: { "R\r\nX-EVIL:6": "x" }, value: "w" },
  ]));
  assert.deepEqual(out.split("\r\n").filter((l) => /^X-EVIL/.test(l)), [], out);
  assert.equal(out.split("\r\n").length, 5, out);
  const back = parse(out);
  assert.equal(back.props[0].params.P, 'a"b\nX-EVIL:1');
  assert.equal(back.props[0].params.Q, "c^d");
});

test("vCard: Zeilenumbrüche in Telefon, Adresse, Geburtstag und URL schleusen nichts ein", async () => {
  const { app, fake } = await fakeSetup();
  const r = await app.inject({ method: "POST", url: "/v1.0/me/contacts", payload: {
    givenName: "Anna", surname: "Alt",
    businessPhones: ["123\r\nX-EVIL:1"], mobilePhone: "456\nX-EVIL:2",
    emailAddresses: [{ address: "anna@example.org\r\nX-EVIL:3" }],
    birthday: "2000-01-01", businessHomePage: "https://example.org\r\nX-EVIL:4\r\nEND:VCARD\r\nBEGIN:VCARD",
  } });
  assert.equal(r.statusCode, 201, r.body);
  const data = (await fake.listObjects("Contacts/personal"))[0].data;
  assert.deepEqual(data.split(/\r\n|\r|\n/).filter((l) => /^(X-EVIL|BEGIN|END)/.test(l)), ["BEGIN:VCARD", "END:VCARD"], data);
});

test("Frei/Gebucht: nur echte Adressen erreichen SOGo", async () => {
  const be = new CalDavBackend({ baseUrl: BASE, user: OWNER, pass: "app-passwort" }, OWNER);
  const s = sogo();
  try {
    const boese = "anna@example.org\r\nATTENDEE:mailto:opfer@example.org";
    const fb = await be.freeBusy([boese, "..", "bert@example.org"], 0, 86400000);
    assert.ok("error" in fb[boese]);
    assert.ok("error" in fb[".."]);
    const post = s.calls.find((c) => c.method === "POST")!;
    assert.match(post.body, /ATTENDEE:mailto:bert@example\.org\r\n/);
    assert.doesNotMatch(post.body, /opfer|anna/);
    assert.equal(post.body.split("\r\n").filter((l) => l.startsWith("ATTENDEE")).length, 1);
    assert.deepEqual(s.calls.filter((c) => !inside(c)), []);
  } finally {
    s.restore();
  }
});

// ---------------------------------------------------------------- HTML ohne quadratische Muster
test("HTML: Tags werden linear entfernt (1 MB '<' ohne '>' hält nichts an), Ergebnis wie das alte Muster", async (tc) => {
  // grosse Körper werden ohne Anmeldung gar nicht erst gelesen (401 im Berechtigungs-Hook): Test-Anmeldung auch dort
  const { setAuthOverride } = await import("../auth.js");
  setAuthOverride(async () => ({ id: "u1", username: "t", email: "t@example.org", name: "T", groups: [], scopes: [], token: "t", claims: {} }));
  tc.after(() => setAuthOverride(undefined));
  for (const h of ["", "a", "<p>Hallo <b>Welt</b></p>", "a < b und c > d", "<>", "a<>b<i>c", "<<<a>>>", "x <a href='y'>z</a> <", "1 < 2 <br/> 3", "<a\nb>c"]) {
    assert.equal(stripHtmlTags(h), h.replace(/<[^>]+>/g, ""), JSON.stringify(h));
    assert.equal(stripHtmlTags(h, " "), h.replace(/<[^>]+>/g, " "), JSON.stringify(h));
  }
  const t0 = Date.now();
  assert.equal(stripHtmlTags("<".repeat(1_000_000)).length, MAX_HTML);
  assert.equal(stripHtmlTags("<a ".repeat(400_000), " ").length, MAX_HTML);
  // Termin mit solcher HTML-Beschreibung anlegen und durchsuchen
  const { app, fake } = await fakeSetup();
  const content = "<".repeat(300_000) + " Stichwort";
  const r = await app.inject({ method: "POST", url: "/v1.0/me/events", payload: { subject: "T", start: dtz("2026-11-02T10:00:00"), end: dtz("2026-11-02T11:00:00"), body: { contentType: "html", content } } });
  assert.equal(r.statusCode, 201, r.body.slice(0, 300));
  assert.equal(r.json().body.content, content);
  assert.equal((await fake.listObjects("Calendar/personal")).length, 1);
  const { eventSearch } = await import("../dav/search.js");
  const caller = { id: "u1", username: "alex", email: OWNER, groups: [], scopes: [], token: "t", claims: {} };
  const res = await eventSearch.search(caller, "body:Stichwort", { from: 0, size: 10 }, undefined as never);
  assert.equal(res.total, 0, "jenseits der ausgewerteten Länge");
  assert.equal((await eventSearch.search(caller, "T", { from: 0, size: 10 }, undefined as never)).total, 1);
  assert.ok(Date.now() - t0 < 20_000, `zu langsam: ${Date.now() - t0} ms`);
});

// ---------------------------------------------------------------- Kontaktfoto
test("Kontaktfoto: nur Bildtypen, sonst application/octet-stream; immer nosniff", async () => {
  const { app, fake } = await fakeSetup();
  const html = Buffer.from("<script>alert(1)</script>").toString("base64");
  const card = (uid: string, photo: string) => ["BEGIN:VCARD", "VERSION:4.0", `UID:${uid}`, "FN:X", photo, "END:VCARD", ""].join("\r\n");
  await fake.putObject("Contacts/personal", "h.vcf", card("h", `PHOTO:data:text/html;base64,${html}`));
  await fake.putObject("Contacts/personal", "s.vcf", card("s", `PHOTO:data:image/svg+xml;base64,${html}`));
  await fake.putObject("Contacts/personal", "p.vcf", card("p", `PHOTO:data:image/PNG;base64,${html}`));
  for (const [name, type] of [["h.vcf", "application/octet-stream"], ["s.vcf", "application/octet-stream"], ["p.vcf", "image/png"]]) {
    const r = await app.inject({ method: "GET", url: `/v1.0/me/contacts/${objectId("Contacts/personal", name)}/photo/$value` });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(String(r.headers["content-type"]).split(";")[0], type, name);
    assert.equal(r.headers["x-content-type-options"], "nosniff", name);
  }
});

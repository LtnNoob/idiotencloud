// Echt-Test Kalender gegen SOGo 5.12 (Testpostfach graph-test@). Läuft nur mit DAV_TEST_*-Zugang (npm run test:real:dav).
// Teilnehmer sind ausschließlich das Testpostfach selbst – SOGo verschickt Einladungen sonst als echte Mails.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { OWNER, name, realApp, realBackend, removeLeftovers, skip, sleep } from "./dav-env.js";

const { parseCal } = await import("../dav/event.js");
const { prop } = await import("../dav/ical.js");

const BERLIN = "W. Europe Standard Time";
const PREFER = (tz: string) => ({ prefer: `outlook.timezone="${tz}"` });
type Ev = { id: string; subject: string; type: string; start: { dateTime: string; timeZone: string }; end: { dateTime: string }; [k: string]: unknown };

let app: Awaited<ReturnType<typeof realApp>>;
let calId = "";
let calPath = "";
const b = realBackend();

before(async () => {
  if (skip) return;
  await removeLeftovers();
  app = await realApp();
});
after(async () => {
  if (skip) return;
  if (calPath) await b.deleteCollection(calPath).catch(() => undefined);
  await removeLeftovers();
  await app?.close();
});

const inj = async (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
  const r = await app.inject({ method: method as "GET", url, payload: payload as object, headers });
  return { status: r.statusCode, json: () => r.json(), body: r.body, headers: r.headers };
};
const raw = async (id: string) => {
  const { path, name: n } = (await import("../dav/ids.js")).parseObjectId(id);
  return (await b.getObject(path, n))!;
};

test("Kalender: auflisten, anlegen, ändern (Name, Farbe)", { skip }, async () => {
  const l = await inj("GET", "/v1.0/me/calendars");
  assert.equal(l.status, 200, l.body);
  const def = l.json().value.find((c: { isDefaultCalendar: boolean }) => c.isDefaultCalendar);
  assert.ok(def, "Standardkalender (personal) fehlt");
  const c = await inj("POST", "/v1.0/me/calendars", { name: name("kal"), color: "lightGreen" });
  assert.equal(c.status, 201, c.body);
  calId = c.json().id;
  calPath = Buffer.from(calId, "base64url").toString();
  const g = await inj("GET", `/v1.0/me/calendars/${calId}`);
  assert.equal(g.status, 200, g.body);
  assert.equal(g.json().color, "lightGreen");
  assert.equal(g.json().hexColor, "#b6d7a8");
  const p = await inj("PATCH", `/v1.0/me/calendars/${calId}`, { name: name("kal2"), color: "lightRed" });
  assert.equal(p.status, 200, p.body);
  assert.match(p.json().name, /^graphtest-kal2/);
  assert.equal(p.json().color, "lightRed");
  // Termin-Kalender enthalten keine reinen Aufgabenlisten, aber den neuen Kalender
  assert.ok((await inj("GET", "/v1.0/me/calendars")).json().value.some((x: { id: string }) => x.id === calId));
});

test("Termin einfach (UTC): anlegen, lesen, ändern, ETag-Konflikt, löschen", { skip }, async () => {
  const r = await inj("POST", `/v1.0/me/calendars/${calId}/events`, {
    subject: "graphtest-einfach", body: { contentType: "text", content: "Zeile 1\nZeile 2; mit, Zeichen" },
    start: { dateTime: "2027-03-01T09:00:00", timeZone: "UTC" }, end: { dateTime: "2027-03-01T10:00:00", timeZone: "UTC" },
    location: { displayName: "Raum 1" }, categories: ["Test"], importance: "high", sensitivity: "private", showAs: "tentative",
  });
  assert.equal(r.status, 201, r.body);
  const ev: Ev = r.json();
  assert.equal(ev.type, "singleInstance");
  const g = await inj("GET", `/v1.0/me/events/${ev.id}`);
  assert.equal(g.status, 200, g.body);
  const e = g.json();
  assert.equal(e.subject, "graphtest-einfach");
  assert.equal(e.body.content, "Zeile 1\nZeile 2; mit, Zeichen");
  assert.equal(e.start.dateTime, "2027-03-01T09:00:00.0000000");
  assert.equal(e.location.displayName, "Raum 1");
  assert.deepEqual(e.categories, ["Test"]);
  assert.equal(e.importance, "high");
  assert.equal(e.sensitivity, "private");
  assert.equal(e.showAs, "tentative");
  assert.ok(e.changeKey);
  // Ändern
  const p = await inj("PATCH", `/v1.0/me/events/${ev.id}`, { subject: "graphtest-einfach-geändert" });
  assert.equal(p.status, 200, p.body);
  assert.equal(p.json().subject, "graphtest-einfach-geändert");
  assert.notEqual(p.json().changeKey, e.changeKey, "SOGo-ETag muss sich ändern");
  // Konflikt: mit altem ETag schreiben -> 412
  const obj = await raw(ev.id);
  const { path, name: n } = (await import("../dav/ids.js")).parseObjectId(ev.id);
  await assert.rejects(b.putObject(path, n, obj.data, `"${e.changeKey}"`), (x: { status?: number }) => x.status === 412);
  // Nur-anlegen auf vorhandenes Objekt -> 412
  await assert.rejects(b.putObject(path, n, obj.data, null), (x: { status?: number }) => x.status === 412);
  assert.equal((await inj("DELETE", `/v1.0/me/events/${ev.id}`)).status, 204);
  assert.equal((await inj("GET", `/v1.0/me/events/${ev.id}`)).status, 404);
});

test("Termin ganztägig: VALUE=DATE übersteht SOGo", { skip }, async () => {
  const r = await inj("POST", `/v1.0/me/calendars/${calId}/events`, {
    subject: "graphtest-ganztag", isAllDay: true,
    start: { dateTime: "2027-03-10T00:00:00", timeZone: BERLIN }, end: { dateTime: "2027-03-12T00:00:00", timeZone: BERLIN },
  });
  assert.equal(r.status, 201, r.body);
  const data = (await raw(r.json().id)).data;
  assert.match(data, /DTSTART;VALUE=DATE:20270310/);
  assert.match(data, /DTEND;VALUE=DATE:20270312/);
  const g = (await inj("GET", `/v1.0/me/events/${r.json().id}`, undefined, PREFER(BERLIN))).json();
  assert.equal(g.isAllDay, true);
  assert.equal(g.start.dateTime, "2027-03-10T00:00:00.0000000");
  assert.equal(g.end.dateTime, "2027-03-12T00:00:00.0000000");
  // calendarView: ganztägig erscheint an beiden Tagen
  const v = (await inj("GET", `/v1.0/me/calendars/${calId}/calendarView?startDateTime=2027-03-11T00:00:00Z&endDateTime=2027-03-11T23:00:00Z`)).json();
  assert.ok(v.value.some((x: Ev) => x.subject === "graphtest-ganztag"));
});

test("Zeitzone Europe/Berlin: VTIMEZONE, Wandzeit, Prefer", { skip }, async () => {
  const r = await inj("POST", `/v1.0/me/calendars/${calId}/events`, {
    subject: "graphtest-berlin", start: { dateTime: "2027-07-01T10:00:00", timeZone: BERLIN }, end: { dateTime: "2027-07-01T11:30:00", timeZone: BERLIN },
  });
  assert.equal(r.status, 201, r.body);
  const ev = r.json();
  assert.equal(ev.start.dateTime, "2027-07-01T08:00:00.0000000");
  assert.equal(ev.originalStartTimeZone, BERLIN);
  const data = (await raw(ev.id)).data;
  assert.match(data, /BEGIN:VTIMEZONE\r\nTZID:Europe\/Berlin/);
  assert.match(data, /DTSTART;TZID=Europe\/Berlin:20270701T100000/);
  const g = (await inj("GET", `/v1.0/me/events/${ev.id}`, undefined, PREFER(BERLIN))).json();
  assert.equal(g.start.dateTime, "2027-07-01T10:00:00.0000000");
  assert.equal(g.end.dateTime, "2027-07-01T11:30:00.0000000");
  const ny = (await inj("GET", `/v1.0/me/events/${ev.id}`, undefined, PREFER("Eastern Standard Time"))).json();
  assert.equal(ny.start.dateTime, "2027-07-01T04:00:00.0000000");
});

test("Serie mit Ausnahme, geänderter Instanz und calendarView über Seriengrenzen + Zeitumstellung", { skip }, async () => {
  const r = await inj("POST", `/v1.0/me/calendars/${calId}/events`, {
    subject: "graphtest-serie", start: { dateTime: "2027-03-22T10:00:00", timeZone: BERLIN }, end: { dateTime: "2027-03-22T10:30:00", timeZone: BERLIN },
    recurrence: { pattern: { type: "weekly", interval: 1, daysOfWeek: ["monday", "wednesday"], firstDayOfWeek: "monday" }, range: { type: "endDate", startDate: "2027-03-22", endDate: "2027-04-07", recurrenceTimeZone: BERLIN } },
  });
  assert.equal(r.status, 201, r.body);
  const master = r.json();
  assert.equal(master.type, "seriesMaster");
  assert.equal(master.recurrence.pattern.type, "weekly");
  assert.equal(master.recurrence.range.endDate, "2027-04-07");
  // Bereich beginnt vor der Serie und endet danach; Zeitumstellung am 28.03.2027
  const view = `/v1.0/me/calendars/${calId}/calendarView?startDateTime=2027-03-15T00:00:00Z&endDateTime=2027-04-30T00:00:00Z&$top=50`;
  let v = (await inj("GET", view, undefined, PREFER(BERLIN))).json();
  const serie = (x: { value: Ev[] }) => x.value.filter((e) => e.subject?.startsWith("graphtest-serie") || e.type === "exception");
  assert.deepEqual(serie(v).map((e) => e.start.dateTime.slice(0, 16)), [
    "2027-03-22T10:00", "2027-03-24T10:00", "2027-03-29T10:00", "2027-03-31T10:00", "2027-04-05T10:00", "2027-04-07T10:00",
  ]);
  // UTC: vor der Umstellung 09:00Z, danach 08:00Z
  const vu = (await inj("GET", view)).json();
  assert.equal(serie(vu)[0].start.dateTime, "2027-03-22T09:00:00.0000000");
  assert.equal(serie(vu)[2].start.dateTime, "2027-03-29T08:00:00.0000000");
  // Bereich mitten in der Serie
  const mid = (await inj("GET", `/v1.0/me/calendars/${calId}/calendarView?startDateTime=2027-03-30T00:00:00Z&endDateTime=2027-04-06T00:00:00Z`, undefined, PREFER(BERLIN))).json();
  assert.deepEqual(serie(mid).map((e) => e.start.dateTime.slice(0, 10)), ["2027-03-31", "2027-04-05"]);
  // Instanz ändern (Ausnahme) und eine löschen (EXDATE)
  const occ = serie(v);
  const p = await inj("PATCH", `/v1.0/me/events/${occ[1].id}`, { subject: "graphtest-serie-verschoben", start: { dateTime: "2027-03-24T15:00:00", timeZone: BERLIN }, end: { dateTime: "2027-03-24T16:00:00", timeZone: BERLIN } });
  assert.equal(p.status, 200, p.body);
  assert.equal(p.json().type, "exception");
  assert.equal((await inj("DELETE", `/v1.0/me/events/${occ[2].id}`)).status, 204);
  const data = (await raw(master.id)).data;
  assert.match(data, /RECURRENCE-ID;TZID=Europe\/Berlin:20270324T100000/);
  assert.match(data, /EXDATE;TZID=Europe\/Berlin:20270329T100000/);
  v = (await inj("GET", view, undefined, PREFER(BERLIN))).json();
  const s2 = serie(v);
  assert.equal(s2.length, 5);
  const ex = s2.find((e) => e.type === "exception")!;
  assert.equal(ex.subject, "graphtest-serie-verschoben");
  assert.equal(ex.start.dateTime, "2027-03-24T15:00:00.0000000");
  assert.ok(!s2.some((e) => e.start.dateTime.startsWith("2027-03-29")));
  const inst = (await inj("GET", `/v1.0/me/events/${master.id}/instances?startDateTime=2027-03-01T00:00:00Z&endDateTime=2027-05-01T00:00:00Z`)).json();
  assert.equal(inst.value.length, 5);
  // SOGo selbst sieht dieselben Zeiten (Frei/Gebucht rechnet SOGo aus unserem VTIMEZONE)
  const fb = await b.freeBusy([OWNER], Date.parse("2027-03-21T00:00:00Z"), Date.parse("2027-04-09T00:00:00Z"));
  const busy = "busy" in fb[OWNER] ? fb[OWNER].busy.map((x) => new Date(x.start).toISOString()) : [];
  for (const e of serie(vu).filter((x) => x.type !== "exception")) {
    // 24.03. wurde verschoben (Ausnahme), 29.03. gelöscht – beide oben eigens geprüft
    if (e.start.dateTime.startsWith("2027-03-29") || e.start.dateTime.startsWith("2027-03-24")) continue;
    assert.ok(busy.includes(e.start.dateTime.slice(0, 19) + ".000Z"), `SOGo-Frei/Gebucht fehlt ${e.start.dateTime}: ${busy.join(" ")}`);
  }
  assert.ok(busy.includes("2027-03-24T14:00:00.000Z"), "verschobene Instanz fehlt in SOGo-Frei/Gebucht");
  assert.ok(!busy.includes("2027-03-29T08:00:00.000Z"), "gelöschte Instanz noch in SOGo-Frei/Gebucht");
});

test("calendarView: Serie ohne Ende, lange vor dem Bereich begonnen (SOGo time-range mit Serien)", { skip }, async () => {
  const r = await inj("POST", `/v1.0/me/calendars/${calId}/events`, {
    subject: "graphtest-endlos", start: { dateTime: "2026-01-05T07:00:00", timeZone: BERLIN }, end: { dateTime: "2026-01-05T07:15:00", timeZone: BERLIN },
    recurrence: { pattern: { type: "weekly", interval: 1, daysOfWeek: ["monday"] }, range: { type: "noEnd", startDate: "2026-01-05" } },
  });
  assert.equal(r.status, 201, r.body);
  const v = (await inj("GET", `/v1.0/me/calendars/${calId}/calendarView?startDateTime=2027-06-08T00:00:00Z&endDateTime=2027-06-22T00:00:00Z`, undefined, PREFER(BERLIN))).json();
  assert.deepEqual(v.value.filter((e: Ev) => e.subject === "graphtest-endlos").map((e: Ev) => e.start.dateTime), ["2027-06-14T07:00:00.0000000", "2027-06-21T07:00:00.0000000"]);
  assert.equal((await inj("DELETE", `/v1.0/me/events/${r.json().id}`)).status, 204);
});

for (const [zone, win, dates] of [
  // 10:00 Ortszeit am 3.4. (Sommerzeit) und 5.4. (Normalzeit) in UTC
  ["Australia/Sydney", "AUS Eastern Standard Time", ["2027-04-02T23:00:00", "2027-04-05T00:00:00"]],
  ["America/Santiago", "Pacific SA Standard Time", ["2027-04-03T13:00:00", "2027-04-05T14:00:00"]],
  ["Pacific/Auckland", "New Zealand Standard Time", ["2027-04-02T21:00:00", "2027-04-04T22:00:00"]],
] as const) {
  test(`Südhalbkugel ${zone}: Serie über das Ende der Sommerzeit, SOGo rechnet gleich`, { skip }, async () => {
    const r = await inj("POST", `/v1.0/me/calendars/${calId}/events`, {
      subject: `graphtest-sued-${zone}`, start: { dateTime: "2027-04-03T10:00:00", timeZone: win }, end: { dateTime: "2027-04-03T11:00:00", timeZone: win },
      recurrence: { pattern: { type: "daily", interval: 2 }, range: { type: "numbered", numberOfOccurrences: 2, startDate: "2027-04-03" } },
    });
    assert.equal(r.status, 201, r.body);
    const id = r.json().id;
    assert.equal(r.json().originalStartTimeZone, win);
    const data = (await raw(id)).data;
    assert.match(data, new RegExp(`TZID:${zone.replace("/", "\\/")}`));
    const v = (await inj("GET", `/v1.0/me/events/${id}/instances?startDateTime=2027-04-01T00:00:00Z&endDateTime=2027-04-10T00:00:00Z`)).json();
    assert.deepEqual(v.value.map((e: Ev) => e.start.dateTime.slice(0, 19)), dates);
    const local = (await inj("GET", `/v1.0/me/events/${id}/instances?startDateTime=2027-04-01T00:00:00Z&endDateTime=2027-04-10T00:00:00Z`, undefined, PREFER(win))).json();
    assert.ok(local.value.every((e: Ev) => e.start.dateTime.slice(11, 16) === "10:00"));
    const fb = await b.freeBusy([OWNER], Date.parse("2027-04-01T00:00:00Z"), Date.parse("2027-04-07T00:00:00Z"));
    const busy = "busy" in fb[OWNER] ? fb[OWNER].busy.map((x) => new Date(x.start).toISOString().slice(0, 19)) : [];
    for (const d of dates) assert.ok(busy.includes(d), `SOGo sieht ${d} nicht: ${busy.join(" ")}`);
    assert.equal((await inj("DELETE", `/v1.0/me/events/${id}`)).status, 204);
  });
}

test("Einladung an das Testpostfach selbst; Organisator kann nicht antworten", { skip }, async () => {
  const r = await inj("POST", `/v1.0/me/calendars/${calId}/events`, {
    subject: "graphtest-einladung", start: { dateTime: "2027-05-03T09:00:00", timeZone: "UTC" }, end: { dateTime: "2027-05-03T10:00:00", timeZone: "UTC" },
    attendees: [{ emailAddress: { address: OWNER, name: "Graph Test" }, type: "required" }],
  });
  assert.equal(r.status, 201, r.body);
  const e = (await inj("GET", `/v1.0/me/events/${r.json().id}`)).json();
  assert.equal(e.isOrganizer, true);
  assert.equal(e.organizer.emailAddress.address, OWNER);
  // SOGo entfernt einen Teilnehmer, der zugleich Organisator ist
  assert.ok(e.attendees.length <= 1);
  const a = await inj("POST", `/v1.0/me/events/${r.json().id}/accept`, { sendResponse: false });
  assert.equal(a.status, 400, a.body);
  const c = await inj("POST", `/v1.0/me/events/${r.json().id}/cancel`, { comment: "graphtest" });
  assert.equal(c.status, 202, c.body);
  assert.equal((await inj("GET", `/v1.0/me/events/${r.json().id}`)).json().isCancelled, true);
});

test("Antworten als Teilnehmer (Organisator = Testpostfach mit Plus-Adresse, keine fremde Adresse)", { skip }, async () => {
  // Einladung, wie sie von einem anderen Organisator ankäme – Organisator ist eine Unteradresse des Testpostfachs selbst.
  const uid = `graphtest-antwort-${Date.now()}`;
  const ics = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:graphtest", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20261102T120000Z",
    "DTSTART:20270504T140000Z", "DTEND:20270504T150000Z", "SUMMARY:graphtest-antwort", "SEQUENCE:0",
    `ORGANIZER;CN=Organisator;SCHEDULE-AGENT=CLIENT:mailto:${OWNER.replace("@", "+organisator@")}`,
    `ATTENDEE;CN=Graph Test;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=FALSE:mailto:${OWNER}`,
    "END:VEVENT", "END:VCALENDAR", "",
  ].join("\r\n");
  await b.putObject(calPath, `${uid}.ics`, ics, null);
  const { objectId } = await import("../dav/ids.js");
  const id = objectId(calPath, `${uid}.ics`);
  let g = (await inj("GET", `/v1.0/me/events/${id}`)).json();
  assert.equal(g.isOrganizer, false);
  assert.equal(g.responseStatus.response, "notResponded");
  // Nur eine Antwort: SOGo schickt bei jeder Antwort eine iTIP-Mail an den Organisator (hier das Testpostfach selbst)
  const t = await inj("POST", `/v1.0/me/events/${id}/tentativelyAccept`, { sendResponse: false, comment: "graphtest vielleicht" });
  assert.equal(t.status, 202, t.body);
  g = (await inj("GET", `/v1.0/me/events/${id}`)).json();
  assert.equal(g.responseStatus.response, "tentativelyAccepted");
  assert.equal(g.attendees[0].status.response, "tentativelyAccepted");
  assert.match((await raw(id)).data, /COMMENT:graphtest vielleicht/);
});

test("Erinnerung: VALARM, snooze, dismiss, aus", { skip }, async () => {
  const r = await inj("POST", `/v1.0/me/calendars/${calId}/events`, {
    subject: "graphtest-erinnerung", isReminderOn: true, reminderMinutesBeforeStart: 45,
    start: { dateTime: "2027-06-01T09:00:00", timeZone: "UTC" }, end: { dateTime: "2027-06-01T10:00:00", timeZone: "UTC" },
  });
  assert.equal(r.status, 201, r.body);
  const id = r.json().id;
  assert.equal(r.json().reminderMinutesBeforeStart, 45);
  assert.match((await raw(id)).data, /TRIGGER:-PT45M/);
  const g = (await inj("GET", `/v1.0/me/events/${id}`)).json();
  assert.equal(g.isReminderOn, true);
  assert.equal(g.reminderMinutesBeforeStart, 45);
  assert.equal((await inj("POST", `/v1.0/me/events/${id}/snoozeReminder`, { newReminderTime: { dateTime: "2027-06-01T08:30:00", timeZone: "UTC" } })).status, 200);
  assert.match((await raw(id)).data, /RELATED-TO;RELTYPE=SNOOZE/);
  assert.equal((await inj("POST", `/v1.0/me/events/${id}/dismissReminder`)).status, 200);
  const d = (await raw(id)).data;
  assert.match(d, /ACKNOWLEDGED:/);
  assert.doesNotMatch(d, /RELATED-TO/);
  const off = (await inj("PATCH", `/v1.0/me/events/${id}`, { isReminderOn: false })).json();
  assert.equal(off.isReminderOn, false);
  assert.doesNotMatch((await raw(id)).data, /BEGIN:VALARM/);
});

test("Frei/Gebucht (getSchedule) und findMeetingTimes mit dem Testpostfach", { skip }, async () => {
  // Belegt 2027-08-02 08:00–10:00 UTC (Mo)
  const r = await inj("POST", `/v1.0/me/calendars/${calId}/events`, {
    subject: "graphtest-belegt", start: { dateTime: "2027-08-02T08:00:00", timeZone: "UTC" }, end: { dateTime: "2027-08-02T10:00:00", timeZone: "UTC" },
  });
  assert.equal(r.status, 201, r.body);
  const t = await inj("POST", `/v1.0/me/calendars/${calId}/events`, {
    subject: "graphtest-vorläufig", showAs: "tentative", start: { dateTime: "2027-08-02T11:00:00", timeZone: "UTC" }, end: { dateTime: "2027-08-02T11:30:00", timeZone: "UTC" },
  });
  assert.equal(t.status, 201, t.body);
  const s = await inj("POST", "/v1.0/me/calendar/getSchedule", {
    schedules: [OWNER, "gibtsnicht-graphtest@wolke.example"],
    startTime: { dateTime: "2027-08-02T07:00:00", timeZone: "UTC" }, endTime: { dateTime: "2027-08-02T12:00:00", timeZone: "UTC" }, availabilityViewInterval: 30,
  });
  assert.equal(s.status, 200, s.body);
  const v = s.json().value;
  assert.equal(v[0].scheduleId, OWNER);
  assert.equal(v[0].availabilityView.slice(0, 6), "002222", v[0].availabilityView);
  assert.ok(v[0].scheduleItems.some((x: { start: { dateTime: string } }) => x.start.dateTime === "2027-08-02T08:00:00.0000000"));
  assert.ok(v[1].error, "unbekanntes Postfach muss einen Fehler liefern");
  const f = await inj("POST", "/v1.0/me/findMeetingTimes", {
    attendees: [], meetingDuration: "PT1H", maxCandidates: 2,
    timeConstraint: { activityDomain: "work", timeSlots: [{ start: { dateTime: "2027-08-02T08:00:00", timeZone: BERLIN }, end: { dateTime: "2027-08-02T18:00:00", timeZone: BERLIN } }] },
  }, PREFER(BERLIN));
  assert.equal(f.status, 200, f.body);
  const sug = f.json().meetingTimeSuggestions;
  assert.equal(sug.length, 2);
  // 08:00–10:00 UTC = 10:00–12:00 Berlin belegt -> erster Vorschlag 08:00 Berlin, zweiter 09:00
  assert.equal(sug[0].meetingTimeSlot.start.dateTime, "2027-08-02T08:00:00.0000000");
  assert.equal(sug[1].meetingTimeSlot.start.dateTime, "2027-08-02T09:00:00.0000000");
});

test("Delta (sync-collection): events/delta und calendarView/delta", { skip }, async () => {
  const d0 = await inj("GET", `/v1.0/me/calendars/${calId}/events/delta`);
  assert.equal(d0.status, 200, d0.body);
  assert.ok(d0.json()["@odata.deltaLink"]);
  await sleep(1100); // SOGo-Sync-Token hat Sekunden-Auflösung
  const mk = await inj("POST", `/v1.0/me/calendars/${calId}/events`, { subject: "graphtest-delta", start: { dateTime: "2027-09-01T09:00:00", timeZone: "UTC" }, end: { dateTime: "2027-09-01T10:00:00", timeZone: "UTC" } });
  assert.equal(mk.status, 201, mk.body);
  const u1 = new URL(d0.json()["@odata.deltaLink"]);
  const d1 = (await inj("GET", u1.pathname + u1.search)).json();
  assert.ok(d1.value.some((e: Ev) => e.subject === "graphtest-delta"), JSON.stringify(d1.value.map((e: Ev) => e.subject)));
  await sleep(1100);
  assert.equal((await inj("DELETE", `/v1.0/me/events/${mk.json().id}`)).status, 204);
  const u2 = new URL(d1["@odata.deltaLink"]);
  const d2 = (await inj("GET", u2.pathname + u2.search)).json();
  assert.ok(d2.value.some((e: { id: string; "@removed"?: unknown }) => e["@removed"] && e.id === mk.json().id), JSON.stringify(d2.value));
  const cv = (await inj("GET", `/v1.0/me/calendars/${calId}/calendarView/delta?startDateTime=2027-03-01T00:00:00Z&endDateTime=2027-04-30T00:00:00Z`)).json();
  assert.ok(cv.value.some((e: Ev) => e.type === "occurrence"));
});

test("Termin im Standardkalender (/me/events) und ungültige ID", { skip }, async () => {
  const r = await inj("POST", "/v1.0/me/events", { subject: "graphtest-standard", start: { dateTime: "2027-10-01T09:00:00", timeZone: "UTC" }, end: { dateTime: "2027-10-01T09:30:00", timeZone: "UTC" } });
  assert.equal(r.status, 201, r.body);
  const l = (await inj("GET", `/v1.0/me/events?$filter=${encodeURIComponent("subject eq 'graphtest-standard'")}`)).json();
  assert.equal(l.value.length, 1);
  assert.equal((await inj("DELETE", `/v1.0/me/events/${r.json().id}`)).status, 204);
  assert.equal((await inj("GET", "/v1.0/me/events/kaputt")).status, 404);
  const pc = parseCal((await b.listObjects(calPath))[0]?.data ?? "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n");
  void pc; void prop;
});

test("Suche (search/query, entityType event) findet Termine über Betreff und Inhalt", { skip }, async () => {
  const r = await inj("POST", "/v1.0/search/query", { requests: [{ entityTypes: ["event"], query: { queryString: "graphtest-berlin" } }] });
  assert.equal(r.status, 200, r.body);
  const c = r.json().value[0].hitsContainers[0];
  assert.equal(c.total, 1, JSON.stringify(c));
  assert.equal(c.hits[0].resource.subject, "graphtest-berlin");
  const b2 = await inj("POST", "/v1.0/search/query", { requests: [{ entityTypes: ["event"], query: { queryString: '"Zeile 2" OR graphtest-ganztag' } }] });
  assert.ok(b2.json().value[0].hitsContainers[0].hits.some((h: { resource: { subject: string } }) => h.resource.subject === "graphtest-ganztag"));
});

test("Kalender löschen", { skip }, async () => {
  assert.equal((await inj("DELETE", `/v1.0/me/calendars/${calId}`)).status, 204);
  assert.equal((await inj("GET", `/v1.0/me/calendars/${calId}`)).status, 404);
  calPath = "";
});

import { test } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.LOG_LEVEL = "silent";
const { buildApp } = await import("../app.js");
const { useFake } = await import("../dav/testkit.js");
const { FakeDavBackend } = await import("../dav/fake.js");
const { objectId } = await import("../dav/ids.js");
const { parse, serialize, textVal } = await import("../dav/ical.js");
const { rruleToPatterned, patternedToRRule, expand } = await import("../dav/recurrence.js");
const { toIana, toWindows, preferredTz, wallToUtc } = await import("../dav/tz.js");

const BERLIN = "W. Europe Standard Time";
const berlin = (y: number, mo: number, d: number, h = 10, mi = 0) => ({ ms: wallToUtc({ y, mo, d, h, mi, s: 0 }, "Europe/Berlin"), tz: "Europe/Berlin", allDay: false });
const PREFER = { prefer: `outlook.timezone="${BERLIN}"` };

async function setup() {
  const fake = useFake(new FakeDavBackend());
  const app = await buildApp();
  return { fake, app };
}

// ---------- Serien: RRULE <-> patternedRecurrence
test("RRULE wöchentlich Mo/Mi bis Datum -> patternedRecurrence", () => {
  const r = rruleToPatterned("FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20261130T225959Z", berlin(2026, 11, 2));
  assert.equal(r.pattern.type, "weekly");
  assert.deepEqual(r.pattern.daysOfWeek, ["monday", "wednesday"]);
  assert.equal(r.pattern.interval, 1);
  assert.equal(r.range.type, "endDate");
  assert.equal(r.range.startDate, "2026-11-02");
  assert.equal(r.range.endDate, "2026-11-30");
  assert.equal(r.range.recurrenceTimeZone, BERLIN);
});

test("patternedRecurrence wöchentlich Mo/Mi bis Datum -> RRULE", () => {
  const rr = patternedToRRule(
    { pattern: { type: "weekly", interval: 1, daysOfWeek: ["monday", "wednesday"], firstDayOfWeek: "monday" }, range: { type: "endDate", startDate: "2026-11-02", endDate: "2026-11-30", recurrenceTimeZone: BERLIN } },
    berlin(2026, 11, 2),
  );
  assert.equal(rr, "FREQ=WEEKLY;BYDAY=MO,WE;WKST=MO;UNTIL=20261130T225959Z");
});

test("monatlich am 2. Dienstag: beide Richtungen und Auflösung", () => {
  const p = rruleToPatterned("FREQ=MONTHLY;BYDAY=2TU", berlin(2026, 11, 10));
  assert.equal(p.pattern.type, "relativeMonthly");
  assert.equal(p.pattern.index, "second");
  assert.deepEqual(p.pattern.daysOfWeek, ["tuesday"]);
  assert.equal(p.range.type, "noEnd");
  const rr = patternedToRRule(p, berlin(2026, 11, 10));
  assert.equal(rr, "FREQ=MONTHLY;BYDAY=TU;BYSETPOS=2");
  const s = berlin(2026, 11, 10);
  for (const rule of ["FREQ=MONTHLY;BYDAY=2TU", rr]) {
    const occ = expand(rule, s, 3600000, Date.UTC(2026, 10, 1), Date.UTC(2027, 1, 1)).map((ms) => new Date(ms).toISOString().slice(0, 10));
    assert.deepEqual(occ, ["2026-11-10", "2026-12-08", "2027-01-12"]);
  }
});

test("jährlich (absolut und relativ) beide Richtungen", () => {
  const a = rruleToPatterned("FREQ=YEARLY;BYMONTH=5;BYMONTHDAY=17", berlin(2027, 5, 17));
  assert.equal(a.pattern.type, "absoluteYearly");
  assert.equal(a.pattern.month, 5);
  assert.equal(a.pattern.dayOfMonth, 17);
  assert.equal(patternedToRRule(a, berlin(2027, 5, 17)), "FREQ=YEARLY;BYMONTH=5;BYMONTHDAY=17");
  const r = rruleToPatterned("FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU;COUNT=3", berlin(2027, 3, 28));
  assert.equal(r.pattern.type, "relativeYearly");
  assert.equal(r.pattern.index, "last");
  assert.equal(r.range.type, "numbered");
  assert.equal(r.range.numberOfOccurrences, 3);
  assert.equal(patternedToRRule(r, berlin(2027, 3, 28)), "FREQ=YEARLY;BYMONTH=3;BYDAY=SU;BYSETPOS=-1;COUNT=3");
  const occ = expand("FREQ=YEARLY;BYMONTH=3;BYDAY=SU;BYSETPOS=-1;COUNT=3", berlin(2027, 3, 28), 0, 0, Date.UTC(2040, 0, 1));
  assert.deepEqual(occ.map((ms) => new Date(ms).toISOString().slice(0, 10)), ["2027-03-28", "2028-03-26", "2029-03-25"]);
});

test("täglich alle 2 Tage, 5-mal: RRULE und Auflösung", () => {
  const rr = patternedToRRule({ pattern: { type: "daily", interval: 2 }, range: { type: "numbered", numberOfOccurrences: 5, startDate: "2026-11-02" } }, berlin(2026, 11, 2));
  assert.equal(rr, "FREQ=DAILY;INTERVAL=2;COUNT=5");
  assert.equal(expand(rr, berlin(2026, 11, 2), 0, 0, Date.UTC(2030, 0, 1)).length, 5);
});

test("Auflösung behält Wandzeit über die Zeitumstellung (10:00 Berlin)", () => {
  const occ = expand("FREQ=WEEKLY;BYDAY=MO;COUNT=2", berlin(2026, 10, 19), 0, 0, Date.UTC(2027, 0, 1));
  assert.deepEqual(occ.map((ms) => new Date(ms).toISOString()), ["2026-10-19T08:00:00.000Z", "2026-10-26T09:00:00.000Z"]);
});

// ---------- iCal und Zeitzonen
test("iCal: Faltung, Maskierung und Rundlauf", () => {
  const long = "Sehr langer Betreff, mit Komma; Semikolon und Umlauten äöü ".repeat(3).trim();
  const src = `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:x\r\nSUMMARY:${long.replace(/,/g, "\\,").replace(/;/g, "\\;")}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
  const out = serialize(parse(src));
  assert.ok(out.split("\r\n").every((l) => Buffer.byteLength(l) <= 75));
  assert.equal(textVal(parse(out).comps[0], "SUMMARY"), long);
});

test("Zeitzonen: Windows <-> IANA und Prefer-Header", () => {
  assert.equal(toIana(BERLIN), "Europe/Berlin");
  assert.equal(toIana("UTC"), "UTC");
  assert.equal(toWindows("Europe/Berlin"), BERLIN);
  assert.equal(toWindows("UTC"), "UTC");
  assert.equal(preferredTz('outlook.timezone="Pacific Standard Time"').iana, "America/Los_Angeles");
  assert.equal(preferredTz(undefined).label, "UTC");
  assert.equal(wallToUtc({ y: 2026, mo: 7, d: 1, h: 12, mi: 0, s: 0 }, "Europe/Berlin"), Date.UTC(2026, 6, 1, 10));
});

// ---------- HTTP mit Attrappe
test("Termin anlegen; Prefer: outlook.timezone rechnet um", async () => {
  const { app } = await setup();
  const r = await app.inject({
    method: "POST", url: "/v1.0/me/events",
    payload: { subject: "Planung", start: { dateTime: "2026-11-02T10:00:00", timeZone: BERLIN }, end: { dateTime: "2026-11-02T11:00:00", timeZone: BERLIN }, location: { displayName: "Büro" } },
  });
  assert.equal(r.statusCode, 201, r.body);
  const ev = r.json();
  assert.equal(ev.start.dateTime, "2026-11-02T09:00:00.0000000");
  assert.equal(ev.start.timeZone, "UTC");
  assert.equal(ev.originalStartTimeZone, BERLIN);
  assert.equal(ev.type, "singleInstance");
  assert.equal(ev.isOrganizer, true);
  assert.equal(ev.location.displayName, "Büro");
  assert.ok(ev.iCalUId && ev.changeKey);
  const g = await app.inject({ method: "GET", url: `/v1.0/me/events/${ev.id}`, headers: PREFER });
  assert.equal(g.json().start.dateTime, "2026-11-02T10:00:00.0000000");
  assert.equal(g.json().start.timeZone, BERLIN);
  assert.equal(g.headers["preference-applied"], `outlook.timezone="${BERLIN}"`);
  const u = await app.inject({ method: "GET", url: `/v1.0/users/alex@wolke.example/events/${ev.id}` });
  assert.equal(u.statusCode, 200);
  await app.close();
});

test("ganztägiger Termin: VALUE=DATE und Mitternacht in der Wunschzone", async () => {
  const { app, fake } = await setup();
  const r = await app.inject({
    method: "POST", url: "/v1.0/me/calendar/events",
    payload: { subject: "Urlaub", isAllDay: true, start: { dateTime: "2026-11-10T00:00:00", timeZone: BERLIN }, end: { dateTime: "2026-11-11T00:00:00", timeZone: BERLIN } },
  });
  assert.equal(r.statusCode, 201, r.body);
  const obj = (await fake.listObjects("Calendar/personal"))[0];
  assert.match(obj.data, /DTSTART;VALUE=DATE:20261110/);
  const g = await app.inject({ method: "GET", url: `/v1.0/me/events/${r.json().id}`, headers: PREFER });
  assert.equal(g.json().isAllDay, true);
  assert.equal(g.json().start.dateTime, "2026-11-10T00:00:00.0000000");
  await app.close();
});

test("calendarView löst Serie auf, mit Ausnahme und gelöschtem Vorkommen", async () => {
  const { app } = await setup();
  const r = await app.inject({
    method: "POST", url: "/v1.0/me/events",
    payload: {
      subject: "Jour fixe", start: { dateTime: "2026-11-02T10:00:00", timeZone: BERLIN }, end: { dateTime: "2026-11-02T10:30:00", timeZone: BERLIN },
      recurrence: { pattern: { type: "weekly", interval: 1, daysOfWeek: ["monday", "wednesday"] }, range: { type: "endDate", startDate: "2026-11-02", endDate: "2026-11-18" } },
    },
  });
  assert.equal(r.statusCode, 201, r.body);
  const master = r.json();
  assert.equal(master.type, "seriesMaster");
  assert.equal(master.recurrence.pattern.type, "weekly");
  const view = "/v1.0/me/calendarView?startDateTime=2026-11-01T00:00:00Z&endDateTime=2026-11-30T00:00:00Z";
  let v = (await app.inject({ method: "GET", url: view, headers: PREFER })).json();
  assert.equal(v.value.length, 6);
  assert.deepEqual(v.value.map((e: { start: { dateTime: string } }) => e.start.dateTime.slice(0, 16)), [
    "2026-11-02T10:00", "2026-11-04T10:00", "2026-11-09T10:00", "2026-11-11T10:00", "2026-11-16T10:00", "2026-11-18T10:00",
  ]);
  assert.ok(v.value.every((e: { type: string; seriesMasterId: string }) => e.type === "occurrence" && e.seriesMasterId === master.id));
  const p = await app.inject({ method: "PATCH", url: `/v1.0/me/events/${v.value[1].id}`, payload: { subject: "Verschoben", start: { dateTime: "2026-11-04T14:00:00", timeZone: BERLIN }, end: { dateTime: "2026-11-04T15:00:00", timeZone: BERLIN } } });
  assert.equal(p.statusCode, 200, p.body);
  assert.equal(p.json().type, "exception");
  const d = await app.inject({ method: "DELETE", url: `/v1.0/me/events/${v.value[2].id}` });
  assert.equal(d.statusCode, 204);
  v = (await app.inject({ method: "GET", url: view, headers: PREFER })).json();
  assert.equal(v.value.length, 5);
  const ex = v.value.find((e: { type: string }) => e.type === "exception");
  assert.equal(ex.subject, "Verschoben");
  assert.equal(ex.start.dateTime, "2026-11-04T14:00:00.0000000");
  assert.ok(!v.value.some((e: { start: { dateTime: string } }) => e.start.dateTime.startsWith("2026-11-09")));
  const inst = (await app.inject({ method: "GET", url: `/v1.0/me/events/${master.id}/instances?startDateTime=2026-11-01T00:00:00Z&endDateTime=2026-11-30T00:00:00Z` })).json();
  assert.equal(inst.value.length, 5);
  const gm = (await app.inject({ method: "GET", url: `/v1.0/me/events/${master.id}` })).json();
  assert.equal(gm.type, "seriesMaster");
  await app.close();
});

test("accept setzt PARTSTAT=ACCEPTED; Organisator kann nicht antworten", async () => {
  const { app, fake } = await setup();
  const ics = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:test", "BEGIN:VEVENT", "UID:inv-1", "DTSTAMP:20261101T120000Z",
    "DTSTART:20261105T140000Z", "DTEND:20261105T150000Z", "SUMMARY:Einladung", "ORGANIZER;CN=Anna:mailto:anna@example.org",
    "ATTENDEE;CN=Alex;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alex@wolke.example",
    "ATTENDEE;CN=Raum;CUTYPE=RESOURCE;PARTSTAT=ACCEPTED:mailto:raum@example.org", "END:VEVENT", "END:VCALENDAR", "",
  ].join("\r\n");
  await fake.putObject("Calendar/personal", "inv-1.ics", ics);
  const id = objectId("Calendar/personal", "inv-1.ics");
  let g = (await app.inject({ method: "GET", url: `/v1.0/me/events/${id}` })).json();
  assert.equal(g.isOrganizer, false);
  assert.equal(g.organizer.emailAddress.address, "anna@example.org");
  assert.equal(g.responseStatus.response, "notResponded");
  assert.equal(g.attendees[1].type, "resource");
  const a = await app.inject({ method: "POST", url: `/v1.0/me/events/${id}/accept`, payload: { comment: "Gerne", sendResponse: true } });
  assert.equal(a.statusCode, 202, a.body);
  const data = (await fake.getObject("Calendar/personal", "inv-1.ics"))!.data.replace(/\r\n[ \t]/g, "");
  assert.match(data, /PARTSTAT=ACCEPTED[^\r\n]*:mailto:alex@wolke\.example/);
  assert.match(data, /COMMENT:Gerne/);
  g = (await app.inject({ method: "GET", url: `/v1.0/me/events/${id}` })).json();
  assert.equal(g.responseStatus.response, "accepted");
  const t = await app.inject({ method: "POST", url: `/v1.0/me/events/${id}/tentativelyAccept`, payload: {} });
  assert.equal(t.statusCode, 202);
  assert.match((await fake.getObject("Calendar/personal", "inv-1.ics"))!.data, /PARTSTAT=TENTATIVE/);
  const own = (await app.inject({ method: "POST", url: "/v1.0/me/events", payload: { subject: "Meins", start: { dateTime: "2026-11-06T10:00:00", timeZone: "UTC" }, end: { dateTime: "2026-11-06T11:00:00", timeZone: "UTC" }, attendees: [{ emailAddress: { address: "anna@example.org", name: "Anna" }, type: "required" }] } })).json();
  assert.equal(own.attendees[0].status.response, "notResponded");
  assert.equal(own.organizer.emailAddress.address, "alex@wolke.example");
  assert.equal((await app.inject({ method: "POST", url: `/v1.0/me/events/${own.id}/decline`, payload: {} })).statusCode, 400);
  const c = await app.inject({ method: "POST", url: `/v1.0/me/events/${own.id}/cancel`, payload: { comment: "Fällt aus" } });
  assert.equal(c.statusCode, 202);
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/me/events/${own.id}` })).json().isCancelled, true);
  await app.close();
});

test("Erinnerungen: VALARM, dismissReminder, snoozeReminder", async () => {
  const { app, fake } = await setup();
  const ev = (await app.inject({ method: "POST", url: "/v1.0/me/events", payload: { subject: "Arzt", isReminderOn: true, reminderMinutesBeforeStart: 30, start: { dateTime: "2026-11-06T10:00:00", timeZone: "UTC" }, end: { dateTime: "2026-11-06T11:00:00", timeZone: "UTC" } } })).json();
  assert.equal(ev.isReminderOn, true);
  assert.equal(ev.reminderMinutesBeforeStart, 30);
  const name = (await fake.listObjects("Calendar/personal"))[0].name;
  assert.match((await fake.getObject("Calendar/personal", name))!.data, /TRIGGER:-PT30M/);
  const s = await app.inject({ method: "POST", url: `/v1.0/me/events/${ev.id}/snoozeReminder`, payload: { newReminderTime: { dateTime: "2026-11-06T09:50:00", timeZone: "UTC" } } });
  assert.equal(s.statusCode, 200, s.body);
  assert.match((await fake.getObject("Calendar/personal", name))!.data, /RELATED-TO;RELTYPE=SNOOZE/);
  const d = await app.inject({ method: "POST", url: `/v1.0/me/events/${ev.id}/dismissReminder` });
  assert.equal(d.statusCode, 200);
  const data = (await fake.getObject("Calendar/personal", name))!.data;
  assert.match(data, /ACKNOWLEDGED:/);
  assert.doesNotMatch(data, /RELATED-TO/);
  const off = (await app.inject({ method: "PATCH", url: `/v1.0/me/events/${ev.id}`, payload: { isReminderOn: false } })).json();
  assert.equal(off.isReminderOn, false);
  await app.close();
});

test("getSchedule liefert availabilityView und scheduleItems", async () => {
  const { app, fake } = await setup();
  fake.busy["anna@example.org"] = [
    { start: Date.parse("2026-11-02T09:00:00Z"), end: Date.parse("2026-11-02T10:00:00Z"), status: "busy" },
    { start: Date.parse("2026-11-02T11:00:00Z"), end: Date.parse("2026-11-02T11:30:00Z"), status: "tentative" },
  ];
  const r = await app.inject({
    method: "POST", url: "/v1.0/me/calendar/getSchedule",
    payload: { schedules: ["anna@example.org", "bob@example.org"], startTime: { dateTime: "2026-11-02T08:00:00", timeZone: "UTC" }, endTime: { dateTime: "2026-11-02T12:00:00", timeZone: "UTC" }, availabilityViewInterval: 30 },
  });
  assert.equal(r.statusCode, 200, r.body);
  const v = r.json().value;
  assert.equal(v[0].scheduleId, "anna@example.org");
  assert.equal(v[0].availabilityView, "00220010");
  assert.equal(v[0].scheduleItems.length, 2);
  assert.equal(v[0].scheduleItems[0].status, "busy");
  assert.equal(v[0].scheduleItems[0].start.dateTime, "2026-11-02T09:00:00.0000000");
  assert.deepEqual(v[0].workingHours.daysOfWeek, ["monday", "tuesday", "wednesday", "thursday", "friday"]);
  assert.ok(v[1].error);
  await app.close();
});

test("findMeetingTimes findet die erste gemeinsame freie Stunde", async () => {
  const { app, fake } = await setup();
  fake.busy["alex@wolke.example"] = [{ start: Date.parse("2026-11-02T07:00:00Z"), end: Date.parse("2026-11-02T11:00:00Z"), status: "busy" }];
  fake.busy["anna@example.org"] = [{ start: Date.parse("2026-11-02T11:00:00Z"), end: Date.parse("2026-11-02T13:00:00Z"), status: "busy" }];
  const body = {
    attendees: [{ type: "required", emailAddress: { address: "anna@example.org" } }],
    timeConstraint: { activityDomain: "work", timeSlots: [{ start: { dateTime: "2026-11-02T08:00:00", timeZone: BERLIN }, end: { dateTime: "2026-11-02T18:00:00", timeZone: BERLIN } }] },
    meetingDuration: "PT1H", maxCandidates: 3,
  };
  const r = await app.inject({ method: "POST", url: "/v1.0/me/findMeetingTimes", headers: PREFER, payload: body });
  assert.equal(r.statusCode, 200, r.body);
  const s = r.json().meetingTimeSuggestions;
  assert.equal(r.json().emptySuggestionsReason, "");
  assert.equal(s.length, 3);
  assert.equal(s[0].meetingTimeSlot.start.dateTime, "2026-11-02T14:00:00.0000000");
  assert.equal(s[0].meetingTimeSlot.end.dateTime, "2026-11-02T15:00:00.0000000");
  assert.equal(s[0].attendeeAvailability[0].availability, "free");
  fake.busy["anna@example.org"].push({ start: Date.parse("2026-11-02T06:00:00Z"), end: Date.parse("2026-11-02T18:00:00Z"), status: "oof" });
  const n = (await app.inject({ method: "POST", url: "/v1.0/me/findMeetingTimes", headers: PREFER, payload: body })).json();
  assert.equal(n.meetingTimeSuggestions.length, 0);
  assert.equal(n.emptySuggestionsReason, "AttendeesUnavailable");
  await app.close();
});

test("Kalender: anlegen, umbenennen, Farbe, löschen; /me/calendar", async () => {
  const { app } = await setup();
  const d = (await app.inject({ method: "GET", url: "/v1.0/me/calendar" })).json();
  assert.equal(d.isDefaultCalendar, true);
  const c = await app.inject({ method: "POST", url: "/v1.0/me/calendars", payload: { name: "Verein", color: "lightGreen" } });
  assert.equal(c.statusCode, 201);
  assert.equal(c.json().color, "lightGreen");
  assert.equal(c.json().hexColor, "#b6d7a8");
  const p = await app.inject({ method: "PATCH", url: `/v1.0/me/calendars/${c.json().id}`, payload: { name: "Sportverein", color: "lightRed" } });
  assert.equal(p.json().name, "Sportverein");
  assert.equal(p.json().color, "lightRed");
  const l = (await app.inject({ method: "GET", url: "/v1.0/me/calendars" })).json();
  assert.equal(l.value.length, 2);
  const ev = await app.inject({ method: "POST", url: `/v1.0/me/calendars/${c.json().id}/events`, payload: { subject: "Training", start: { dateTime: "2026-11-03T18:00:00", timeZone: BERLIN }, end: { dateTime: "2026-11-03T19:30:00", timeZone: BERLIN } } });
  assert.equal(ev.statusCode, 201);
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/me/calendars/${c.json().id}/events` })).json().value.length, 1);
  assert.equal((await app.inject({ method: "GET", url: "/v1.0/me/events" })).json().value.length, 0);
  assert.equal((await app.inject({ method: "DELETE", url: `/v1.0/me/calendars/${d.id}` })).statusCode, 400);
  assert.equal((await app.inject({ method: "DELETE", url: `/v1.0/me/calendars/${c.json().id}` })).statusCode, 204);
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/me/calendars/${c.json().id}` })).statusCode, 404);
  await app.close();
});

test("events: $filter, $orderby, $top/$skip, $select", async () => {
  const { app } = await setup();
  for (const [s, d] of [["Alpha", "03"], ["Beta", "05"], ["Gamma", "07"]]) {
    await app.inject({ method: "POST", url: "/v1.0/me/events", payload: { subject: s, start: { dateTime: `2026-11-${d}T10:00:00`, timeZone: "UTC" }, end: { dateTime: `2026-11-${d}T11:00:00`, timeZone: "UTC" } } });
  }
  const f = encodeURIComponent("start/dateTime ge '2026-11-04T00:00:00Z'");
  const r = (await app.inject({ method: "GET", url: `/v1.0/me/events?$filter=${f}&$orderby=${encodeURIComponent("start/dateTime desc")}` })).json();
  assert.deepEqual(r.value.map((e: { subject: string }) => e.subject), ["Gamma", "Beta"]);
  const s = (await app.inject({ method: "GET", url: `/v1.0/me/events?$filter=${encodeURIComponent("subject eq 'Beta'")}` })).json();
  assert.equal(s.value.length, 1);
  const t = (await app.inject({ method: "GET", url: `/v1.0/me/events?$top=2&$orderby=subject&$select=subject` })).json();
  assert.equal(t.value.length, 2);
  assert.match(t["@odata.nextLink"], /(\$|%24)skip=2/);
  assert.deepEqual(Object.keys(t.value[0]).sort(), ["@odata.etag", "id", "subject"]);
  const t2 = (await app.inject({ method: "GET", url: `/v1.0/me/events?$top=2&$skip=2&$orderby=subject` })).json();
  assert.deepEqual(t2.value.map((e: { subject: string }) => e.subject), ["Gamma"]);
  assert.equal((await app.inject({ method: "GET", url: "/v1.0/me/events/kaputt" })).statusCode, 404);
  await app.close();
});

test("Delta: events/delta und calendarView/delta mit deltaToken", async () => {
  const { app } = await setup();
  const mk = async (s: string) => (await app.inject({ method: "POST", url: "/v1.0/me/events", payload: { subject: s, start: { dateTime: "2026-11-03T10:00:00", timeZone: "UTC" }, end: { dateTime: "2026-11-03T11:00:00", timeZone: "UTC" } } })).json();
  const a = await mk("A");
  await mk("B");
  const d1 = (await app.inject({ method: "GET", url: "/v1.0/me/events/delta" })).json();
  assert.equal(d1.value.length, 2);
  assert.ok(d1["@odata.deltaLink"]);
  await app.inject({ method: "DELETE", url: `/v1.0/me/events/${a.id}` });
  await mk("C");
  const link = new URL(d1["@odata.deltaLink"]);
  const d2 = (await app.inject({ method: "GET", url: link.pathname + link.search })).json();
  assert.equal(d2.value.length, 2);
  assert.ok(d2.value.some((e: { subject?: string }) => e.subject === "C"));
  const removed = d2.value.find((e: { "@removed"?: unknown }) => e["@removed"]);
  assert.equal(removed.id, a.id);
  const link2 = new URL(d2["@odata.deltaLink"]);
  assert.equal((await app.inject({ method: "GET", url: link2.pathname + link2.search })).json().value.length, 0);
  const v = (await app.inject({ method: "GET", url: "/v1.0/me/calendarView/delta?startDateTime=2026-11-01T00:00:00Z&endDateTime=2026-11-10T00:00:00Z" })).json();
  assert.equal(v.value.length, 2);
  await app.close();
});

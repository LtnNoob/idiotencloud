import { test } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.LOG_LEVEL = "silent";
const { toIana, toWindows, windowsZones, transitions, vtimezone, wallToUtc, offsetMs, ianaForVtimezone } = await import("../dav/tz.js");
const { expand, resolveCalendarTimezones } = await import("../dav/recurrence.js");
const { parse, serialize, val } = await import("../dav/ical.js");
const { parseCal, startOf, finishCal } = await import("../dav/event.js");

const iso = (ms: number) => new Date(ms).toISOString().replace(".000", "");
const expandWall = (rr: string, s: number, f: number, t: number) => expand(rr, { ms: s, tz: "UTC", allDay: false }, 0, f, t);

test("Windows-Zonen: alle bekannt, gültiges IANA, Rundlauf Windows -> IANA -> Windows", () => {
  const all = windowsZones();
  assert.ok(all.length >= 135, `nur ${all.length} Windows-Zonen`);
  for (const w of all) {
    const i = toIana(w);
    assert.doesNotThrow(() => new Intl.DateTimeFormat("en-US", { timeZone: i }), `${w} -> ${i} ungültig`);
    assert.equal(toWindows(i), w, `${w} -> ${i} -> ${toWindows(i)}`);
  }
  assert.equal(toIana("Pacific SA Standard Time"), "America/Santiago");
  assert.equal(toIana("New Zealand Standard Time"), "Pacific/Auckland");
  assert.equal(toIana("w. europe standard time"), "Europe/Berlin");
  assert.equal(toIana("Coordinated Universal Time"), "UTC");
  assert.equal(toIana("Etc/UTC"), "UTC");
  assert.equal(toWindows("Europe/Vienna"), "W. Europe Standard Time");
  assert.equal(toWindows("Australia/Melbourne"), "AUS Eastern Standard Time");
  assert.equal(toWindows("Europe/Lisbon"), "GMT Standard Time");
  assert.throws(() => toIana("Mars/Olympus"));
  // fremdes JSON: Nicht-Zeichenketten und geerbte Namen sind eine falsche Eingabe (400), kein Absturz und kein Fund
  for (const x of [5, {}, ["Europe/Berlin"], true, "constructor", "__proto__", "toString", "hasOwnProperty"])
    assert.throws(() => toIana(x as string), (e: { status?: number }) => e.status === 400, JSON.stringify(x));
});

test("Windows-Name für nicht gelistete IANA-Zonen über gleiche Umstellungen", () => {
  // America/Boa_Vista ist gelistet; Africa/Asmara (Alias) nicht – gleiche Regeln wie Nairobi
  assert.equal(toWindows("Africa/Asmara"), "E. Africa Standard Time");
  assert.equal(toWindows("Australia/Sydney"), "AUS Eastern Standard Time");
});

test("Umstellungen Südhalbkugel aus Intl (Sydney, Auckland, Santiago)", () => {
  const syd = transitions("Australia/Sydney", 2027);
  assert.deepEqual(syd.map((t) => [iso(t.at), t.from / 3600000, t.to / 3600000]), [
    ["2027-04-03T16:00:00Z", 11, 10], ["2027-10-02T16:00:00Z", 10, 11],
  ]);
  const akl = transitions("Pacific/Auckland", 2027);
  assert.deepEqual(akl.map((t) => [iso(t.at), t.to / 3600000]), [["2027-04-03T14:00:00Z", 12], ["2027-09-25T14:00:00Z", 13]]);
  const scl = transitions("America/Santiago", 2027);
  assert.equal(scl.length, 2);
  assert.deepEqual(scl.map((t) => t.to / 3600000), [-4, -3]);
});

const obs = (c: ReturnType<typeof parse>, name: string) => c.comps.find((x) => x.name === name)!;

test("VTIMEZONE Sydney: Sommerzeit im Oktober, Normalzeit im April (nicht US-/EU-Regeln)", () => {
  const v = vtimezone("Australia/Sydney", 2027)!;
  const d = obs(v, "DAYLIGHT"), s = obs(v, "STANDARD");
  assert.equal(val(d, "TZOFFSETFROM"), "+1000");
  assert.equal(val(d, "TZOFFSETTO"), "+1100");
  assert.equal(val(d, "RRULE"), "FREQ=YEARLY;BYMONTH=10;BYDAY=1SU");
  assert.equal(val(d, "DTSTART"), "19701004T020000");
  assert.equal(val(s, "TZOFFSETFROM"), "+1100");
  assert.equal(val(s, "TZOFFSETTO"), "+1000");
  assert.equal(val(s, "RRULE"), "FREQ=YEARLY;BYMONTH=4;BYDAY=1SU");
  assert.equal(val(s, "DTSTART"), "19700405T030000");
});

test("VTIMEZONE Europa, USA, Auckland, Japan", () => {
  const be = vtimezone("Europe/Berlin", 2026)!;
  assert.equal(val(obs(be, "DAYLIGHT"), "RRULE"), "FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU");
  assert.equal(val(obs(be, "DAYLIGHT"), "DTSTART"), "19700329T020000");
  assert.equal(val(obs(be, "STANDARD"), "RRULE"), "FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU");
  assert.equal(val(obs(be, "STANDARD"), "DTSTART"), "19701025T030000");
  const ny = vtimezone("America/New_York", 2026)!;
  assert.equal(val(obs(ny, "DAYLIGHT"), "RRULE"), "FREQ=YEARLY;BYMONTH=3;BYDAY=2SU");
  assert.equal(val(obs(ny, "STANDARD"), "RRULE"), "FREQ=YEARLY;BYMONTH=11;BYDAY=1SU");
  const akl = vtimezone("Pacific/Auckland", 2027)!;
  assert.equal(val(obs(akl, "DAYLIGHT"), "RRULE"), "FREQ=YEARLY;BYMONTH=9;BYDAY=-1SU");
  assert.equal(val(obs(akl, "STANDARD"), "RRULE"), "FREQ=YEARLY;BYMONTH=4;BYDAY=1SU");
  const tk = vtimezone("Asia/Tokyo")!;
  assert.equal(tk.comps.length, 1);
  assert.equal(val(tk.comps[0], "TZOFFSETTO"), "+0900");
  assert.equal(vtimezone("UTC"), undefined);
});

test("VTIMEZONE ohne Wochentagsregel (Santiago: Sonntag ab dem 2.) als Einzeltermine, deckt die Jahre ab", () => {
  const v = vtimezone("America/Santiago", 2027)!;
  const text = serialize(v);
  assert.match(text, /RDATE:/);
  // jeder Wechsel 2025–2039 steht als DTSTART/RDATE in Ortszeit (alter Versatz) drin
  for (let y = 2025; y <= 2039; y++) {
    for (const t of transitions("America/Santiago", y)) {
      const w = new Date(t.at + t.from).toISOString().replace(/[-:]/g, "").slice(0, 15);
      assert.ok(text.replace(/\r\n /g, "").includes(w), `Wechsel ${w} fehlt`);
    }
  }
});

test("Eigene VTIMEZONEs stimmen mit Intl überein (Rückweg über die Zuordnung)", () => {
  for (const [zone, win] of [["Australia/Sydney", "AUS Eastern Standard Time"], ["America/Santiago", "Pacific SA Standard Time"], ["Pacific/Auckland", "New Zealand Standard Time"], ["Europe/Berlin", "W. Europe Standard Time"], ["Australia/Lord_Howe", "Lord Howe Standard Time"], ["Pacific/Chatham", "Chatham Islands Standard Time"]] as const) {
    const v = vtimezone(zone)!;
    v.props = v.props.map((p) => (p.name === "TZID" ? { ...p, value: "Eigene Zone" } : p));
    const iana = ianaForVtimezone(v, expandWall);
    assert.ok(iana, `${zone}: keine Zuordnung`);
    assert.equal(toWindows(iana!), win, `${zone} -> ${iana}`);
  }
});

test("Outlook-TZID mit eigener VTIMEZONE wird Europe/Berlin; Zeiten stimmen", () => {
  const ics = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:Microsoft Exchange Server 2010",
    "BEGIN:VTIMEZONE", "TZID:(UTC+01:00) Amsterdam\\, Berlin\\, Bern\\, Rom\\, Stockholm\\, Wien",
    "BEGIN:STANDARD", "DTSTART:16010101T030000", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100", "RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=-1SU;BYMONTH=10", "END:STANDARD",
    "BEGIN:DAYLIGHT", "DTSTART:16010101T020000", "TZOFFSETFROM:+0100", "TZOFFSETTO:+0200", "RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=-1SU;BYMONTH=3", "END:DAYLIGHT",
    "END:VTIMEZONE",
    "BEGIN:VEVENT", "UID:o1", "DTSTAMP:20261101T000000Z",
    'DTSTART;TZID="(UTC+01:00) Amsterdam, Berlin, Bern, Rom, Stockholm, Wien":20270701T100000',
    'DTEND;TZID="(UTC+01:00) Amsterdam, Berlin, Bern, Rom, Stockholm, Wien":20270701T110000',
    "SUMMARY:Outlook", "END:VEVENT", "END:VCALENDAR", "",
  ].join("\r\n");
  const pc = parseCal(ics);
  const s = startOf(pc.master!);
  assert.equal(s.tz, "Europe/Berlin");
  assert.equal(iso(s.ms), "2027-07-01T08:00:00Z");
  const out = finishCal(pc.cal);
  assert.match(out, /DTSTART;TZID=Europe\/Berlin:20270701T100000/);
  assert.equal(parse(out).comps.filter((c) => c.name === "VTIMEZONE").length, 1);
  void resolveCalendarTimezones;
});

test("Wandzeit -> UTC nach RFC 5545: doppelte Zeit = erstes Vorkommen, Lücke = Versatz davor", () => {
  // Berlin, Ende Sommerzeit 31.10.2027: 02:30 gibt es zweimal -> 02:30 MESZ = 00:30Z
  assert.equal(iso(wallToUtc({ y: 2027, mo: 10, d: 31, h: 2, mi: 30, s: 0 }, "Europe/Berlin")), "2027-10-31T00:30:00Z");
  // Berlin, Beginn Sommerzeit 28.03.2027: 02:30 fällt aus -> wie 03:30 MESZ = 01:30Z
  assert.equal(iso(wallToUtc({ y: 2027, mo: 3, d: 28, h: 2, mi: 30, s: 0 }, "Europe/Berlin")), "2027-03-28T01:30:00Z");
  // Sydney, Ende Sommerzeit 04.04.2027: 02:30 zweimal -> 02:30 AEDT = 15:30Z am Vortag
  assert.equal(iso(wallToUtc({ y: 2027, mo: 4, d: 4, h: 2, mi: 30, s: 0 }, "Australia/Sydney")), "2027-04-03T15:30:00Z");
  // Sydney, Beginn Sommerzeit 03.10.2027: 02:30 fällt aus -> 16:30Z am Vortag (= 03:30 AEDT)
  assert.equal(iso(wallToUtc({ y: 2027, mo: 10, d: 3, h: 2, mi: 30, s: 0 }, "Australia/Sydney")), "2027-10-02T16:30:00Z");
  // Santiago: Umstellung um Mitternacht
  assert.equal(offsetMs(Date.UTC(2027, 3, 4, 2, 59), "America/Santiago") / 3600000, -3);
  assert.equal(offsetMs(Date.UTC(2027, 3, 4, 3, 1), "America/Santiago") / 3600000, -4);
});

test("Serienberechnung über den Jahreswechsel der Südhalbkugel behält die Wandzeit", () => {
  // täglich 09:00 Sydney vom 01.04. bis 06.04.2027 (Ende Sommerzeit am 04.04.)
  const start = { ms: wallToUtc({ y: 2027, mo: 4, d: 1, h: 9, mi: 0, s: 0 }, "Australia/Sydney"), tz: "Australia/Sydney", allDay: false };
  const occ = expand("FREQ=DAILY;COUNT=6", start, 3600000, 0, Date.UTC(2028, 0, 1)).map(iso);
  assert.deepEqual(occ, ["2027-03-31T22:00:00Z", "2027-04-01T22:00:00Z", "2027-04-02T22:00:00Z", "2027-04-03T23:00:00Z", "2027-04-04T23:00:00Z", "2027-04-05T23:00:00Z"]);
  // wöchentlich Mi 18:00 Auckland über den Beginn der Sommerzeit (27.09.2026)
  const a = { ms: wallToUtc({ y: 2026, mo: 9, d: 23, h: 18, mi: 0, s: 0 }, "Pacific/Auckland"), tz: "Pacific/Auckland", allDay: false };
  assert.deepEqual(expand("FREQ=WEEKLY;COUNT=2", a, 0, 0, Date.UTC(2027, 0, 1)).map(iso), ["2026-09-23T06:00:00Z", "2026-09-30T05:00:00Z"]);
  // Silvester-Serie in Santiago (Sommerzeit) bleibt 23:00 Ortszeit
  const s = { ms: wallToUtc({ y: 2026, mo: 12, d: 31, h: 23, mi: 0, s: 0 }, "America/Santiago"), tz: "America/Santiago", allDay: false };
  assert.deepEqual(expand("FREQ=YEARLY;COUNT=2", s, 0, 0, Date.UTC(2029, 0, 1)).map(iso), ["2027-01-01T02:00:00Z", "2028-01-01T02:00:00Z"]);
});

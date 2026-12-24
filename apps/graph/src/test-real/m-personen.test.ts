// Echt: /me/people (gesendete Mails, Termine, Kontakte) und Terminvorschläge (findMeetingTimes) für graph-test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ME, api, why } from "./helpers.js";

test("echt: /me/people liefert relevante Personen ohne einen selbst, mit Quellen", async () => {
  const r = await api("GET", "/v1.0/me/people?$top=25");
  assert.equal(r.status, 200, why(r));
  const v = r.json.value as { userPrincipalName: string; scoredEmailAddresses: { relevanceScore: number }[]; "@idiotencloud.sources": string[] }[];
  assert.ok(Array.isArray(v));
  assert.ok(!v.some((p) => p.userPrincipalName === ME), "nicht man selbst");
  for (const p of v) assert.ok(p["@idiotencloud.sources"].length > 0 && typeof p.scoredEmailAddresses[0].relevanceScore === "number");
  for (let i = 1; i < v.length; i++) assert.ok(v[i - 1].scoredEmailAddresses[0].relevanceScore >= v[i].scoredEmailAddresses[0].relevanceScore, "absteigend nach Relevanz");
});

test("echt: findMeetingTimes schlägt freie Zeiten in der Arbeitszeit vor (nur graph-test)", async () => {
  // ein Werktag in mindestens einer Woche (Arbeitszeit Mo–Fr)
  let t = Date.now() + 7 * 86_400_000;
  while ([0, 6].includes(new Date(t).getUTCDay())) t += 86_400_000;
  const d = new Date(t).toISOString().slice(0, 10);
  const r = await api("POST", "/v1.0/me/findMeetingTimes", {
    headers: { prefer: 'outlook.timezone="W. Europe Standard Time"' },
    body: {
      attendees: [],
      timeConstraint: { activityDomain: "work", timeSlots: [{ start: { dateTime: `${d}T00:00:00`, timeZone: "W. Europe Standard Time" }, end: { dateTime: `${d}T23:59:00`, timeZone: "W. Europe Standard Time" } }] },
      meetingDuration: "PT30M",
      maxCandidates: 3,
    },
  });
  assert.equal(r.status, 200, why(r));
  const s = r.json.meetingTimeSuggestions as { meetingTimeSlot: { start: { dateTime: string } } }[];
  assert.ok(s.length > 0, "keine Vorschläge");
  for (const x of s) {
    const h = Number(x.meetingTimeSlot.start.dateTime.slice(11, 13));
    assert.ok(h >= 8 && h < 18, `außerhalb der Arbeitszeit: ${x.meetingTimeSlot.start.dateTime}`);
  }
});

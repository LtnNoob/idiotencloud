import { test } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.LOG_LEVEL = "silent";
const { buildApp } = await import("../app.js");
const { useFake } = await import("../dav/testkit.js");
const { FakeDavBackend } = await import("../dav/fake.js");
const { graphTask } = await import("../dav/todo.js");
const { parseCal } = await import("../dav/event.js");

const BERLIN = "W. Europe Standard Time";

test("VTODO -> todoTask", () => {
  const ics = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VTODO", "UID:t1", "CREATED:20261101T080000Z", "LAST-MODIFIED:20261101T090000Z",
    "SUMMARY:Steuer", "DESCRIPTION:Belege\\, Quittungen", "PRIORITY:1", "STATUS:IN-PROCESS", "DUE;TZID=Europe/Berlin:20261115T170000",
    "CATEGORIES:Büro", "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER;VALUE=DATE-TIME:20261115T080000Z", "END:VALARM", "END:VTODO", "END:VCALENDAR",
  ].join("\r\n");
  const t = graphTask(parseCal(ics, "VTODO").master!, { path: "Calendar/personal", obj: { name: "t1.ics", etag: '"3"', data: ics }, tz: { label: BERLIN, iana: "Europe/Berlin" } });
  assert.equal(t.title, "Steuer");
  assert.equal(t.body.content, "Belege, Quittungen");
  assert.equal(t.importance, "high");
  assert.equal(t.status, "inProgress");
  assert.deepEqual(t.dueDateTime, { dateTime: "2026-11-15T17:00:00.0000000", timeZone: BERLIN });
  assert.equal(t.isReminderOn, true);
  assert.equal(t.reminderDateTime!.dateTime, "2026-11-15T09:00:00.0000000");
  assert.equal(t.createdDateTime, "2026-11-01T08:00:00Z");
  assert.deepEqual(t.categories, ["Büro"]);
});

test("todoTask -> VTODO über /me/todo: anlegen, erledigen, löschen", async () => {
  const fake = useFake(new FakeDavBackend());
  const app = await buildApp();
  const lists = (await app.inject({ method: "GET", url: "/v1.0/me/todo/lists" })).json();
  assert.equal(lists.value.length, 1);
  assert.equal(lists.value[0].wellknownListName, "defaultList");
  const lid = lists.value[0].id;
  const r = await app.inject({
    method: "POST", url: `/v1.0/me/todo/lists/${lid}/tasks`,
    payload: { title: "Müll rausbringen", importance: "high", dueDateTime: { dateTime: "2026-11-05T18:00:00", timeZone: BERLIN }, reminderDateTime: { dateTime: "2026-11-05T17:00:00", timeZone: BERLIN }, body: { content: "gelbe Tonne", contentType: "text" } },
  });
  assert.equal(r.statusCode, 201, r.body);
  const t = r.json();
  assert.equal(t.status, "notStarted");
  assert.equal(t.isReminderOn, true);
  let data = (await fake.listObjects("Calendar/personal"))[0].data;
  assert.match(data, /BEGIN:VTODO/);
  assert.match(data, /DUE;TZID=Europe\/Berlin:20261105T180000/);
  assert.match(data, /PRIORITY:1/);
  assert.match(data, /TRIGGER;VALUE=DATE-TIME:20261105T160000Z/);
  const p = await app.inject({ method: "PATCH", url: `/v1.0/me/todo/lists/${lid}/tasks/${t.id}`, payload: { status: "completed" } });
  assert.equal(p.statusCode, 200, p.body);
  assert.equal(p.json().status, "completed");
  assert.ok(p.json().completedDateTime);
  data = (await fake.listObjects("Calendar/personal"))[0].data;
  assert.match(data, /STATUS:COMPLETED/);
  assert.match(data, /COMPLETED:\d{8}T\d{6}Z/);
  // Aufgaben erscheinen nicht als Termine
  assert.equal((await app.inject({ method: "GET", url: "/v1.0/me/events" })).json().value.length, 0);
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/me/todo/lists/${lid}/tasks` })).json().value.length, 1);
  assert.equal((await app.inject({ method: "DELETE", url: `/v1.0/me/todo/lists/${lid}/tasks/${t.id}` })).statusCode, 204);
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/me/todo/lists/${lid}/tasks/${t.id}` })).statusCode, 404);
  await app.close();
});

test("Status waitingOnOthers/deferred verlustfrei im VTODO (X-IDIOTENCLOUD-STATUS neben passendem STATUS), fremde Änderung gewinnt", async () => {
  const fake = useFake(new FakeDavBackend());
  const app = await buildApp();
  const lid = (await app.inject({ method: "GET", url: "/v1.0/me/todo/lists" })).json().value[0].id;
  const t = (await app.inject({ method: "POST", url: `/v1.0/me/todo/lists/${lid}/tasks`, payload: { title: "Freigabe", status: "waitingOnOthers" } })).json();
  assert.equal(t.status, "waitingOnOthers");
  let data = (await fake.listObjects("Calendar/personal"))[0].data;
  assert.match(data, /STATUS:IN-PROCESS/, "andere Programme sehen: in Arbeit");
  assert.match(data, /X-IDIOTENCLOUD-STATUS:waitingOnOthers/);
  const d = await app.inject({ method: "PATCH", url: `/v1.0/me/todo/lists/${lid}/tasks/${t.id}`, payload: { status: "deferred" } });
  assert.equal(d.json().status, "deferred");
  data = (await fake.listObjects("Calendar/personal"))[0].data;
  assert.match(data, /STATUS:NEEDS-ACTION/, "zurückgestellt bleibt für andere offen (nicht CANCELLED)");
  assert.match(data, /X-IDIOTENCLOUD-STATUS:deferred/);
  // ein anderes Programm hakt die Aufgabe ab und lässt die X-Eigenschaft stehen: dessen Status gilt
  const obj = (await fake.listObjects("Calendar/personal"))[0];
  await fake.putObject("Calendar/personal", obj.name, obj.data.replace("STATUS:NEEDS-ACTION", "STATUS:COMPLETED"));
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/me/todo/lists/${lid}/tasks/${t.id}` })).json().status, "completed");
  // zurück auf einen iCal-Status: X-Eigenschaft verschwindet
  await app.inject({ method: "PATCH", url: `/v1.0/me/todo/lists/${lid}/tasks/${t.id}`, payload: { status: "inProgress" } });
  data = (await fake.listObjects("Calendar/personal"))[0].data;
  assert.doesNotMatch(data, /X-IDIOTENCLOUD-STATUS/);
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/me/todo/lists/${lid}/tasks/${t.id}` })).json().status, "inProgress");
  // ältere Einträge mit CANCELLED lesen sich weiter als deferred; unbekannter Status 400
  const o2 = (await fake.listObjects("Calendar/personal"))[0];
  await fake.putObject("Calendar/personal", o2.name, o2.data.replace("STATUS:IN-PROCESS", "STATUS:CANCELLED"));
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/me/todo/lists/${lid}/tasks/${t.id}` })).json().status, "deferred");
  assert.equal((await app.inject({ method: "PATCH", url: `/v1.0/me/todo/lists/${lid}/tasks/${t.id}`, payload: { status: "irgendwann" } })).statusCode, 400);
  await app.close();
});

test("todo-Listen anlegen/ändern/löschen und tasks/delta", async () => {
  useFake(new FakeDavBackend());
  const app = await buildApp();
  const l = await app.inject({ method: "POST", url: "/v1.0/me/todo/lists", payload: { displayName: "Einkauf" } });
  assert.equal(l.statusCode, 201);
  const lid = l.json().id;
  assert.equal(l.json().wellknownListName, "none");
  assert.equal((await app.inject({ method: "PATCH", url: `/v1.0/me/todo/lists/${lid}`, payload: { displayName: "Wocheneinkauf" } })).json().displayName, "Wocheneinkauf");
  const a = (await app.inject({ method: "POST", url: `/v1.0/me/todo/lists/${lid}/tasks`, payload: { title: "Milch" } })).json();
  const d1 = (await app.inject({ method: "GET", url: `/v1.0/me/todo/lists/${lid}/tasks/delta` })).json();
  assert.equal(d1.value.length, 1);
  await app.inject({ method: "PATCH", url: `/v1.0/me/todo/lists/${lid}/tasks/${a.id}`, payload: { title: "Hafermilch" } });
  const b = (await app.inject({ method: "POST", url: `/v1.0/me/todo/lists/${lid}/tasks`, payload: { title: "Brot" } })).json();
  await app.inject({ method: "DELETE", url: `/v1.0/me/todo/lists/${lid}/tasks/${b.id}` });
  const u = new URL(d1["@odata.deltaLink"]);
  const d2 = (await app.inject({ method: "GET", url: u.pathname + u.search })).json();
  assert.equal(d2.value.length, 2, JSON.stringify(d2));
  assert.ok(d2.value.some((x: { title?: string }) => x.title === "Hafermilch"));
  assert.ok(d2.value.some((x: { id: string; "@removed"?: unknown }) => x["@removed"] && x.id === b.id));
  assert.equal((await app.inject({ method: "DELETE", url: `/v1.0/me/todo/lists/${lid}` })).statusCode, 204);
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/me/todo/lists/${lid}` })).statusCode, 404);
  await app.close();
});

// Echt: Termin, Kontakt, Aufgabe anlegen/lesen/löschen (SOGo über CalDAV/CardDAV mit dem App-Passwort der Graph).
import { test } from "node:test";
import assert from "node:assert/strict";
import { TAG, api, why } from "./helpers.js";

const day = (d: number, h: number) => {
  const t = new Date(Date.now() + d * 86400_000);
  return `${t.toISOString().slice(0, 10)}T${String(h).padStart(2, "0")}:00:00`;
};

test("echt: Termin anlegen, lesen, in calendarView finden, löschen", async () => {
  const c = await api("POST", "/v1.0/me/events", {
    body: { subject: `${TAG} Termin`, start: { dateTime: day(3, 10), timeZone: "Europe/Berlin" }, end: { dateTime: day(3, 11), timeZone: "Europe/Berlin" }, body: { contentType: "text", content: "Echt-Test" } },
  });
  assert.equal(c.status, 201, why(c));
  const id = c.json.id as string;
  try {
    const g = await api("GET", `/v1.0/me/events/${id}`);
    assert.equal(g.status, 200, why(g));
    assert.equal(g.json.subject, `${TAG} Termin`);
    const v = await api("GET", `/v1.0/me/calendarView?startDateTime=${day(3, 0)}Z&endDateTime=${day(4, 0)}Z`);
    assert.equal(v.status, 200, why(v));
    assert.ok((v.json.value as { subject: string }[]).some((e) => e.subject === `${TAG} Termin`), "calendarView");
    const l = await api("GET", "/v1.0/me/events?$top=200");
    assert.equal(l.status, 200, why(l));
    assert.ok((l.json.value as { subject: string }[]).some((e) => e.subject === `${TAG} Termin`), "events-Liste");
  } finally {
    const d = await api("DELETE", `/v1.0/me/events/${id}`);
    assert.equal(d.status, 204, why(d));
  }
  assert.equal((await api("GET", `/v1.0/me/events/${id}`)).status, 404);
});

test("echt: Kontakt anlegen, lesen, löschen", async () => {
  const c = await api("POST", "/v1.0/me/contacts", {
    body: { givenName: "Echt", surname: TAG, emailAddresses: [{ address: "echt-test@example.invalid", name: "Echt Test" }] },
  });
  assert.equal(c.status, 201, why(c));
  const id = c.json.id as string;
  try {
    const g = await api("GET", `/v1.0/me/contacts/${id}`);
    assert.equal(g.status, 200, why(g));
    assert.equal(g.json.surname, TAG);
    const l = await api("GET", "/v1.0/me/contacts?$top=200");
    assert.equal(l.status, 200, why(l));
    assert.ok((l.json.value as { surname: string }[]).some((x) => x.surname === TAG), "contacts-Liste");
  } finally {
    const d = await api("DELETE", `/v1.0/me/contacts/${id}`);
    assert.equal(d.status, 204, why(d));
  }
});

test("echt: Aufgabe anlegen, lesen, löschen", async () => {
  const lists = await api("GET", "/v1.0/me/todo/lists");
  assert.equal(lists.status, 200, why(lists));
  let listId = (lists.json.value as { id: string }[])[0]?.id;
  let own = false;
  if (!listId) {
    const nl = await api("POST", "/v1.0/me/todo/lists", { body: { displayName: `${TAG} Liste` } });
    assert.equal(nl.status, 201, why(nl));
    listId = nl.json.id;
    own = true;
  }
  try {
    const c = await api("POST", `/v1.0/me/todo/lists/${listId}/tasks`, { body: { title: `${TAG} Aufgabe`, importance: "high" } });
    assert.equal(c.status, 201, why(c));
    const tid = c.json.id as string;
    try {
      const g = await api("GET", `/v1.0/me/todo/lists/${listId}/tasks/${tid}`);
      assert.equal(g.status, 200, why(g));
      assert.equal(g.json.title, `${TAG} Aufgabe`);
      const l = await api("GET", `/v1.0/me/todo/lists/${listId}/tasks`);
      assert.equal(l.status, 200, why(l));
      assert.ok((l.json.value as { title: string }[]).some((x) => x.title === `${TAG} Aufgabe`), "tasks-Liste");
    } finally {
      const d = await api("DELETE", `/v1.0/me/todo/lists/${listId}/tasks/${tid}`);
      assert.equal(d.status, 204, why(d));
    }
  } finally {
    if (own) await api("DELETE", `/v1.0/me/todo/lists/${listId}`);
  }
});

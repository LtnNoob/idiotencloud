// Echt-Test Kontakte (CardDAV) und Aufgaben (VTODO) gegen SOGo 5.12 (Testpostfach graph-test@).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { name, realApp, realBackend, removeLeftovers, skip, sleep } from "./dav-env.js";

const { parseObjectId } = await import("../dav/ids.js");
const BERLIN = "W. Europe Standard Time";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

let app: Awaited<ReturnType<typeof realApp>>;
const b = realBackend();
const cleanup: string[] = [];

before(async () => {
  if (skip) return;
  await removeLeftovers();
  app = await realApp();
});
after(async () => {
  if (skip) return;
  for (const p of cleanup) await b.deleteCollection(p).catch(() => undefined);
  await removeLeftovers();
  await app?.close();
});

const inj = async (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
  const r = await app.inject({ method: method as "GET", url, payload: payload as object, headers });
  return { status: r.statusCode, json: () => r.json(), body: r.body, raw: r.rawPayload, headers: r.headers };
};
const raw = async (id: string) => {
  const { path, name: n } = parseObjectId(id);
  return (await b.getObject(path, n))!;
};

// ---------------------------------------------------------------- Kontakte
let folderId = "";

test("Kontaktordner: Standard vorhanden, GAL ausgeblendet, anlegen und umbenennen", { skip }, async () => {
  const l = (await inj("GET", "/v1.0/me/contactFolders")).json();
  assert.ok(l.value.some((f: { wellKnownName: string }) => f.wellKnownName === "contacts"), JSON.stringify(l.value));
  assert.ok(!l.value.some((f: { displayName: string }) => /^GAL /.test(f.displayName)), "globales Adressbuch darf kein Kontaktordner sein");
  const f = await inj("POST", "/v1.0/me/contactFolders", { displayName: name("kontakte") });
  assert.equal(f.status, 201, f.body);
  folderId = f.json().id;
  cleanup.push(Buffer.from(folderId, "base64url").toString());
  const p = await inj("PATCH", `/v1.0/me/contactFolders/${folderId}`, { displayName: name("kontakte2") });
  assert.equal(p.status, 200, p.body);
  assert.match(p.json().displayName, /^graphtest-kontakte2/);
});

test("Kontakt (vCard 3) anlegen, lesen, ändern – Felder überstehen SOGo", { skip }, async () => {
  const r = await inj("POST", `/v1.0/me/contactFolders/${folderId}/contacts`, {
    givenName: "Clara", surname: "Schmidt", middleName: "Maria", displayName: "graphtest-Clara Schmidt",
    emailAddresses: [{ name: "Clara", address: "clara@example.org" }, { address: "c.schmidt@example.org" }],
    businessPhones: ["+49 40 111"], homePhones: ["+49 40 222"], mobilePhone: "+49 171 333",
    companyName: "Werft AG", department: "Bau", jobTitle: "Ingenieurin", birthday: "1988-02-29T00:00:00Z",
    homeAddress: { street: "Kai 3", city: "Hamburg", postalCode: "20457", countryOrRegion: "Deutschland" },
    businessAddress: { street: "Allee 2, Haus B", city: "München", state: "BY", postalCode: "80331", countryOrRegion: "Deutschland" },
    personalNotes: "Notiz; mit Semikolon\nund Zeile", categories: ["Arbeit", "VIP"], businessHomePage: "https://example.org",
  });
  assert.equal(r.status, 201, r.body);
  const id = r.json().id;
  const g = (await inj("GET", `/v1.0/me/contacts/${id}`)).json();
  assert.equal(g.displayName, "graphtest-Clara Schmidt");
  assert.equal(g.givenName, "Clara");
  assert.equal(g.surname, "Schmidt");
  assert.equal(g.middleName, "Maria");
  assert.deepEqual(g.emailAddresses.map((e: { address: string }) => e.address), ["clara@example.org", "c.schmidt@example.org"]);
  assert.deepEqual(g.businessPhones, ["+49 40 111"]);
  assert.deepEqual(g.homePhones, ["+49 40 222"]);
  assert.equal(g.mobilePhone, "+49 171 333");
  assert.equal(g.companyName, "Werft AG");
  assert.equal(g.department, "Bau");
  assert.equal(g.jobTitle, "Ingenieurin");
  assert.equal(g.birthday, "1988-02-29T00:00:00Z");
  assert.deepEqual(g.homeAddress, { street: "Kai 3", city: "Hamburg", postalCode: "20457", countryOrRegion: "Deutschland" });
  assert.equal(g.businessAddress.street, "Allee 2, Haus B");
  assert.equal(g.personalNotes, "Notiz; mit Semikolon\nund Zeile");
  assert.deepEqual(g.categories, ["Arbeit", "VIP"]);
  assert.equal(g.businessHomePage, "https://example.org");
  assert.equal(g.parentFolderId, folderId);
  const p = await inj("PATCH", `/v1.0/me/contacts/${id}`, { jobTitle: "Leiterin", mobilePhone: null });
  assert.equal(p.status, 200, p.body);
  assert.equal(p.json().jobTitle, "Leiterin");
  assert.equal(p.json().mobilePhone, null);
  assert.deepEqual(p.json().businessPhones, ["+49 40 111"]);
  const f = (await inj("GET", `/v1.0/me/contactFolders/${folderId}/contacts?$filter=${encodeURIComponent("startswith(displayName,'graphtest-Cla')")}`)).json();
  assert.equal(f.value.length, 1);
});

test("Suche (search/query, entityType person) findet persönliche Kontakte", { skip }, async () => {
  const r = await inj("POST", "/v1.0/search/query", { requests: [{ entityTypes: ["person"], query: { queryString: "graphtest-Clara werft" } }] });
  assert.equal(r.status, 200, r.body);
  const c = r.json().value[0].hitsContainers[0];
  assert.equal(c.total, 1, JSON.stringify(c));
  assert.equal(c.hits[0].resource.scoredEmailAddresses[0].address, "clara@example.org");
});

test("Kontakt (vCard 4 von fremdem Programm) lesen und über die Graph ändern", { skip }, async () => {
  const path = Buffer.from(folderId, "base64url").toString();
  const uid = `graphtest-v4-${Date.now()}`;
  const v4 = [
    "BEGIN:VCARD", "VERSION:4.0", `UID:${uid}`, "FN:graphtest-Bob Mustermann", "N:Mustermann;Bob;;;", "KIND:individual",
    "TEL;TYPE=\"cell,voice\";VALUE=uri:tel:+491701234", "TEL;TYPE=work;VALUE=uri:tel:+49301234", "EMAIL;TYPE=work:bob@example.org",
    "BDAY:19851224", "ADR;TYPE=home:;;Weg 1;Köln;;50667;Deutschland", "END:VCARD", "",
  ].join("\r\n");
  await b.putObject(path, `${uid}.vcf`, v4, null);
  const { objectId } = await import("../dav/ids.js");
  const id = objectId(path, `${uid}.vcf`);
  const g = (await inj("GET", `/v1.0/me/contacts/${id}`)).json();
  assert.equal(g.displayName, "graphtest-Bob Mustermann");
  assert.equal(g.mobilePhone, "+491701234");
  assert.deepEqual(g.businessPhones, ["+49301234"]);
  assert.equal(g.birthday, "1985-12-24T00:00:00Z");
  assert.equal(g.homeAddress.city, "Köln");
  assert.deepEqual(g.emailAddresses.map((e: { address: string }) => e.address), ["bob@example.org"]);
  const p = await inj("PATCH", `/v1.0/me/contacts/${id}`, { jobTitle: "Tester" });
  assert.equal(p.status, 200, p.body);
  assert.equal(p.json().mobilePhone, "+491701234");
  // SOGo speichert jede vCard als VERSION:3.0 (Eigenschaften im 4.0-Stil bleiben) – Lesen muss beides können
  const after = (await raw(id)).data;
  assert.match(after, /VERSION:[34]\.0/);
  assert.match(after, /TITLE:Tester/);
  assert.equal((await inj("GET", `/v1.0/me/contacts/${id}`)).json().businessPhones[0], "+49301234");
});

test("Kontaktfoto: hochladen, lesen, Metadaten, löschen", { skip }, async () => {
  const c = (await inj("POST", `/v1.0/me/contactFolders/${folderId}/contacts`, { displayName: "graphtest-Foto" })).json();
  const put = await inj("PUT", `/v1.0/me/contacts/${c.id}/photo/$value`, PNG, { "content-type": "image/png" });
  assert.equal(put.status, 200, put.body);
  // SOGo ordnet die Parameter um (PHOTO;TYPE=PNG;ENCODING=b)
  assert.match((await raw(c.id)).data.replace(/\r\n /g, ""), /PHOTO;(?=[^:]*ENCODING=b)(?=[^:]*TYPE=PNG)[^:]*:iVBOR/);
  const g = await inj("GET", `/v1.0/me/contacts/${c.id}/photo/$value`);
  assert.equal(g.status, 200);
  assert.deepEqual(g.raw, PNG);
  const m = (await inj("GET", `/v1.0/me/contacts/${c.id}/photo`)).json();
  assert.equal(m.width, 1);
  assert.equal((await inj("DELETE", `/v1.0/me/contacts/${c.id}/photo/$value`)).status, 204);
  assert.equal((await inj("GET", `/v1.0/me/contacts/${c.id}/photo/$value`)).status, 404);
});

test("contacts/delta und Löschen; Ordner löschen", { skip }, async () => {
  const d0 = (await inj("GET", `/v1.0/me/contactFolders/${folderId}/contacts/delta`)).json();
  assert.ok(d0.value.length >= 3, `nur ${d0.value.length}`);
  await sleep(1100);
  const n = (await inj("POST", `/v1.0/me/contactFolders/${folderId}/contacts`, { displayName: "graphtest-Neu" })).json();
  const del = d0.value.find((x: { displayName: string }) => x.displayName === "graphtest-Foto");
  assert.equal((await inj("DELETE", `/v1.0/me/contacts/${del.id}`)).status, 204);
  const u = new URL(d0["@odata.deltaLink"]);
  const d1 = (await inj("GET", u.pathname + u.search)).json();
  assert.ok(d1.value.some((x: { id: string }) => x.id === n.id), "neuer Kontakt fehlt im Delta");
  assert.ok(d1.value.some((x: { id: string; "@removed"?: unknown }) => x["@removed"] && x.id === del.id), "gelöschter Kontakt fehlt im Delta");
  assert.equal((await inj("DELETE", `/v1.0/me/contactFolders/${folderId}`)).status, 204);
  assert.equal((await inj("GET", `/v1.0/me/contactFolders/${folderId}`)).status, 404);
  cleanup.length = 0;
});

// ---------------------------------------------------------------- Aufgaben
let listId = "";

test("Aufgabenlisten: Standard, anlegen (todo-Pfad), nicht unter Kalendern", { skip }, async () => {
  const l = (await inj("GET", "/v1.0/me/todo/lists")).json();
  assert.ok(l.value.some((x: { wellknownListName: string }) => x.wellknownListName === "defaultList"));
  const c = await inj("POST", "/v1.0/me/todo/lists", { displayName: name("aufgaben") });
  assert.equal(c.status, 201, c.body);
  listId = c.json().id;
  const path = Buffer.from(listId, "base64url").toString();
  cleanup.push(path);
  assert.match(path, /^Calendar\/todo-/);
  assert.ok(!(await inj("GET", "/v1.0/me/calendars")).json().value.some((x: { id: string }) => x.id === listId), "Aufgabenliste erscheint als Kalender");
  assert.ok((await inj("GET", "/v1.0/me/todo/lists")).json().value.some((x: { id: string }) => x.id === listId));
  const p = await inj("PATCH", `/v1.0/me/todo/lists/${listId}`, { displayName: name("aufgaben2") });
  assert.equal(p.status, 200, p.body);
});

test("Aufgaben (VTODO): Fälligkeit, Erinnerung, erledigt, Delta, löschen", { skip }, async () => {
  const r = await inj("POST", `/v1.0/me/todo/lists/${listId}/tasks`, {
    title: "graphtest-Steuer", importance: "high", body: { content: "Belege, Quittungen", contentType: "text" }, categories: ["Büro"],
    dueDateTime: { dateTime: "2027-03-15T17:00:00", timeZone: BERLIN }, reminderDateTime: { dateTime: "2027-03-15T09:00:00", timeZone: BERLIN },
  });
  assert.equal(r.status, 201, r.body);
  const t = r.json();
  const data = (await raw(t.id)).data;
  assert.match(data, /BEGIN:VTODO/);
  assert.match(data, /DUE;TZID=Europe\/Berlin:20270315T170000/);
  const g = (await inj("GET", `/v1.0/me/todo/lists/${listId}/tasks/${t.id}`, undefined, { prefer: `outlook.timezone="${BERLIN}"` })).json();
  assert.equal(g.title, "graphtest-Steuer");
  assert.equal(g.importance, "high");
  assert.equal(g.status, "notStarted");
  assert.equal(g.body.content, "Belege, Quittungen");
  assert.deepEqual(g.dueDateTime, { dateTime: "2027-03-15T17:00:00.0000000", timeZone: BERLIN });
  assert.equal(g.isReminderOn, true);
  assert.equal(g.reminderDateTime.dateTime, "2027-03-15T09:00:00.0000000");
  assert.deepEqual(g.categories, ["Büro"]);
  const d0 = (await inj("GET", `/v1.0/me/todo/lists/${listId}/tasks/delta`)).json();
  assert.equal(d0.value.length, 1);
  await sleep(1100);
  const done = await inj("PATCH", `/v1.0/me/todo/lists/${listId}/tasks/${t.id}`, { status: "completed" });
  assert.equal(done.status, 200, done.body);
  assert.equal(done.json().status, "completed");
  assert.ok(done.json().completedDateTime);
  assert.match((await raw(t.id)).data, /STATUS:COMPLETED/);
  const t2 = (await inj("POST", `/v1.0/me/todo/lists/${listId}/tasks`, { title: "graphtest-Brot" })).json();
  const list = (await inj("GET", `/v1.0/me/todo/lists/${listId}/tasks`)).json();
  assert.equal(list.value.length, 2);
  const u = new URL(d0["@odata.deltaLink"]);
  const d1 = (await inj("GET", u.pathname + u.search)).json();
  assert.ok(d1.value.some((x: { id: string; status?: string }) => x.id === t.id && x.status === "completed"));
  assert.ok(d1.value.some((x: { id: string }) => x.id === t2.id));
  await sleep(1100);
  assert.equal((await inj("DELETE", `/v1.0/me/todo/lists/${listId}/tasks/${t2.id}`)).status, 204);
  const u1 = new URL(d1["@odata.deltaLink"]);
  const d2 = (await inj("GET", u1.pathname + u1.search)).json();
  assert.ok(d2.value.some((x: { id: string; "@removed"?: unknown }) => x["@removed"] && x.id === t2.id));
  // Aufgaben der Liste erscheinen nicht als Termine im Standardkalender
  assert.ok(!(await inj("GET", "/v1.0/me/events?$top=100")).json().value.some((e: { subject: string }) => e.subject?.startsWith("graphtest-Steuer")));
  assert.equal((await inj("DELETE", `/v1.0/me/todo/lists/${listId}`)).status, 204);
  assert.equal((await inj("GET", `/v1.0/me/todo/lists/${listId}`)).status, 404);
  cleanup.length = 0;
});

test("Aufgabe: waitingOnOthers/deferred überstehen SOGo (X-IDIOTENCLOUD-STATUS neben STATUS)", { skip }, async () => {
  const def = (await inj("GET", "/v1.0/me/todo/lists")).json().value.find((x: { wellknownListName: string }) => x.wellknownListName === "defaultList");
  const c = await inj("POST", `/v1.0/me/todo/lists/${def.id}/tasks`, { title: "graphtest-Warten", status: "waitingOnOthers" });
  assert.equal(c.status, 201, c.body);
  const id = c.json().id;
  try {
    assert.match((await raw(id)).data, /STATUS:IN-PROCESS[\s\S]*X-IDIOTENCLOUD-STATUS:waitingOnOthers|X-IDIOTENCLOUD-STATUS:waitingOnOthers[\s\S]*STATUS:IN-PROCESS/);
    assert.equal((await inj("GET", `/v1.0/me/todo/lists/${def.id}/tasks/${id}`)).json().status, "waitingOnOthers");
    const d = await inj("PATCH", `/v1.0/me/todo/lists/${def.id}/tasks/${id}`, { status: "deferred" });
    assert.equal(d.status, 200, d.body);
    assert.equal((await inj("GET", `/v1.0/me/todo/lists/${def.id}/tasks/${id}`)).json().status, "deferred");
    assert.match((await raw(id)).data, /STATUS:NEEDS-ACTION/);
  } finally {
    assert.equal((await inj("DELETE", `/v1.0/me/todo/lists/${def.id}/tasks/${id}`)).status, 204);
  }
});

test("Aufgabe in der Standardliste (personal) neben Terminen", { skip }, async () => {
  const lists = (await inj("GET", "/v1.0/me/todo/lists")).json();
  const def = lists.value.find((x: { wellknownListName: string }) => x.wellknownListName === "defaultList");
  const t = await inj("POST", `/v1.0/me/todo/lists/${def.id}/tasks`, { title: "graphtest-Standardaufgabe" });
  assert.equal(t.status, 201, t.body);
  const all = (await inj("GET", `/v1.0/me/todo/lists/${def.id}/tasks?$top=100`)).json();
  assert.ok(all.value.some((x: { id: string }) => x.id === t.json().id));
  assert.ok(!(await inj("GET", "/v1.0/me/events?$top=100")).json().value.some((e: { id: string }) => e.id === t.json().id));
  assert.equal((await inj("DELETE", `/v1.0/me/todo/lists/${def.id}/tasks/${t.json().id}`)).status, 204);
});

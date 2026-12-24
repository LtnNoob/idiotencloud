// /me/people: Relevanz aus gesendeten Mails, Terminen und Kontakten (Attrappen für Mail, DAV, Kontakte).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
const { buildApp } = await import("../app.js");
const { setMailTestHooks } = await import("../mail/context.js");
const { FakeMailBackend } = await import("../mail/fake.js");
const { FakeDavBackend } = await import("../dav/fake.js");
const { useFake } = await import("../dav/testkit.js");
const { forgetPeople } = await import("../routes/people.js");

const caller = { id: "u1", username: "alex", email: "alex@wolke.example", name: "Alex", groups: [], scopes: [], token: "t", claims: {} };
const app = await buildApp();
let mail: InstanceType<typeof FakeMailBackend>;
let dav: InstanceType<typeof FakeDavBackend>;
let contacts: { name: string; address: string }[] = [];

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
const ical = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

beforeEach(() => {
  forgetPeople();
  mail = new FakeMailBackend();
  dav = useFake(new FakeDavBackend());
  contacts = [{ name: "Kai Kontakt", address: "kai@example.org" }];
  setMailTestHooks({ auth: async () => caller, backend: async () => mail, contacts: async () => contacts });
});

test("/me/people: häufig angeschrieben und Termin-Teilnehmer vorn, Kontakte dabei, Gründe nachvollziehbar", async () => {
  for (let i = 0; i < 3; i++) mail.put("Sent", `From: alex@wolke.example\nTo: Anna Alt <anna@example.org>\nCc: Bert <bert@wolke.example>\nSubject: s${i}\n\nx\n`, ["\\Seen"], daysAgo(i + 1));
  mail.put("Sent", "From: alex@wolke.example\nTo: Alt Bekannt <alt@example.org>\nSubject: lange her\n\nx\n", ["\\Seen"], daysAgo(300));
  await dav.putObject("Calendar/personal", "t1.ics", [
    "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:t1", `DTSTART:${ical(daysAgo(2))}`, `DTEND:${ical(daysAgo(2))}`, "SUMMARY:Abstimmung",
    "ORGANIZER;CN=Alex:mailto:alex@wolke.example", "ATTENDEE;CN=Clara Chef:mailto:clara@wolke.example", "ATTENDEE;CN=Bert:mailto:bert@wolke.example",
    "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n"));
  const r = await app.inject({ method: "GET", url: "/v1.0/me/people?$top=20" });
  assert.equal(r.statusCode, 200, r.body);
  const v = r.json().value as { displayName: string; userPrincipalName: string; scoredEmailAddresses: { relevanceScore: number }[]; personType: { subclass: string }; "@idiotencloud.sources": string[] }[];
  const order = v.map((p) => p.userPrincipalName);
  assert.equal(order[0], "bert@wolke.example", "Mail + Termin");
  assert.equal(order[1], "anna@example.org");
  assert.ok(order.indexOf("clara@wolke.example") < order.indexOf("alt@example.org"), "aktueller Termin vor alter Mail");
  assert.ok(order.includes("kai@example.org"), "Kontakt");
  assert.ok(!order.includes("alex@wolke.example"), "nicht man selbst");
  const bert = v[0];
  assert.deepEqual(bert["@idiotencloud.sources"], ["mail:3", "meetings:1"]);
  assert.equal(bert.personType.subclass, "OrganizationUser");
  assert.equal(v.find((p) => p.userPrincipalName === "kai@example.org")!.personType.subclass, "PersonalContact");
  assert.equal(v.find((p) => p.userPrincipalName === "anna@example.org")!.displayName, "Anna Alt");
  assert.ok(bert.scoredEmailAddresses[0].relevanceScore > v[1].scoredEmailAddresses[0].relevanceScore);
});

test("/me/people: $search, $top/$skip mit nextLink, $select", async () => {
  for (const a of ["a1", "a2", "a3"]) mail.put("Sent", `From: alex@wolke.example\nTo: ${a}@example.org\nSubject: x\n\nx\n`, ["\\Seen"], daysAgo(1));
  const s = (await app.inject({ method: "GET", url: "/v1.0/me/people?$search=kai" })).json();
  assert.deepEqual(s.value.map((p: { userPrincipalName: string }) => p.userPrincipalName), ["kai@example.org"]);
  const p1 = (await app.inject({ method: "GET", url: "/v1.0/me/people?$top=2" })).json();
  assert.equal(p1.value.length, 2);
  assert.ok(p1["@odata.nextLink"]);
  const sel = (await app.inject({ method: "GET", url: "/v1.0/me/people?$select=displayName" })).json();
  assert.deepEqual(Object.keys(sel.value[0]).sort(), ["displayName", "id"]);
});

test("/me/people: Kalender nicht lesbar -> Personen aus Mail und Kontakten", async () => {
  mail.put("Sent", "From: alex@wolke.example\nTo: anna@example.org\nSubject: x\n\nx\n", ["\\Seen"], daysAgo(1));
  dav.listCollections = async () => { throw new Error("CalDAV weg"); };
  const r = await app.inject({ method: "GET", url: "/v1.0/me/people" });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json().value.map((p: { userPrincipalName: string }) => p.userPrincipalName), ["kai@example.org", "anna@example.org"]);
});

// ---------- Sicherheit: fremde Personenliste, vergifteter Zwischenspeicher
test("/users/{id}/people: ein anderer Benutzer bekommt die Liste nicht – auch nicht aus dem Zwischenspeicher", async () => {
  mail.put("Sent", "From: alex@wolke.example\nTo: Anna Alt <anna@example.org>\nSubject: geheim\n\nx\n", ["\\Seen"], daysAgo(1));
  const eigene = await app.inject({ method: "GET", url: "/v1.0/me/people" });
  assert.equal(eigene.statusCode, 200);
  assert.ok(eigene.json().value.length > 0);
  // Angreifer: anderer angemeldeter Benutzer, innerhalb der fünf Minuten
  const boese = { id: "u2", username: "mallory", email: "mallory@wolke.example", name: "Mallory", groups: [], scopes: [], token: "t", claims: {} };
  let backendCalls = 0;
  setMailTestHooks({ auth: async () => boese, backend: async () => { backendCalls++; return mail; }, contacts: async () => { backendCalls++; return contacts; } });
  for (const id of ["alex@wolke.example", "ALEX@wolke.example", "alex", "u1"]) {
    const r = await app.inject({ method: "GET", url: `/v1.0/users/${encodeURIComponent(id)}/people` });
    assert.equal(r.statusCode, 403, `${id}: ${r.body}`);
    assert.equal(r.json().error.code, "ErrorAccessDenied");
    assert.ok(!r.body.includes("anna@example.org"));
  }
  assert.equal(backendCalls, 0, "abgelehnt vor jedem Zugriff");
  // der Angreifer sieht unter /me nur seine eigene Liste, nicht den Eintrag des Opfers
  const selbst = await app.inject({ method: "GET", url: "/v1.0/users/mallory@wolke.example/people" });
  assert.equal(selbst.statusCode, 200, selbst.body);
  // das Opfer selbst kommt über seine eigene Adresse weiter an seine Liste
  setMailTestHooks({ auth: async () => caller, backend: async () => mail, contacts: async () => contacts });
  const ich = await app.inject({ method: "GET", url: "/v1.0/users/alex@wolke.example/people" });
  assert.equal(ich.statusCode, 200, ich.body);
  assert.ok(ich.body.includes("anna@example.org"));
});

test("/users/{id}/people: Anwendung nur mit People.Read.All", async () => {
  const anwendung = (roles: string[]) => ({ id: "app1", username: "service-account-x", groups: [], scopes: [], token: "t", claims: {}, app: { clientId: "x", roles } });
  setMailTestHooks({ auth: async () => anwendung(["Mail.Read", "Calendars.Read"]), backend: async () => mail, contacts: async () => contacts });
  assert.equal((await app.inject({ method: "GET", url: "/v1.0/users/alex@wolke.example/people" })).statusCode, 403);
  setMailTestHooks({ auth: async () => anwendung(["People.Read.All"]), backend: async () => mail, contacts: async () => contacts });
  assert.equal((await app.inject({ method: "GET", url: "/v1.0/users/alex@wolke.example/people" })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/v1.0/me/people" })).statusCode, 400);
});

test("/me/people: sind alle Quellen gestört, wird die leere Liste nicht gemerkt", async () => {
  mail.put("Sent", "From: alex@wolke.example\nTo: anna@example.org\nSubject: x\n\nx\n", ["\\Seen"], daysAgo(1));
  const heil = dav.listCollections.bind(dav);
  dav.listCollections = async () => { throw new Error("CalDAV weg"); };
  setMailTestHooks({ auth: async () => caller, backend: async () => { throw new Error("IMAP weg"); }, contacts: async () => { throw new Error("Kontakte weg"); } });
  const leer = await app.inject({ method: "GET", url: "/v1.0/me/people" });
  assert.equal(leer.statusCode, 200);
  assert.deepEqual(leer.json().value, []);
  dav.listCollections = heil;
  setMailTestHooks({ auth: async () => caller, backend: async () => mail, contacts: async () => contacts });
  const voll = await app.inject({ method: "GET", url: "/v1.0/me/people" });
  assert.deepEqual(voll.json().value.map((p: { userPrincipalName: string }) => p.userPrincipalName).sort(), ["anna@example.org", "kai@example.org"]);
});

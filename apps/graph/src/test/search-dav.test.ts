import { test } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.LOG_LEVEL = "silent";
const { buildApp } = await import("../app.js");
const { useFake } = await import("../dav/testkit.js");
const { FakeDavBackend } = await import("../dav/fake.js");
const { setAuthOverride } = await import("../auth.js");
const { parseKql, snippet } = await import("../dav/search.js");

async function setup() {
  const fake = useFake(new FakeDavBackend());
  setAuthOverride(async () => ({ id: "u1", username: "alex", email: fake.owner, name: fake.ownerName, groups: [], scopes: [], token: "t", claims: {} }));
  const app = await buildApp();
  const ev = (subject: string, d: string, extra: Record<string, unknown> = {}) =>
    app.inject({ method: "POST", url: "/v1.0/me/events", payload: { subject, start: { dateTime: `2027-01-${d}T10:00:00`, timeZone: "UTC" }, end: { dateTime: `2027-01-${d}T11:00:00`, timeZone: "UTC" }, ...extra } });
  await ev("Zahnarzt Kontrolle", "10", { location: { displayName: "Praxis Müller" }, body: { contentType: "text", content: "Bitte Bonusheft mitbringen" } });
  await ev("Teamrunde Vertrieb", "11", { attendees: [{ emailAddress: { address: "anna@example.org", name: "Anna Beispiel" } }] });
  await ev("Mittagessen", "12", { body: { contentType: "html", content: "<p>Beim <b>Italiener</b> am Markt</p>" } });
  const c = (b: Record<string, unknown>) => app.inject({ method: "POST", url: "/v1.0/me/contacts", payload: b });
  await c({ givenName: "Anna", surname: "Beispiel", emailAddresses: [{ address: "anna@example.org" }], companyName: "Beispiel GmbH", mobilePhone: "+49 170 1" });
  await c({ givenName: "Bernd", surname: "Müller", emailAddresses: [{ address: "bernd@example.org" }], jobTitle: "Zahnarzt" });
  return app;
}
const search = async (app: Awaited<ReturnType<typeof setup>>, entityTypes: string[], queryString: string, extra: Record<string, unknown> = {}) => {
  const r = await app.inject({ method: "POST", url: "/v1.0/search/query", payload: { requests: [{ entityTypes, query: { queryString }, ...extra }] } });
  assert.equal(r.statusCode, 200, r.body);
  return r.json().value[0].hitsContainers[0];
};

test("KQL-Teilmenge: Wörter, Wortgruppen, Felder, OR, Präfix", () => {
  assert.deepEqual(parseKql('zahnarzt "praxis müller"'), [[{ field: undefined, text: "zahnarzt", prefix: false }, { field: undefined, text: "praxis muller", prefix: false }]]);
  assert.deepEqual(parseKql("subject:team OR location:markt"), [[{ field: "subject", text: "team", prefix: false }], [{ field: "location", text: "markt", prefix: false }]]);
  assert.equal(parseKql("bonus*")[0][0].prefix, true);
  assert.equal(snippet("Bitte Bonusheft mitbringen", ["bonusheft"]), "Bitte <c0>Bonusheft</c0> mitbringen");
});

test("Suche event: Betreff, Ort, Inhalt (HTML), Teilnehmer; Antwortform wie Graph", async () => {
  const app = await setup();
  let h = await search(app, ["event"], "zahnarzt");
  assert.equal(h.total, 1);
  assert.equal(h.hits[0].resource["@odata.type"], "#microsoft.graph.event");
  assert.equal(h.hits[0].resource.subject, "Zahnarzt Kontrolle");
  assert.ok(h.hits[0].hitId && h.hits[0].rank === 1);
  assert.match(h.hits[0].summary, /<c0>Zahnarzt<\/c0>/);
  assert.equal((await search(app, ["event"], "mueller")).total, 0);
  assert.equal((await search(app, ["event"], "müller")).total, 1, "Umlaut/Akzent-unabhängig");
  assert.equal((await search(app, ["event"], "italiener")).total, 1, "HTML-Inhalt");
  assert.equal((await search(app, ["event"], "anna")).total, 1, "Teilnehmer");
  assert.equal((await search(app, ["event"], "subject:anna")).total, 0, "Feldbezug");
  assert.equal((await search(app, ["event"], "bonus*")).total, 1, "Präfix");
  assert.equal((await search(app, ["event"], "zahnarzt OR mittagessen")).total, 2);
  assert.equal((await search(app, ["event"], "zahnarzt mittagessen")).total, 0, "UND");
  h = await search(app, ["event"], "a*", { from: 0, size: 1, fields: ["subject"] });
  assert.equal(h.hits.length, 1);
  assert.equal(h.moreResultsAvailable, true);
  assert.deepEqual(Object.keys(h.hits[0].resource).sort(), ["@odata.type", "id", "subject"]);
  await app.close();
});

test("Suche person: persönliche Kontakte als microsoft.graph.person", async () => {
  const app = await setup();
  const h = await search(app, ["person"], "beispiel");
  assert.equal(h.total, 1);
  const p = h.hits[0].resource;
  assert.equal(p["@odata.type"], "#microsoft.graph.person");
  assert.equal(p.displayName, "Anna Beispiel");
  assert.equal(p.scoredEmailAddresses[0].address, "anna@example.org");
  assert.deepEqual(p.phones, [{ type: "mobile", number: "+49 170 1" }]);
  assert.deepEqual(p.personType, { class: "Person", subclass: "PersonalContact" });
  assert.equal((await search(app, ["person"], "zahnarzt")).total, 1, "Berufsbezeichnung");
  assert.equal((await search(app, ["person"], "email:bernd")).total, 1);
  // event und person gemeinsam: je ein Container
  const r = (await app.inject({ method: "POST", url: "/v1.0/search/query", payload: { requests: [{ entityTypes: ["event", "person"], query: { queryString: "zahnarzt" } }] } })).json();
  assert.equal(r.value[0].hitsContainers.length, 2);
  await app.close();
});

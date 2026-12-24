import { test } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.LOG_LEVEL = "silent";
const { buildApp } = await import("../app.js");
const { useFake } = await import("../dav/testkit.js");
const { FakeDavBackend } = await import("../dav/fake.js");
const { graphContact, parseCard } = await import("../dav/contact.js");

const V3 = [
  "BEGIN:VCARD", "VERSION:3.0", "UID:c1", "FN:Anna Beispiel", "N:Beispiel;Anna;Maria;Dr.;", "ORG:Beispiel GmbH;Vertrieb",
  "TITLE:Leiterin", "EMAIL;TYPE=INTERNET,WORK:anna@example.org", "EMAIL;TYPE=HOME:anna.privat@example.org",
  "TEL;TYPE=WORK,VOICE:+49 30 1234", "TEL;TYPE=CELL:+49 170 5555", "TEL;TYPE=HOME:+49 30 9999",
  "ADR;TYPE=HOME:;;Hauptstr. 1;Berlin;;10115;Deutschland", "ADR;TYPE=WORK:;;Allee 2\\, Haus B;München;BY;80331;Deutschland",
  "BDAY:1990-05-17", "NOTE:Mag Kaffee\\nund Tee", "CATEGORIES:Kunden,VIP", "END:VCARD", "",
].join("\r\n");

const V4 = ["BEGIN:VCARD", "VERSION:4.0", "UID:c2", "FN:Bob", "N:Mustermann;Bob;;;", "TEL;TYPE=cell;VALUE=uri:tel:+491701234", "BDAY:19851224", "END:VCARD"].join("\r\n");

test("vCard 3 -> Graph contact", () => {
  const c = graphContact(parseCard(V3), { path: "Contacts/personal", obj: { name: "c1.vcf", etag: '"7"', data: V3 }, folderId: "f" });
  assert.equal(c.displayName, "Anna Beispiel");
  assert.equal(c.givenName, "Anna");
  assert.equal(c.surname, "Beispiel");
  assert.equal(c.middleName, "Maria");
  assert.equal(c.companyName, "Beispiel GmbH");
  assert.equal(c.department, "Vertrieb");
  assert.equal(c.jobTitle, "Leiterin");
  assert.deepEqual(c.emailAddresses.map((e) => e.address), ["anna@example.org", "anna.privat@example.org"]);
  assert.deepEqual(c.businessPhones, ["+49 30 1234"]);
  assert.equal(c.mobilePhone, "+49 170 5555");
  assert.deepEqual(c.homePhones, ["+49 30 9999"]);
  assert.deepEqual(c.homeAddress, { street: "Hauptstr. 1", city: "Berlin", postalCode: "10115", countryOrRegion: "Deutschland" });
  assert.equal(c.businessAddress.street, "Allee 2, Haus B");
  assert.equal(c.birthday, "1990-05-17T00:00:00Z");
  assert.equal(c.personalNotes, "Mag Kaffee\nund Tee");
  assert.deepEqual(c.categories, ["Kunden", "VIP"]);
  assert.equal(c.changeKey, "7");
});

test("vCard 4 -> Graph contact (tel:-URI, Datum ohne Striche)", () => {
  const c = graphContact(parseCard(V4), { path: "Contacts/personal", obj: { name: "c2.vcf", etag: "1", data: V4 }, folderId: "f" });
  assert.equal(c.mobilePhone, "+491701234");
  assert.equal(c.birthday, "1985-12-24T00:00:00Z");
  assert.equal(c.surname, "Mustermann");
});

test("contact -> vCard: anlegen, lesen, ändern, löschen", async () => {
  const fake = useFake(new FakeDavBackend());
  const app = await buildApp();
  const r = await app.inject({
    method: "POST", url: "/v1.0/me/contacts",
    payload: {
      givenName: "Clara", surname: "Schmidt", emailAddresses: [{ name: "Clara", address: "clara@example.org" }], businessPhones: ["+49 40 111"],
      mobilePhone: "+49 171 222", companyName: "Werft AG", jobTitle: "Ingenieurin", birthday: "1988-02-29T00:00:00Z",
      homeAddress: { street: "Kai 3", city: "Hamburg", postalCode: "20457", countryOrRegion: "Deutschland" }, personalNotes: "Notiz; mit Semikolon", categories: ["Arbeit"],
    },
  });
  assert.equal(r.statusCode, 201, r.body);
  const c = r.json();
  assert.equal(c.displayName, "Clara Schmidt");
  const data = (await fake.listObjects("Contacts/personal"))[0].data;
  assert.match(data, /N:Schmidt;Clara;;;/);
  assert.match(data, /TEL;TYPE=CELL:\+49 171 222/);
  assert.match(data, /ADR;TYPE=HOME:;;Kai 3;Hamburg;;20457;Deutschland/);
  assert.match(data, /BDAY:1988-02-29/);
  assert.match(data, /NOTE:Notiz\\; mit Semikolon/);
  const g = (await app.inject({ method: "GET", url: `/v1.0/me/contacts/${c.id}` })).json();
  assert.equal(g.personalNotes, "Notiz; mit Semikolon");
  assert.equal(g.homeAddress.city, "Hamburg");
  const p = (await app.inject({ method: "PATCH", url: `/v1.0/me/contacts/${c.id}`, payload: { jobTitle: "Leiterin", mobilePhone: null } })).json();
  assert.equal(p.jobTitle, "Leiterin");
  assert.equal(p.mobilePhone, null);
  assert.deepEqual(p.businessPhones, ["+49 40 111"]);
  const l = (await app.inject({ method: "GET", url: `/v1.0/me/contacts?$filter=${encodeURIComponent("startswith(displayName,'Cla')")}` })).json();
  assert.equal(l.value.length, 1);
  assert.equal((await app.inject({ method: "DELETE", url: `/v1.0/me/contacts/${c.id}` })).statusCode, 204);
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/me/contacts/${c.id}` })).statusCode, 404);
  await app.close();
});

// 1×1-PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

test("Kontaktfoto: PUT/GET photo/$value, Metadaten, vCard 3 und 4, löschen", async () => {
  const fake = useFake(new FakeDavBackend());
  const app = await buildApp();
  const c = (await app.inject({ method: "POST", url: "/v1.0/me/contacts", payload: { displayName: "Foto Person" } })).json();
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/me/contacts/${c.id}/photo/$value` })).statusCode, 404);
  const p = await app.inject({ method: "PUT", url: `/v1.0/me/contacts/${c.id}/photo/$value`, payload: PNG, headers: { "content-type": "image/png" } });
  assert.equal(p.statusCode, 200, p.body);
  const data = (await fake.listObjects("Contacts/personal"))[0].data.replace(/\r\n /g, "");
  assert.match(data, /PHOTO;ENCODING=b;TYPE=PNG:iVBORw0KGgo/);
  const g = await app.inject({ method: "GET", url: `/v1.0/me/contacts/${c.id}/photo/$value` });
  assert.equal(g.statusCode, 200);
  assert.equal(g.headers["content-type"], "image/png");
  assert.deepEqual(g.rawPayload, PNG);
  const meta = (await app.inject({ method: "GET", url: `/v1.0/me/contacts/${c.id}/photo` })).json();
  assert.equal(meta.width, 1);
  assert.equal(meta.height, 1);
  assert.equal(meta["@odata.mediaContentType"], "image/png");
  // vCard 4 mit data:-URI
  await fake.putObject("Contacts/personal", "v4.vcf", ["BEGIN:VCARD", "VERSION:4.0", "UID:v4", "FN:Vier", `PHOTO:data:image/png;base64,${PNG.toString("base64")}`, "END:VCARD", ""].join("\r\n"));
  const { objectId } = await import("../dav/ids.js");
  const g4 = await app.inject({ method: "GET", url: `/v1.0/me/contacts/${objectId("Contacts/personal", "v4.vcf")}/photo/$value` });
  assert.deepEqual(g4.rawPayload, PNG);
  assert.equal((await app.inject({ method: "DELETE", url: `/v1.0/me/contacts/${c.id}/photo/$value` })).statusCode, 204);
  assert.doesNotMatch((await fake.getObject("Contacts/personal", (await fake.listObjects("Contacts/personal")).find((o) => o.name !== "v4.vcf")!.name))!.data, /PHOTO/);
  await app.close();
});

test("contactFolders und contacts/delta", async () => {
  useFake(new FakeDavBackend());
  const app = await buildApp();
  const f = await app.inject({ method: "POST", url: "/v1.0/me/contactFolders", payload: { displayName: "Verein" } });
  assert.equal(f.statusCode, 201);
  const fid = f.json().id;
  assert.equal((await app.inject({ method: "GET", url: "/v1.0/me/contactFolders" })).json().value.length, 2);
  assert.equal((await app.inject({ method: "PATCH", url: `/v1.0/me/contactFolders/${fid}`, payload: { displayName: "Sportverein" } })).json().displayName, "Sportverein");
  const a = (await app.inject({ method: "POST", url: `/v1.0/me/contactFolders/${fid}/contacts`, payload: { displayName: "Trainer" } })).json();
  assert.equal(a.parentFolderId, fid);
  const d1 = (await app.inject({ method: "GET", url: `/v1.0/me/contactFolders/${fid}/contacts/delta` })).json();
  assert.equal(d1.value.length, 1);
  await app.inject({ method: "POST", url: `/v1.0/me/contactFolders/${fid}/contacts`, payload: { displayName: "Kassenwart" } });
  await app.inject({ method: "DELETE", url: `/v1.0/me/contactFolders/${fid}/contacts/${a.id}` });
  const u = new URL(d1["@odata.deltaLink"]);
  const d2 = (await app.inject({ method: "GET", url: u.pathname + u.search })).json();
  assert.equal(d2.value.length, 2, JSON.stringify(d2));
  assert.ok(d2.value.some((x: { displayName?: string }) => x.displayName === "Kassenwart"));
  assert.ok(d2.value.some((x: { id: string; "@removed"?: unknown }) => x["@removed"] && x.id === a.id));
  assert.equal((await app.inject({ method: "DELETE", url: `/v1.0/me/contactFolders/${fid}` })).statusCode, 204);
  await app.close();
});

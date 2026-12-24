// Profil aus dem AD (Realm ad-identitaeten über Keycloak): Felder an /users und /me, manager, directReports, Foto.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.PUBLIC_URL = "https://graph.test";
const { buildApp } = await import("../app.js");
const { installFakes, testCaller } = await import("../files/testing.js");
const { forgetProfiles, imageSize } = await import("../directory/profile.js");
type FakeHttp = import("../files/testing.js").FakeHttp;

// 1x1-PNG und ein kleines JPEG-Gerüst (SOF0 mit 96x64)
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x40, 0x00, 0x60, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]);

const ME = testCaller.id;
const CHEF = "cccccccc-0000-0000-0000-00000000c4ef";
// Realm idiotencloud: Benutzer aus dem Broker "ad" mit ad_object_guid
const kcUsers = [
  { id: ME, username: "alex", email: "alex@wolke.example", firstName: "Alex", lastName: "Test", attributes: { ad_object_guid: ["0000-alex"] } },
  { id: CHEF, username: "chef", email: "chef@wolke.example", firstName: "Clara", lastName: "Chef", attributes: { ad_object_guid: ["0000-chef"] } },
];
// Realm ad-identitaeten: LDAP-Benutzer mit den Mappern graph-*
const DN = (cn: string) => `CN=${cn},OU=Benutzer,OU=Firma,DC=wolke,DC=int`;
const adUsers = [
  { id: "ad1", username: "alex", attributes: { LDAP_ID: ["0000-ALEX"], LDAP_ENTRY_DN: [DN("Alex Test")], jobTitle: ["Admin"], department: ["IT"], officeLocation: ["Keller"], companyName: ["IdiotenCloud"], telephoneNumber: ["+49 30 1"], mobilePhone: ["+49 170 2"], manager: [DN("Clara Chef")], thumbnailPhoto: [JPEG.toString("base64")] } },
  { id: "ad2", username: "chef", attributes: { LDAP_ID: ["0000-chef"], LDAP_ENTRY_DN: [DN("Clara Chef")], jobTitle: ["Leitung"], directReports: [DN("Alex Test"), DN("Neu Ling")], thumbnailPhoto: [PNG.toString("base64")] } },
  { id: "ad3", username: "neuling", attributes: { LDAP_ID: ["0000-neu"], LDAP_ENTRY_DN: [DN("Neu Ling")], displayName: ["Neu Ling"], manager: [DN("Clara Chef")] } },
];

let app: Awaited<ReturnType<typeof buildApp>>;
let f: FakeHttp;
before(async () => { app = await buildApp(); });
after(async () => { await app.close(); });
beforeEach(() => {
  forgetProfiles();
  f = installFakes();
  f.on("GET", /^\/admin\/realms\/idiotencloud\/users/, (c) => {
    const u = new URL(c.url);
    const p = u.pathname.replace("/admin/realms/idiotencloud", "");
    if (p === "/users") {
      const q = u.searchParams;
      let xs = kcUsers;
      if (q.get("username")) xs = xs.filter((x) => x.username === q.get("username"));
      if (q.get("email")) xs = xs.filter((x) => x.email === q.get("email"));
      return { body: xs.slice(Number(q.get("first") ?? 0), Number(q.get("first") ?? 0) + Number(q.get("max") ?? 100)) };
    }
    const m = /^\/users\/([^/]+)$/.exec(p);
    const x = m && kcUsers.find((y) => y.id === m[1]);
    return x ? { body: x } : { status: 404, body: {} };
  });
  f.on("GET", /^\/admin\/realms\/ad-identitaeten\/users/, (c) => {
    assert.equal(c.headers.authorization, "Bearer svc-profil", "eigenes Dienstkonto für den Profil-Realm");
    const q = new URL(c.url).searchParams;
    return { body: adUsers.slice(Number(q.get("first") ?? 0), Number(q.get("first") ?? 0) + Number(q.get("max") ?? 100)) };
  });
});

test("imageSize: JPEG (SOF0) und PNG", () => {
  assert.deepEqual(imageSize(JPEG), { width: 96, height: 64 });
  assert.deepEqual(imageSize(PNG), { width: 1, height: 1 });
});

test("/users und /users/{id}: Felder aus dem AD (Abgleich über ad_object_guid = LDAP_ID)", async () => {
  const l = await app.inject({ method: "GET", url: "/v1.0/users" });
  assert.equal(l.statusCode, 200, l.body);
  const me = l.json().value.find((x: { id: string }) => x.id === ME);
  assert.equal(me.jobTitle, "Admin");
  assert.equal(me.department, "IT");
  assert.equal(me.officeLocation, "Keller");
  assert.equal(me.companyName, "IdiotenCloud");
  assert.deepEqual(me.businessPhones, ["+49 30 1"]);
  assert.equal(me.mobilePhone, "+49 170 2");
  const chef = (await app.inject({ method: "GET", url: `/v1.0/users/${CHEF}` })).json();
  assert.equal(chef.jobTitle, "Leitung");
  assert.equal(chef.department, null);
  assert.deepEqual(chef.businessPhones, []);
  // zwischengespeichert: zweiter Aufruf liest den Profil-Realm nicht erneut
  const n = f.find("GET", /ad-identitaeten/).length;
  await app.inject({ method: "GET", url: "/v1.0/users" });
  assert.equal(f.find("GET", /ad-identitaeten/).length, n);
});

test("/me enthält die AD-Felder", async () => {
  const r = await app.inject({ method: "GET", url: "/v1.0/me" });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().jobTitle, "Admin");
  assert.deepEqual(r.json().businessPhones, ["+49 30 1"]);
});

test("manager und directReports (wer noch kein Konto hat, erscheint mit der AD-Objekt-ID)", async () => {
  const m = await app.inject({ method: "GET", url: "/v1.0/me/manager" });
  assert.equal(m.statusCode, 200, m.body);
  assert.equal(m.json().id, CHEF);
  assert.equal(m.json()["@odata.type"], "#microsoft.graph.user");
  assert.equal(m.json().jobTitle, "Leitung");
  const d = await app.inject({ method: "GET", url: `/v1.0/users/${CHEF}/directReports` });
  assert.equal(d.statusCode, 200, d.body);
  assert.deepEqual(d.json().value.map((x: { id: string }) => x.id), [ME, "0000-neu"]);
  assert.equal(d.json().value[1].displayName, "Neu Ling");
  const none = await app.inject({ method: "GET", url: `/v1.0/users/${CHEF}/manager` });
  assert.equal(none.statusCode, 404);
  assert.equal(none.json().error.code, "Request_ResourceNotFound");
});

test("photo und photo/$value aus thumbnailPhoto, ETag, ohne Foto 404 ImageNotFound", async () => {
  const meta = await app.inject({ method: "GET", url: "/v1.0/me/photo" });
  assert.equal(meta.statusCode, 200, meta.body);
  assert.equal(meta.json()["@odata.mediaContentType"], "image/jpeg");
  assert.equal(meta.json().id, "96X64");
  const v = await app.inject({ method: "GET", url: "/v1.0/me/photo/$value" });
  assert.equal(v.statusCode, 200);
  assert.equal(v.headers["content-type"], "image/jpeg");
  assert.ok(v.rawPayload.equals(JPEG));
  const again = await app.inject({ method: "GET", url: "/v1.0/me/photo/$value", headers: { "if-none-match": String(v.headers.etag) } });
  assert.equal(again.statusCode, 304);
  const png = await app.inject({ method: "GET", url: `/v1.0/users/${CHEF}/photo/$value` });
  assert.equal(png.headers["content-type"], "image/png");
  kcUsers.push({ id: "dddddddd-0000-0000-0000-000000000004", username: "neuling", email: "neu@wolke.example", firstName: "Neu", lastName: "Ling", attributes: { ad_object_guid: ["0000-neu"] } });
  const no = await app.inject({ method: "GET", url: "/v1.0/users/dddddddd-0000-0000-0000-000000000004/photo" });
  assert.equal(no.statusCode, 404);
  assert.equal(no.json().error.code, "ImageNotFound");
  kcUsers.pop();
});

test("Profil-Realm nicht erreichbar: /users liefert weiter, Felder leer", async () => {
  f.on("GET", /^\/admin\/realms\/ad-identitaeten\/users/, { status: 503, body: "weg" });
  const r = await app.inject({ method: "GET", url: "/v1.0/users" });
  assert.equal(r.statusCode, 200, r.body);
  const me = r.json().value.find((x: { id: string }) => x.id === ME);
  assert.equal(me.jobTitle, null);
  assert.equal((await app.inject({ method: "GET", url: "/v1.0/me/photo" })).statusCode, 404);
});

// preview-Weg: POST …/items/{id}/preview über den OpenCloud-App-Provider (Attrappen).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.PUBLIC_URL = "https://graph.test";
const { buildApp } = await import("../app.js");
const { installFakes, multistatus } = await import("../files/testing.js");
const { pickApp } = await import("../files/preview.js");
type FakeHttp = import("../files/testing.js").FakeHttp;

const D = "st$sp";
const ID = `${D}!f1`;
let app: Awaited<ReturnType<typeof buildApp>>;
let f: FakeHttp;

const LIST = {
  "mime-types": [
    { mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ext: "docx", default_application: "Euro-Office", app_providers: [{ name: "Euro-Office" }, { name: "Andere" }] },
    { mime_type: "application/vnd.oasis.opendocument.text", ext: "odt", default_application: "Collabora", app_providers: [{ name: "Euro-Office" }] },
  ],
};

before(async () => { app = await buildApp(); });
after(async () => { await app.close(); });
beforeEach(() => {
  f = installFakes();
  f.on("GET", "/graph/v1.0/me/drive", { body: { id: D, driveType: "personal", root: { id: `${D}!sp` } } });
  f.on("GET", "/app/list", { body: LIST });
  f.on("PROPFIND", `/remote.php/dav/spaces/${ID}`, {
    status: 207,
    body: multistatus([{ href: `/remote.php/dav/spaces/${ID}`, id: ID, name: "Plan.docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", spaceId: D }]),
  });
});

test("pickApp: Standard-App, sonst erster Anbieter, Endung als Rückfall", () => {
  assert.equal(pickApp(LIST["mime-types"], "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "a.docx"), "Euro-Office");
  assert.equal(pickApp(LIST["mime-types"], "application/vnd.oasis.opendocument.text", "a.odt"), "Euro-Office");
  assert.equal(pickApp(LIST["mime-types"], "application/octet-stream", "b.odt"), "Euro-Office");
  assert.equal(pickApp(LIST["mime-types"], undefined, "c.txt"), undefined);
});

test("POST /drives/{id}/items/{id}/preview: POST-Formular -> postUrl + postParameters", async () => {
  f.on("POST", "/app/open", (c) => {
    const q = new URL(c.url).searchParams;
    assert.equal(q.get("file_id"), ID);
    assert.equal(q.get("app_name"), "Euro-Office");
    assert.equal(q.get("view_mode"), "write");
    assert.equal(c.headers.authorization, "Bearer tok-oc");
    return { body: { app_url: "https://office.test/hosting/wopi/word/edit?WOPISrc=x", method: "POST", form_parameters: { access_token: "abc&d", access_token_ttl: "123" } } };
  });
  const r = await app.inject({ method: "POST", url: `/v1.0/drives/${D}/items/${ID}/preview`, payload: {} });
  assert.equal(r.statusCode, 200, r.body);
  const b = r.json();
  assert.equal(b.postUrl, "https://office.test/hosting/wopi/word/edit?WOPISrc=x");
  assert.equal(b.postParameters, "access_token=abc%26d&access_token_ttl=123");
  assert.equal(b.getUrl, undefined);
});

test("preview: Sprache des Benutzers (Accept-Language) geht als lang an den App-Provider", async () => {
  let lang: string | null = "unberührt";
  f.on("POST", "/app/open", (c) => {
    lang = new URL(c.url).searchParams.get("lang");
    return { body: { app_url: "https://office.test/edit", method: "POST", form_parameters: {} } };
  });
  const r = await app.inject({ method: "POST", url: `/v1.0/drives/${D}/items/${ID}/preview`, payload: {}, headers: { "accept-language": "fr;q=0.4, de-AT,de;q=0.9" } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(lang, "de", "nur der Sprachteil (OpenCloud lehnt de-AT ab)");
  await app.inject({ method: "POST", url: `/v1.0/drives/${D}/items/${ID}/preview`, payload: {}, headers: { "accept-language": "en-GB" } });
  assert.equal(lang, "en");
  await app.inject({ method: "POST", url: `/v1.0/drives/${D}/items/${ID}/preview`, payload: {} });
  assert.equal(lang, null, "ohne Accept-Language keine Sprache (OpenCloud nimmt dann seine Voreinstellung)");
});

test("preview: GET-App -> getUrl mit Parametern, allowEdit=false -> view", async () => {
  f.on("POST", "/app/open", (c) => {
    assert.equal(new URL(c.url).searchParams.get("view_mode"), "view");
    return { body: { app_url: "https://office.test/view", method: "GET", form_parameters: { t: "1" } } };
  });
  const r = await app.inject({ method: "POST", url: `/v1.0/me/drive/items/${ID}/preview`, payload: { allowEdit: false } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().getUrl, "https://office.test/view?t=1");
});

test("GET …/items/{id}: über die ID adressierte Datei ist keine Wurzel und behält ihren Namen", async () => {
  const r = await app.inject({ method: "GET", url: `/v1.0/drives/${D}/items/${ID}` });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().name, "Plan.docx");
  assert.equal(r.json().root, undefined);
});

test("preview: Datei ohne Editor -> 501 im Graph-Fehlerformat", async () => {
  f.on("PROPFIND", `/remote.php/dav/spaces/${ID}`, {
    status: 207,
    body: multistatus([{ href: `/remote.php/dav/spaces/${ID}`, id: ID, name: "x.bin", mime: "application/octet-stream", spaceId: D }]),
  });
  const r = await app.inject({ method: "POST", url: `/v1.0/drives/${D}/items/${ID}/preview`, payload: {} });
  assert.equal(r.statusCode, 501);
  assert.equal(r.json().error.code, "notSupported");
});

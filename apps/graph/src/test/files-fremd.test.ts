// Pentest F-19: fremde Element-IDs einheitlich 404, bevor OpenCloud etwas tut; Texte der Gegenstelle nie in der Antwort.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.PUBLIC_URL = "https://graph.test";
const { buildApp } = await import("../app.js");
const { installFakes, multistatus } = await import("../files/testing.js");
type FakeHttp = import("../files/testing.js").FakeHttp;

const D = "st$sp";
const FREMD = "st$fremd!f9";
const FREMD_DAV = `/remote.php/dav/spaces/${FREMD}`;
const OC_TEXT = "name validation failed: . and .. are reserved names";
let app: Awaited<ReturnType<typeof buildApp>>;
let f: FakeHttp;

before(async () => {
  app = await buildApp();
});
after(async () => {
  await app.close();
});
beforeEach(() => {
  f = installFakes();
  f.on("GET", "/graph/v1.0/me/drive", { body: { id: D, driveType: "personal", name: "Alex", root: { id: `${D}!sp` } } });
});

const ocFehler = (status: number, message: string) => ({ status, body: { error: { code: "invalidRequest", message } } });
const schreibend = () => f.calls.filter((c) => c.method !== "PROPFIND" && c.method !== "GET").map((c) => `${c.method} ${c.path}`);

for (const [name, status] of [["unsichtbar (404)", 404], ["abgelehnt (403)", 403], ["kaputte ID (400)", 400]] as const) {
  test(`fremde ID ${name}: PUT content, createLink, invite, DELETE -> 404 ohne Aufruf bei OpenCloud`, async () => {
    f.on("PROPFIND", FREMD_DAV, status === 404 ? { status: 404 } : ocFehler(status, "invalid itemID"));
    const wege: { method: "PUT" | "POST" | "DELETE"; url: string; payload?: string | object; headers?: Record<string, string> }[] = [
      { method: "PUT", url: `/v1.0/me/drive/items/${FREMD}/content`, payload: "x", headers: { "content-type": "text/plain" } },
      { method: "POST", url: `/v1.0/me/drive/items/${FREMD}/createLink`, payload: { type: "view" } },
      { method: "POST", url: `/v1.0/me/drive/items/${FREMD}/invite`, payload: { recipients: [{ email: "a@b.de" }], roles: ["read"] } },
      { method: "DELETE", url: `/v1.0/me/drive/items/${FREMD}` },
    ];
    for (const w of wege) {
      const r = await app.inject({ method: w.method, url: w.url, payload: w.payload, headers: w.headers });
      assert.equal(r.statusCode, 404, `${w.method} ${w.url}`);
      assert.equal(r.json().error.code, "itemNotFound");
      assert.doesNotMatch(r.body, /invalid itemID|OpenCloud/);
    }
    assert.deepEqual(schreibend(), [], "kein schreibender Aufruf bei OpenCloud");
  });
}

test("fremde ID beim Lesen: 403/400 der Gegenstelle -> 404", async () => {
  f.on("PROPFIND", FREMD_DAV, ocFehler(403, "permission denied for st$fremd"));
  const r = await app.inject({ method: "GET", url: `/v1.0/me/drive/items/${FREMD}` });
  assert.equal(r.statusCode, 404);
  assert.equal(r.json().error.code, "itemNotFound");
  assert.doesNotMatch(r.body, /permission denied|st\$fremd/);
});

test("Text der Gegenstelle bleibt intern: 400 beim Anlegen, 500 und Netzfehler", async () => {
  const SP = `/remote.php/dav/spaces/${D}`;
  f.on("PROPFIND", `${SP}/neu`, { status: 404 });
  f.on("MKCOL", `${SP}/neu`, ocFehler(400, OC_TEXT));
  const r = await app.inject({ method: "POST", url: "/v1.0/me/drive/root/children", payload: { name: "neu", folder: {} }, headers: { "accept-language": "de" } });
  assert.equal(r.statusCode, 400);
  assert.equal(r.json().error.code, "invalidRequest");
  assert.match(r.json().error.message, /OpenCloud hat die Anfrage abgelehnt/);
  assert.doesNotMatch(r.body, /reserved names/);

  f.on("PROPFIND", `${SP}/neu2`, { status: 404 });
  f.on("MKCOL", `${SP}/neu2`, { status: 500, body: "panic: runtime error at /var/lib/opencloud/storage/users/x" });
  const r2 = await app.inject({ method: "POST", url: "/v1.0/me/drive/root/children", payload: { name: "neu2", folder: {} } });
  assert.equal(r2.statusCode, 502);
  assert.equal(r2.json().error.code, "serviceNotAvailable");
  assert.match(r2.json().error.message, /HTTP 500/);
  assert.doesNotMatch(r2.body, /panic|\/var\/lib/);
});

test("eigene ID: Vorprüfung lässt durch, Aufruf geht an OpenCloud", async () => {
  const ID = `${D}!f1`;
  f.on("PROPFIND", `/remote.php/dav/spaces/${ID}`, { status: 207, body: multistatus([{ href: `/remote.php/dav/spaces/${ID}`, id: ID }]) });
  const lg = `/graph/v1beta1/drives/${D}/items/${ID}/createLink`;
  f.on("POST", lg, { body: { id: "perm1", link: { type: "view", webUrl: "https://cloud.test/s/abc" } } });
  const r = await app.inject({ method: "POST", url: `/v1.0/me/drive/items/${ID}/createLink`, payload: { type: "view" } });
  assert.equal(r.statusCode, 201);
  assert.equal(f.find("POST", lg).length, 1);
});

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.PUBLIC_URL = "https://graph.test";
const { buildApp } = await import("../app.js");
const { installFakes, multistatus } = await import("../files/testing.js");
const { parseRest } = await import("../files/drive.js");
type FakeHttp = import("../files/testing.js").FakeHttp;

const D = "st$sp";
const ROOT = "st$sp!sp";
const SP = `/remote.php/dav/spaces/${D}`;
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
  // Rückfall: jede Element-ID ist sichtbar (Vorprüfung F-19); Tests mit eigener Antwort gehen vor
  f.on("PROPFIND", /^\/remote\.php\/dav\/spaces\/[^/]+![^/]+$/, (c) => ({ status: 207, body: multistatus([{ href: c.path, id: c.path.split("/").pop() }]) }));
  f.on("GET", "/graph/v1.0/me/drive", { body: { id: D, driveType: "personal", name: "Alex", root: { id: ROOT } } });
});

const ms = multistatus;

test("parseRest: Pfad-, ID- und Spezial-Adressierung", () => {
  assert.deepEqual(parseRest("root:/Ordner/Datei.txt"), { ref: { kind: "path", rel: "Ordner/Datei.txt" }, action: "" });
  assert.deepEqual(parseRest("root:/Ordner:/children"), { ref: { kind: "path", rel: "Ordner" }, action: "children" });
  assert.deepEqual(parseRest("items/a$b!c:/rel/x.txt:/content"), { ref: { kind: "path", baseId: "a$b!c", rel: "rel/x.txt" }, action: "content" });
  assert.deepEqual(parseRest("items/a$b!c/versions/3/restoreVersion"), { ref: { kind: "id", id: "a$b!c" }, action: "versions/3/restoreVersion" });
  assert.deepEqual(parseRest("special/approot", "meineapp"), { ref: { kind: "path", rel: "Apps/meineapp" }, action: "" });
  assert.deepEqual(parseRest("recent"), { driveAction: "recent", action: "" });
});

test("GET /me/drive: durchgereicht und auf Graph-Felder normalisiert", async () => {
  f.on("GET", "/graph/v1.0/me/drive", {
    body: { id: D, driveType: "personal", name: "Alex", driveAlias: "personal/alex", owner: { user: { id: "u1", displayName: "Alex" } }, quota: { total: 100, used: 10, remaining: 90 }, root: { id: ROOT, webDavUrl: "https://x" } },
  });
  const r = await app.inject({ method: "GET", url: "/v1.0/me/drive" });
  assert.equal(r.statusCode, 200);
  const b = r.json();
  assert.equal(b.id, D);
  assert.equal(b.driveType, "business");
  assert.equal(b["@idiotencloud.driveType"], "personal");
  assert.deepEqual(b.quota, { total: 100, used: 10, remaining: 90, deleted: 0, state: "normal" });
  assert.equal(b.root.id, ROOT);
  assert.equal(b.driveAlias, undefined);
  assert.equal(f.calls[0].headers.authorization, "Bearer tok-oc");
});

test("GET /me/drives: Liste normalisiert, $top mit nextLink", async () => {
  f.on("GET", "/graph/v1.0/me/drives", { body: { value: [{ id: "a", driveType: "project" }, { id: "b", driveType: "personal" }] } });
  const r = await app.inject({ method: "GET", url: "/v1.0/me/drives?$top=1" });
  const b = r.json();
  assert.equal(b.value.length, 1);
  assert.equal(b.value[0].driveType, "documentLibrary");
  assert.match(decodeURIComponent(b["@odata.nextLink"]), /^https:\/\/graph\.test\/v1\.0\/me\/drives\?\$top=1&\$skip=1/);
});

test("Pfad-Adressierung /root:/Ordner/Datei.txt -> richtiger WebDAV-Pfad + driveItem", async () => {
  f.on("PROPFIND", `${SP}/Ordner/Datei.txt`, { status: 207, body: ms([{ href: `${SP}/Ordner/Datei.txt`, id: `${D}!f1`, parent: `${D}!o1`, size: 5, etag: '"abc"', spaceId: D }]) });
  const r = await app.inject({ method: "GET", url: "/v1.0/me/drive/root:/Ordner/Datei.txt" });
  assert.equal(r.statusCode, 200);
  const b = r.json();
  assert.equal(b.id, `${D}!f1`);
  assert.equal(b.name, "Datei.txt");
  assert.equal(b.size, 5);
  assert.equal(b.eTag, '"abc"');
  assert.deepEqual(b.parentReference, { driveId: D, id: `${D}!o1`, path: `/drives/${D}/root:/Ordner` });
  assert.equal(b.file.mimeType, "text/plain");
  assert.equal(b["@microsoft.graph.downloadUrl"], `https://graph.test/v1.0/drives/${encodeURIComponent(D)}/items/${encodeURIComponent(`${D}!f1`)}/content`);
  assert.equal(b.createdBy.user.displayName, "Alex Test");
  assert.equal(f.find("PROPFIND", `${SP}/Ordner/Datei.txt`)[0].headers.depth, "1");
});

test("Pfad relativ zu Element /items/{id}:/rel/pfad: und Umlaute", async () => {
  const p = `/remote.php/dav/spaces/${D}!o1/Unter/Bär.txt`;
  f.on("PROPFIND", p, { status: 207, body: ms([{ href: p, id: `${D}!f9` }]) });
  const r = await app.inject({ method: "GET", url: `/v1.0/drives/${D}/items/${D}!o1:/Unter/B%C3%A4r.txt:` });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().id, `${D}!f9`);
  assert.equal(r.json().name, "Bär.txt");
  assert.match(f.find("PROPFIND", p)[0].url, /Unter\/B%C3%A4r\.txt$/);
});

test("/root:/Ordner:/children mit $top -> Kinder + nextLink", async () => {
  f.on("PROPFIND", `${SP}/Ordner`, {
    status: 207,
    body: ms([
      { href: `${SP}/Ordner/`, id: `${D}!o1`, folder: true },
      { href: `${SP}/Ordner/a.txt`, id: `${D}!a` },
      { href: `${SP}/Ordner/b/`, id: `${D}!b`, folder: true },
    ]),
  });
  const r = await app.inject({ method: "GET", url: "/v1.0/me/drive/root:/Ordner:/children?$top=1" });
  const b = r.json();
  assert.equal(b.value.length, 1);
  assert.equal(b.value[0].name, "a.txt");
  assert.ok(decodeURIComponent(b["@odata.nextLink"]).includes("$skip=1"));
  const all = (await app.inject({ method: "GET", url: "/v1.0/me/drive/root:/Ordner:/children" })).json();
  assert.equal(all.value[1].folder.childCount, 0);
});

test("root/children: an LibreGraph durchgereicht, cTag + downloadUrl ergänzt", async () => {
  f.on("GET", `/graph/v1.0/drives/${D}/root/children`, { body: { value: [{ id: `${D}!x`, name: "x.pdf", eTag: '"1"', file: { mimeType: "application/pdf" }, size: 3 }, { id: `${D}!d`, name: "D", folder: { childCount: 2 } }] } });
  const r = await app.inject({ method: "GET", url: `/v1.0/drives/${D}/root/children` });
  const b = r.json();
  assert.equal(b.value[0].cTag, '"1"');
  assert.ok(b.value[0]["@microsoft.graph.downloadUrl"].endsWith("/content"));
  assert.equal(b.value[1].folder.childCount, 2);
});

test("PUT /items/{parent}:/{name}:/content -> WebDAV PUT, 201", async () => {
  const p = `/remote.php/dav/spaces/${D}!o1/neu.txt`;
  f.on("PUT", p, { status: 201 });
  f.on("PROPFIND", p, { status: 207, body: ms([{ href: p, id: `${D}!n1`, size: 5 }]) });
  const r = await app.inject({ method: "PUT", url: `/v1.0/drives/${D}/items/${D}!o1:/neu.txt:/content`, payload: "Hallo", headers: { "content-type": "text/plain" } });
  assert.equal(r.statusCode, 201);
  assert.equal(r.json().id, `${D}!n1`);
  const put = f.find("PUT", p)[0];
  assert.equal(put.body.toString(), "Hallo");
  assert.equal(put.headers["content-type"], "text/plain");
  assert.equal(put.headers.authorization, "Bearer tok-oc");
});

test("PUT /items/{id}/content ersetzt vorhandene Datei (200); conflictBehavior=fail setzt If-None-Match", async () => {
  const p = `/remote.php/dav/spaces/${D}!f1`;
  f.on("PUT", p, { status: 204 });
  f.on("PROPFIND", p, { status: 207, body: ms([{ href: p, id: `${D}!f1`, size: 3 }]) });
  const r = await app.inject({ method: "PUT", url: `/v1.0/me/drive/items/${D}!f1/content`, payload: Buffer.from([1, 2, 3]), headers: { "content-type": "application/octet-stream" } });
  assert.equal(r.statusCode, 200);
  assert.deepEqual([...f.find("PUT", p)[0].body], [1, 2, 3]);

  const q = `${SP}/x.txt`;
  f.on("PUT", q, { status: 412 });
  const r2 = await app.inject({ method: "PUT", url: "/v1.0/me/drive/root:/x.txt:/content?@microsoft.graph.conflictBehavior=fail", payload: "a", headers: { "content-type": "text/plain" } });
  assert.equal(r2.statusCode, 412);
  assert.equal(f.find("PUT", q)[0].headers["if-none-match"], "*");
});

test("Upload-Sitzung mit 2 Fragmenten -> TUS POST + 2x PATCH, 202 dann 201", async () => {
  const target = `${SP}/Ordner/gross.bin`;
  let done = false;
  f.on("PROPFIND", target, () => (done ? { status: 207, body: ms([{ href: target, id: `${D}!g1`, size: 10 }]) } : { status: 404 }));
  f.on("POST", `${SP}/Ordner`, { status: 201, headers: { location: "https://cloud.test/data/tus-123" } });
  const parts: Buffer[] = [];
  f.on("PATCH", "/data/tus-123", (c) => {
    parts.push(c.body);
    if (parts.length === 2) done = true;
    return { status: 204, headers: { "upload-offset": String(parts.reduce((n, p) => n + p.length, 0)) } };
  });
  const s = await app.inject({ method: "POST", url: "/v1.0/me/drive/root:/Ordner/gross.bin:/createUploadSession", payload: { item: { "@microsoft.graph.conflictBehavior": "replace" } } });
  assert.equal(s.statusCode, 200);
  const { uploadUrl, nextExpectedRanges } = s.json();
  assert.match(uploadUrl, /^https:\/\/graph\.test\/v1\.0\/uploadSessions\/[\w-]+$/);
  assert.deepEqual(nextExpectedRanges, ["0-"]);
  const path = new URL(uploadUrl).pathname;

  const r1 = await app.inject({ method: "PUT", url: path, payload: Buffer.from("01234"), headers: { "content-type": "application/octet-stream", "content-range": "bytes 0-4/10" } });
  assert.equal(r1.statusCode, 202);
  assert.deepEqual(r1.json().nextExpectedRanges, ["5-"]);
  const tusPost = f.find("POST", `${SP}/Ordner`)[0];
  assert.equal(tusPost.headers["upload-length"], "10");
  assert.equal(tusPost.headers["upload-metadata"], `filename ${Buffer.from("gross.bin").toString("base64")}`);

  const bad = await app.inject({ method: "PUT", url: path, payload: Buffer.from("xx"), headers: { "content-type": "application/octet-stream", "content-range": "bytes 7-8/10" } });
  assert.equal(bad.statusCode, 416);

  const r2 = await app.inject({ method: "PUT", url: path, payload: Buffer.from("56789"), headers: { "content-type": "application/octet-stream", "content-range": "bytes 5-9/10" } });
  assert.equal(r2.statusCode, 201);
  assert.equal(r2.json().id, `${D}!g1`);
  const patches = f.find("PATCH", "/data/tus-123");
  assert.deepEqual(patches.map((p) => p.headers["upload-offset"]), ["0", "5"]);
  assert.equal(Buffer.concat(parts).toString(), "0123456789");
  // Sitzung ist danach verbraucht
  assert.equal((await app.inject({ method: "GET", url: path })).statusCode, 404);
});

test("Uploads laufen als Datenstrom: einfacher Upload ungepuffert mit Länge, grosses Fragment in Stücken zu 10 MB", async () => {
  // einfacher Upload: der Körper erreicht OpenCloud als Datenstrom (nicht als Buffer), die Länge wird mitgegeben
  const { setFetch } = await import("../files/runtime.js");
  const arten: string[] = [];
  setFetch((u, init) => {
    if (init?.method === "PUT") arten.push(init.body instanceof ReadableStream ? `strom duplex=${(init as { duplex?: string }).duplex}` : typeof init.body);
    return f.fetch(u, init);
  });
  const p = `${SP}/strom.bin`;
  f.on("PUT", p, { status: 201 });
  f.on("PROPFIND", p, { status: 207, body: ms([{ href: p, id: `${D}!s1`, size: 3_000_000 }]) });
  const daten = Buffer.alloc(3_000_000, 7);
  const r = await app.inject({ method: "PUT", url: "/v1.0/me/drive/root:/strom.bin:/content", payload: daten, headers: { "content-type": "application/octet-stream" } });
  assert.equal(r.statusCode, 201, r.body);
  assert.deepEqual(arten, ["strom duplex=half"]);
  const put = f.find("PUT", p)[0];
  assert.equal(put.headers["content-length"], "3000000");
  assert.ok(put.body.equals(daten));

  // angekündigt mehr als 250 MB: 413, bevor irgendetwas an OpenCloud geht
  const gross = await app.inject({ method: "PUT", url: "/v1.0/me/drive/root:/riesig.bin:/content", payload: Buffer.from("abc"), headers: { "content-type": "application/octet-stream", "content-length": "300000000" } });
  assert.equal(gross.statusCode, 413);
  assert.equal(f.find("PUT", `${SP}/riesig.bin`).length, 0);

  // Upload-Sitzung: ein Fragment von 25 MB geht in drei Stücken (10 + 10 + 5 MB) weiter
  const target = `${SP}/teile.bin`;
  f.on("PROPFIND", target, { status: 404 });
  f.on("POST", SP, { status: 201, headers: { location: "https://cloud.test/data/tus-teile" } });
  const stuecke: { offset: string; len: number }[] = [];
  f.on("PATCH", "/data/tus-teile", (c) => {
    stuecke.push({ offset: c.headers["upload-offset"], len: c.body.length });
    return { status: 204, headers: { "upload-offset": String(Number(c.headers["upload-offset"]) + c.body.length), "oc-fileid": `${D}!t1` } };
  });
  const total = 25_000_000;
  const s = await app.inject({ method: "POST", url: "/v1.0/me/drive/root:/teile.bin:/createUploadSession", payload: { item: { fileSize: total } } });
  assert.equal(s.statusCode, 200, s.body);
  const path = new URL(s.json().uploadUrl).pathname;
  const hdr = (from: number, to: number) => ({ "content-type": "application/octet-stream", "content-range": `bytes ${from}-${to}/${total}` });
  // angekündigte und gelieferte Länge passen nicht: 400, nichts geht weiter
  const kurz = await app.inject({ method: "PUT", url: path, payload: Buffer.alloc(5), headers: hdr(0, total - 1) });
  assert.equal(kurz.statusCode, 400);
  assert.equal(stuecke.length, 0);
  const alles = await app.inject({ method: "PUT", url: path, payload: Buffer.alloc(total, 1), headers: hdr(0, total - 1) });
  assert.equal(alles.statusCode, 201, alles.body);
  assert.deepEqual(stuecke, [{ offset: "0", len: 10_000_000 }, { offset: "10000000", len: 10_000_000 }, { offset: "20000000", len: 5_000_000 }]);
});

test("Upload über eine echte Verbindung (nicht inject): Datenstrom kommt vollständig an, zu grosses JSON wird abgewiesen", async () => {
  const eigen = await buildApp();
  try {
    const adresse = await eigen.listen({ port: 0, host: "127.0.0.1" });
    const p = `${SP}/echt.bin`;
    f.on("PUT", p, { status: 201 });
    f.on("PROPFIND", p, { status: 207, body: ms([{ href: p, id: `${D}!e1`, size: 12_000_000 }]) });
    const daten = Buffer.alloc(12_000_000);
    for (let i = 0; i < daten.length; i += 4096) daten.writeUInt32LE(i, i);
    // globalThis.fetch: die Attrappe ersetzt nur den Abruf der Graph nach aussen, nicht diesen Client
    const r = await globalThis.fetch(`${adresse}/v1.0/me/drive/root:/echt.bin:/content`, { method: "PUT", body: daten, headers: { "content-type": "application/octet-stream" } });
    assert.equal(r.status, 201, await r.text());
    const put = f.find("PUT", p)[0];
    assert.equal(put.headers["content-length"], "12000000");
    assert.ok(put.body.equals(daten));
    // gestückelt gesendet (ohne Content-Length): kommt ebenso an
    const q = `${SP}/chunked.bin`;
    f.on("PUT", q, { status: 201 });
    f.on("PROPFIND", q, { status: 207, body: ms([{ href: q, id: `${D}!e2`, size: 5 }]) });
    const strom = new ReadableStream({ start(c) { c.enqueue(Buffer.from("Hal")); c.enqueue(Buffer.from("lo")); c.close(); } });
    const r2 = await globalThis.fetch(`${adresse}/v1.0/me/drive/root:/chunked.bin:/content`, { method: "PUT", body: strom, duplex: "half", headers: { "content-type": "text/plain" } } as RequestInit);
    assert.equal(r2.status, 201, await r2.text());
    assert.equal(f.find("PUT", q)[0].body.toString(), "Hallo");
    assert.equal(f.find("PUT", q)[0].headers["content-length"], undefined);
    const r3 = await globalThis.fetch(`${adresse}/v1.0/me/drive/root/children`, { method: "POST", body: JSON.stringify({ name: "x".repeat(1_100_000), folder: {} }), headers: { "content-type": "application/json" } });
    assert.equal(r3.status, 413);
    await r3.arrayBuffer();
  } finally {
    await eigen.close();
  }
});

test("JSON-Körper der Datei-Routen: höchstens 1 MB (413), kein Puffern bis 260 MB mehr", async () => {
  const r = await app.inject({ method: "POST", url: "/v1.0/me/drive/root/children", payload: JSON.stringify({ name: "x".repeat(1_100_000), folder: {} }), headers: { "content-type": "application/json" } });
  assert.equal(r.statusCode, 413, r.body);
  assert.equal(f.calls.filter((c) => c.method === "MKCOL").length, 0);
});

test("Datei-Upload-Sitzung endet mit der Anmeldung, mit der sie angelegt wurde", async () => {
  const sessions = await import("../lib/sessions.js");
  const { kv } = await import("../lib/store.js");
  const { setAuthenticator } = await import("../files/runtime.js");
  const { testCaller } = await import("../files/testing.js");
  // Sitzungsverwaltung "eingerichtet" (sessionEnded prüft sonst nichts); nur touch wird hier gebraucht
  sessions.setUserSessions({ touch: async () => undefined } as unknown as InstanceType<typeof sessions.UserSessions>);
  try {
    setAuthenticator(async () => ({ ...testCaller, claims: { ...testCaller.claims, sid: "sid-datei-1", iat: Math.floor(Date.now() / 1000) } }));
    const target = `${SP}/ende.bin`;
    f.on("PROPFIND", target, { status: 404 });
    f.on("POST", SP, { status: 201, headers: { location: "https://cloud.test/data/tus-ende" } });
    f.on("PATCH", "/data/tus-ende", (c) => ({ status: 204, headers: { "upload-offset": String(Number(c.headers["upload-offset"]) + c.body.length) } }));
    f.on("DELETE", "/data/tus-ende", { status: 204 });
    const s = await app.inject({ method: "POST", url: "/v1.0/me/drive/root:/ende.bin:/createUploadSession", payload: { item: { fileSize: 10 } } });
    assert.equal(s.statusCode, 200, s.body);
    const path = new URL(s.json().uploadUrl).pathname;
    const put = (from: number, data: string) => app.inject({ method: "PUT", url: path, payload: Buffer.from(data), headers: { "content-type": "application/octet-stream", "content-range": `bytes ${from}-${from + data.length - 1}/10` } });
    assert.equal((await put(0, "01234")).statusCode, 202);
    // abgemeldet (Back-Channel-Logout vermerkt die sid); der kurze Merker "nicht beendet" ist abgelaufen
    await kv().put(sessions.ENDED_NS, "sid:sid-datei-1", { at: Math.floor(Date.now() / 1000), anlass: "test" }, 600);
    sessions.clearEndedCache();
    const nach = await put(5, "56789");
    assert.equal(nach.statusCode, 401, nach.body);
    assert.equal(f.find("PATCH", "/data/tus-ende").length, 1, "nach dem Abmelden geht nichts mehr an OpenCloud");
    assert.equal(f.find("DELETE", "/data/tus-ende").length, 1, "der angefangene Upload wird bei OpenCloud verworfen");
    assert.equal((await app.inject({ method: "GET", url: path })).statusCode, 404, "Sitzung verworfen");
  } finally {
    sessions.setUserSessions(undefined);
    sessions.clearEndedCache();
  }
});

test("copy -> WebDAV COPY, 202 + Location, Monitor meldet completed", async () => {
  const src = `/remote.php/dav/spaces/${D}!f1`;
  const dest = `/remote.php/dav/spaces/${D}!o2/Kopie.txt`;
  f.on("COPY", src, { status: 201 });
  f.on("PROPFIND", dest, { status: 207, body: ms([{ href: dest, id: `${D}!k1` }]) });
  const r = await app.inject({ method: "POST", url: `/v1.0/me/drive/items/${D}!f1/copy`, payload: { parentReference: { driveId: D, id: `${D}!o2` }, name: "Kopie.txt" } });
  assert.equal(r.statusCode, 202);
  const loc = r.headers.location as string;
  assert.match(loc, /^https:\/\/graph\.test\/v1\.0\/monitor\//);
  const c = f.find("COPY", src)[0];
  assert.equal(c.headers.destination, `https://cloud.test${dest}`);
  assert.equal(c.headers.overwrite, "F");
  const m = await app.inject({ method: "GET", url: new URL(loc).pathname });
  assert.equal(m.statusCode, 200);
  assert.equal(m.json().status, "completed");
  assert.equal(m.json().resourceId, `${D}!k1`);
});

test("versions: Liste aus meta/{id}/v und restoreVersion per COPY", async () => {
  const p = `/remote.php/dav/spaces/${D}!f1`;
  const meta = `/remote.php/dav/meta/${D}!f1/v`;
  f.on("PROPFIND", p, { status: 207, body: ms([{ href: p, id: `${D}!f1`, size: 30, mtime: "2026-11-01T12:00:00Z" }]) });
  f.on("PROPFIND", meta, {
    status: 207,
    body: ms([
      { href: `${meta}/`, folder: true },
      { href: `${meta}/v1`, size: 10, mtime: "2026-10-01T12:00:00Z" },
      { href: `${meta}/v2`, size: 20, mtime: "2026-10-15T12:00:00Z" },
    ]),
  });
  const r = await app.inject({ method: "GET", url: `/v1.0/me/drive/items/${D}!f1/versions` });
  const v = r.json().value;
  assert.deepEqual(v.map((x: { id: string }) => x.id), ["current", "v2", "v1"]);
  assert.equal(v[1].size, 20);

  f.on("COPY", `${meta}/v1`, { status: 204 });
  const rr = await app.inject({ method: "POST", url: `/v1.0/me/drive/items/${D}!f1/versions/v1/restoreVersion` });
  assert.equal(rr.statusCode, 204);
  assert.equal(f.find("COPY", `${meta}/v1`)[0].headers.destination, `https://cloud.test${p}`);
});

test("delta: erst alles, dann neu/geändert/gelöscht über deltaToken", async () => {
  const tree = (v: "a" | "b") =>
    v === "a"
      ? [
          { href: `${SP}/`, id: ROOT, folder: true, etag: '"r1"' },
          { href: `${SP}/A/`, id: `${D}!A`, folder: true, etag: '"A1"' },
          { href: `${SP}/alt.txt`, id: `${D}!alt`, etag: '"x1"' },
          { href: `${SP}/weg.txt`, id: `${D}!weg`, etag: '"w1"' },
        ]
      : [
          { href: `${SP}/`, id: ROOT, folder: true, etag: '"r2"' },
          { href: `${SP}/A/`, id: `${D}!A`, folder: true, etag: '"A1"' },
          { href: `${SP}/alt.txt`, id: `${D}!alt`, etag: '"x2"' },
          { href: `${SP}/neu.txt`, id: `${D}!neu`, etag: '"n1"' },
        ];
  let stand: "a" | "b" = "a";
  f.on("PROPFIND", SP, () => ({ status: 207, body: ms(tree(stand)) }));
  f.on("PROPFIND", `${SP}/A/`, { status: 207, body: ms([{ href: `${SP}/A/`, id: `${D}!A`, folder: true, etag: '"A1"' }]) });

  const r1 = (await app.inject({ method: "GET", url: "/v1.0/me/drive/root/delta" })).json();
  assert.equal(r1.value.length, 4);
  assert.ok(r1.value.find((i: { root?: object }) => i.root));
  const link = new URL(r1["@odata.deltaLink"]);
  assert.equal(link.pathname, "/v1.0/me/drive/root/delta");

  stand = "b";
  const r2 = (await app.inject({ method: "GET", url: link.pathname + link.search })).json();
  const ids = r2.value.map((i: { id: string }) => i.id).sort();
  assert.deepEqual(ids, [ROOT, `${D}!alt`, `${D}!neu`, `${D}!weg`].sort());
  assert.deepEqual(r2.value.find((i: { id: string }) => i.id === `${D}!weg`).deleted, {});
  assert.equal(r2.value.find((i: { id: string }) => i.id === `${D}!A`), undefined);

  const r3 = (await app.inject({ method: "GET", url: "/v1.0/me/drive/root/delta?token=latest" })).json();
  assert.equal(r3.value.length, 0);
  assert.ok(r3["@odata.deltaLink"]);
  const kaputt = await app.inject({ method: "GET", url: "/v1.0/me/drive/root/delta?token=quatsch" });
  assert.equal(kaputt.statusCode, 400);
});

test("createLink: an LibreGraph v1beta1 durchgereicht (Körper unverändert), 201", async () => {
  const lg = `/graph/v1beta1/drives/${D}/items/${D}!f1/createLink`;
  f.on("POST", lg, { body: { id: "perm1", roles: [], link: { type: "view", webUrl: "https://cloud.test/s/abc" } } });
  const r = await app.inject({ method: "POST", url: `/v1.0/me/drive/items/${D}!f1/createLink`, payload: { type: "view", scope: "anonymous" } });
  assert.equal(r.statusCode, 201);
  assert.equal(r.json().link.webUrl, "https://cloud.test/s/abc");
  assert.deepEqual(JSON.parse(f.find("POST", lg)[0].body.toString()), { type: "view", scope: "anonymous" });
});

test("permissions + invite durchgereicht", async () => {
  const base = `/graph/v1beta1/drives/${D}/items/${D}!f1`;
  f.on("GET", `${base}/permissions`, { body: { value: [{ id: "p1" }], "@libre.graph.permissions.actions.allowedValues": [] } });
  f.on("POST", `${base}/invite`, { body: { value: [{ id: "p2" }] } });
  f.on("DELETE", `${base}/permissions/p1`, { status: 204 });
  const r = await app.inject({ method: "GET", url: `/v1.0/me/drive/items/${D}!f1/permissions` });
  assert.deepEqual(r.json().value, [{ id: "p1" }]);
  const i = await app.inject({ method: "POST", url: `/v1.0/me/drive/items/${D}!f1/invite`, payload: { recipients: [{ objectId: "u2" }], roles: ["read"] } });
  assert.equal(i.json().value[0].id, "p2");
  const d = await app.inject({ method: "DELETE", url: `/v1.0/me/drive/items/${D}!f1/permissions/p1` });
  assert.equal(d.statusCode, 204);
});

test("POST children: Ordner anlegen, conflictBehavior fail -> 409, rename -> freier Name", async () => {
  f.on("PROPFIND", `${SP}/Neu`, { status: 207, body: ms([{ href: `${SP}/Neu/`, id: `${D}!neu`, folder: true }]) });
  f.on("PROPFIND", `${SP}/Neu 1`, () => (f.find("MKCOL", `${SP}/Neu 1`).length ? { status: 207, body: ms([{ href: `${SP}/Neu 1/`, id: `${D}!neu1`, folder: true }]) } : { status: 404 }));
  f.on("MKCOL", `${SP}/Neu 1`, { status: 201 });
  const r1 = await app.inject({ method: "POST", url: "/v1.0/me/drive/root/children", payload: { name: "Neu", folder: {} } });
  assert.equal(r1.statusCode, 409);
  assert.equal(r1.json().error.code, "nameAlreadyExists");
  const r2 = await app.inject({ method: "POST", url: "/v1.0/me/drive/root/children", payload: { name: "Neu", folder: {}, "@microsoft.graph.conflictBehavior": "rename" } });
  assert.equal(r2.statusCode, 201);
  assert.equal(r2.json().name, "Neu 1");
  assert.ok(r2.json().folder);
});

test("PATCH: umbenennen per WebDAV MOVE", async () => {
  const src = `${SP}/alt.txt`;
  const dest = `${SP}/neu.txt`;
  f.on("MOVE", src, { status: 201 });
  f.on("PROPFIND", dest, { status: 207, body: ms([{ href: dest, id: `${D}!f1` }]) });
  const r = await app.inject({ method: "PATCH", url: "/v1.0/me/drive/root:/alt.txt", payload: { name: "neu.txt" } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().name, "neu.txt");
  assert.equal(f.find("MOVE", src)[0].headers.destination, `https://cloud.test${dest}`);
});

test("DELETE, special/documents und thumbnails", async () => {
  f.on("DELETE", `/remote.php/dav/spaces/${D}!f1`, { status: 204 });
  assert.equal((await app.inject({ method: "DELETE", url: `/v1.0/me/drive/items/${D}!f1` })).statusCode, 204);

  f.on("PROPFIND", `${SP}/Dokumente`, { status: 207, body: ms([{ href: `${SP}/Dokumente/`, id: `${D}!doc`, folder: true }]) });
  const s = await app.inject({ method: "GET", url: "/v1.0/me/drive/special/documents" });
  assert.equal(s.json().id, `${D}!doc`);

  const p = `/remote.php/dav/spaces/${D}!f1`;
  f.on("PROPFIND", p, { status: 207, body: ms([{ href: p, id: `${D}!f1`, etag: '"e7"' }]) });
  const t = (await app.inject({ method: "GET", url: `/v1.0/me/drive/items/${D}!f1/thumbnails` })).json();
  assert.equal(t.value[0].medium.url, `https://cloud.test${p}?preview=1&x=176&y=176&a=1&c=e7`);
});

test("search(q='…') -> WebDAV REPORT; POST /search/query für driveItem", async () => {
  f.on("REPORT", SP, { status: 207, body: ms([{ href: `${SP}/Bericht.pdf`, id: `${D}!b` }]) });
  const r = await app.inject({ method: "GET", url: "/v1.0/me/drive/root/search(q='Bericht')" });
  assert.equal(r.json().value[0].name, "Bericht.pdf");
  assert.match(f.find("REPORT", SP)[0].body.toString(), /<oc:pattern>Bericht<\/oc:pattern>/);
  const q = await app.inject({ method: "POST", url: "/v1.0/search/query", payload: { requests: [{ entityTypes: ["driveItem"], query: { queryString: "Bericht" } }] } });
  const hc = q.json().value[0].hitsContainers[0];
  assert.equal(hc.total, 1);
  assert.equal(hc.hits[0].resource["@odata.type"], "#microsoft.graph.driveItem");
});

test("GET content: Durchstrom mit Content-Type", async () => {
  f.on("GET", `/remote.php/dav/spaces/${D}!f1`, { body: "Inhalt", headers: { "content-type": "text/plain", etag: '"e"' } });
  const r = await app.inject({ method: "GET", url: `/v1.0/me/drive/items/${D}!f1/content` });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body, "Inhalt");
  assert.equal(r.headers["content-type"], "text/plain");
});

test("Fehler der Gegenstelle im Graph-Format (404 -> itemNotFound)", async () => {
  f.on("PROPFIND", `${SP}/fehlt.txt`, { status: 404, body: "<d:error><s:message>weg</s:message></d:error>" });
  const r = await app.inject({ method: "GET", url: "/v1.0/me/drive/root:/fehlt.txt" });
  assert.equal(r.statusCode, 404);
  assert.equal(r.json().error.code, "itemNotFound");
});

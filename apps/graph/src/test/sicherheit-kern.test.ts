// Sicherheits-Audit (Kern): jeder Test stellt einen Angriffsweg nach und wäre ohne die Behebung rot.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.PUBLIC_URL = "https://graph.test";
process.env.MAIL_UPLOAD_DIR = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "igraph-sec-kern-"));
const { buildApp } = await import("../app.js");
const { setAuthOverride } = await import("../auth.js");
const { MemoryKv, setKvStore } = await import("../lib/store.js");
const { setMailTestHooks, resetMailHooks } = await import("../mail/context.js");
const { FakeMailBackend } = await import("../mail/fake.js");
const { looksLikeHtml, stripTags } = await import("../mail/html.js");
const { buildReply } = await import("../mail/compose.js");
const { parseMime } = await import("../mail/convert.js");
const { installFakes } = await import("../files/testing.js");
const { setAuthenticator, setFetch } = await import("../files/runtime.js");
const { OpenCloud, encSeg, spacePath } = await import("../files/opencloud.js");
const { innerBatchUrl } = await import("../routes/batch.js");
type Caller = import("../auth.js").Caller;
type FastifyRequest = import("fastify").FastifyRequest;

const user: Caller = {
  id: "aaaaaaaa-0000-0000-0000-000000000001", username: "graph-test", email: "graph-test@wolke.example", name: "Graph Test",
  groups: [], scopes: [], token: "tok-user", claims: { sub: "aaaaaaaa-0000-0000-0000-000000000001" },
};

const app = await buildApp();
after(async () => { await app.close(); setAuthenticator(undefined); resetMailHooks(); setFetch(undefined); });
beforeEach(() => { setKvStore(new MemoryKv()); setAuthenticator(undefined); setFetch(undefined); resetMailHooks(); });

/** Laufzeit von f in Millisekunden */
function dauer(f: () => unknown): number {
  const t = performance.now();
  f();
  return performance.now() - t;
}

// ---------------------------------------------------------------- 1: Körper vor der Anmeldeprüfung

test("ohne Token wird kein grosser Körper gelesen: 401 statt 413 (Mail-JSON, Datei-Upload)", async () => {
  // 6 MB JSON an eine Mail-Route (Grenze dort 5 MB): früher las Fastify den Körper und meldete 413
  const gross = JSON.stringify({ message: { subject: "x", body: { content: "a".repeat(6 * 1024 * 1024) } } });
  let r = await app.inject({ method: "POST", url: "/v1.0/me/sendMail", payload: gross, headers: { "content-type": "application/json" } });
  assert.equal(r.statusCode, 401);
  assert.equal(r.json().error.code, "InvalidAuthenticationToken");
  // Datei-Upload mit angekündigten 300 MB (Grenze 260 MB): früher 413 aus dem Körper-Zerleger, also nach der Annahme
  r = await app.inject({ method: "PUT", url: "/v1.0/me/drive/root:/x:/content", payload: Buffer.from("abc"), headers: { "content-type": "application/octet-stream", "content-length": "300000000" } });
  assert.equal(r.statusCode, 401);
  // ungültiges Token: ebenfalls vor dem Körper
  r = await app.inject({ method: "POST", url: "/v1.0/me/sendMail", payload: gross, headers: { "content-type": "application/json", authorization: "Bearer kaputt" } });
  assert.equal(r.statusCode, 401);
  // kleine Anfragen ohne Token: wie bisher 401 aus der Route
  r = await app.inject({ method: "POST", url: "/v1.0/me/sendMail", payload: { message: {} } });
  assert.equal(r.statusCode, 401);
});

test("Upload-Fragmente: unbekannte Sitzung wird vor dem Körper abgelehnt (404 statt 413)", async () => {
  let r = await app.inject({ method: "PUT", url: "/v1.0/attachmentSessions/gibtsnicht", payload: Buffer.alloc(6 * 1024 * 1024), headers: { "content-type": "application/octet-stream", "content-range": "bytes 0-1/2" } });
  assert.equal(r.statusCode, 404);
  r = await app.inject({ method: "PUT", url: "/v1.0/uploadSessions/gibtsnicht", payload: Buffer.from("abc"), headers: { "content-type": "application/octet-stream", "content-length": "300000000" } });
  assert.equal(r.statusCode, 404);
});

// ---------------------------------------------------------------- 2: quadratische Muster auf Mail-HTML

test("HTML -> Text läuft linear: 1 MB '<' ohne '>' in Millisekunden, Ergebnis wie die alten Muster", () => {
  const alt = (h: string) => h.replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ");
  for (const s of [
    "<p>Hallo <b>Welt</b></p>", "a < b und c > d", "<>leer<>", "<style>p{}</style>Text<STYLE x>q</Style >rest</style>ende", "<style>offen <b>x</b>",
    "kein Tag", "<a href='x>y'>z</a>", "<<<a>b", "x<style", "",
  ]) assert.equal(stripTags(s, " ", true), alt(s), s);
  assert.equal(stripTags("a<br>b<i>c</i>", ""), "abc");
  for (const [s, html] of [["<p>x</p>", true], ["a < b", false], ["<1>", false], ["x <b", false], ["> <b", false], ["<b >", true], ["<a>", true], ["<a", false]] as const)
    assert.equal(looksLikeHtml(s), html, s);
  const mb = 1024 * 1024;
  assert.ok(dauer(() => stripTags("<".repeat(mb), " ", true)) < 1000, "1 MB '<'");
  assert.ok(dauer(() => stripTags("<style ".repeat(mb / 7), " ", true)) < 1000, "viele <style ohne Ende");
  assert.ok(dauer(() => stripTags("<style></x".repeat(mb / 10), " ", true)) < 1000, "viele </ ohne </style>");
  assert.ok(dauer(() => looksLikeHtml("<a".repeat(mb / 2))) < 1000, "viele <a ohne >");
});

test("Antwort mit 1 MB '<a' als comment und Suche über eine Mail mit 1 MB '<' blockieren nicht", async () => {
  const orig = await parseMime(Buffer.from("From: a@example.org\r\nTo: b@example.org\r\nSubject: x\r\nMessage-ID: <1@example.org>\r\n\r\nHallo\r\n"));
  assert.ok(dauer(() => buildReply(orig, "reply", "b@example.org", "<a".repeat(512 * 1024))) < 2000);

  const fake = new FakeMailBackend(user.email);
  setAuthOverride(async () => user);
  setMailTestHooks({ auth: async () => user, backend: async () => fake, contacts: async () => [] });
  const zeilen = Array.from({ length: 1100 }, () => "<".repeat(950)).join("\r\n"); // rund 1 MB, ohne ein einziges ">"
  fake.put("INBOX", `From: Boese <boese@example.org>\r\nTo: ${user.email}\r\nSubject: Rechnung\r\nMessage-ID: <b@example.org>\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${zeilen}\r\n`);
  const t = performance.now();
  const r = await app.inject({ method: "POST", url: "/v1.0/search/query", payload: { requests: [{ entityTypes: ["message"], query: { queryString: "Rechnung" } }] } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().value[0].hitsContainers[0].total, 1);
  assert.ok(performance.now() - t < 10_000, `Suche brauchte ${Math.round(performance.now() - t)} ms`);
});

// ---------------------------------------------------------------- 4: $batch

test("$batch: innere Adresse – Tabulator, .., kodierte Punkte/Schrägstriche, Backslash, Fragment werden abgelehnt", async () => {
  assert.equal(innerBatchUrl("/me/messages?$top=1"), "/v1.0/me/messages?$top=1");
  assert.equal(innerBatchUrl("v1.0/me/mailFolders('inbox')/messages"), "/v1.0/me/mailFolders('inbox')/messages");
  for (const u of [
    "/$ba\tch", "/v1.0/$bat\nch", "/v1.0/../internal/v1/sessions/me", "/me/../../readyz", "/me/%2e%2e/%2E%2e/mcp", "/me/..%2f..%2finternal/v1/x",
    "/me\\..\\..\\internal", "/me/%5c..%5cinternal", "//evil.example/x", "/me//messages", "/me/./messages", "/me/messages#/x", " /me", "/me\u0000",
    "/$batch", "/v1.0/$batch", "/%24batch", "/v1.0/$batch/",
  ]) {
    assert.throws(() => innerBatchUrl(u), (e: { status: number }) => e.status === 400, JSON.stringify(u));
    const r = await app.inject({ method: "POST", url: "/v1.0/$batch", payload: { requests: [{ id: "1", method: "GET", url: u }] } });
    assert.equal(r.statusCode, 400, JSON.stringify(u));
  }
});

test("$batch: Kopfzeilen der Teilanfrage nur von der Positivliste, dependsOn ohne Kreis und mit richtigen Typen", async () => {
  const gesehen: Record<string, unknown>[] = [];
  setAuthOverride(async (req: FastifyRequest) => { if (req.url.startsWith("/v1.0/me")) gesehen.push({ ...req.headers }); return user; });
  const r = await app.inject({
    method: "POST", url: "/v1.0/$batch", headers: { authorization: "Bearer aussen" },
    payload: { requests: [{ id: "1", method: "GET", url: "/me", headers: {
      "X-Graph-Internal-Secret": "geraten", "x-graph-inner": "geraten", Authorization: "Bearer innen", Cookie: "a=b", Host: "intern", "X-Forwarded-For": "10.0.0.1",
      Prefer: "return=minimal", "Accept-Language": "de", "If-Match": "*", ConsistencyLevel: "eventual",
    } }] },
  });
  assert.equal(r.statusCode, 200);
  const innen = gesehen.find((h) => h.prefer === "return=minimal");
  assert.ok(innen, "Teilanfrage kam an");
  for (const k of ["x-graph-internal-secret", "x-graph-inner", "cookie", "x-forwarded-for"]) assert.equal(innen[k], undefined, k);
  assert.equal(innen.authorization, "Bearer aussen");
  assert.notEqual(innen.host, "intern");
  assert.equal(innen["accept-language"], "de");
  assert.equal(innen["if-match"], "*");
  assert.equal(innen.consistencylevel, "eventual");

  const batch = (requests: unknown[]) => app.inject({ method: "POST", url: "/v1.0/$batch", payload: { requests } });
  assert.equal((await batch([{ id: "a", method: "GET", url: "/me", dependsOn: ["b"] }, { id: "b", method: "GET", url: "/me", dependsOn: ["a"] }])).statusCode, 400, "Kreis");
  assert.equal((await batch([{ id: "a", method: "GET", url: "/me", dependsOn: ["a"] }])).statusCode, 400, "Selbstbezug");
  assert.equal((await batch([{ id: "a", method: "GET", url: "/me", dependsOn: "a" }])).statusCode, 400, "dependsOn ist keine Liste");
  assert.equal((await batch([{ id: "a", method: "GET", url: "/me", headers: "x" }])).statusCode, 400, "headers ist kein Objekt");
  assert.equal((await batch([{ id: "a", method: "GET", url: { x: 1 } }])).statusCode, 400, "url ist keine Zeichenkette");
  assert.equal((await batch([null])).statusCode, 400, "Eintrag ist kein Objekt");
  assert.equal((await batch([{ id: "a", method: "TRACE", url: "/me" }])).statusCode, 400, "Methode");
});

// ---------------------------------------------------------------- 8: Dateien, ".." im Pfad

test("Dateien: '..' im Pfad, im Namen oder im Ziel verlässt den Space nicht (400, kein Aufruf an OpenCloud)", async () => {
  const f = installFakes();
  const D = "st$sp";
  f.on("GET", "/graph/v1.0/me/drive", { body: { id: D, driveType: "personal", root: { id: `${D}!sp` } } });
  const fremd = () => f.calls.filter((c) => !c.path.startsWith(`/remote.php/dav/spaces/${D}`) && c.path !== "/graph/v1.0/me/drive");
  for (const [method, url, payload] of [
    ["GET", "/v1.0/me/drive/root:/..%2F..%2F..%2F..%2Fgraph%2Fv1.0%2Fusers:/content"],
    ["GET", "/v1.0/me/drive/root:/a%2F..%2F..%2F..%2Fb:/children"],
    ["DELETE", "/v1.0/me/drive/root:/..%2Fx"],
    ["GET", "/v1.0/me/drive/items/..:/x"],
    ["POST", "/v1.0/me/drive/root/children", { name: "..", folder: {} }],
    ["PATCH", "/v1.0/me/drive/root:/a.txt", { name: ".." }],
    ["PATCH", "/v1.0/me/drive/root:/a.txt", { parentReference: { path: "/drive/root:/../../x" } }],
    ["POST", "/v1.0/me/drive/root:/a.txt:/copy", { parentReference: { path: "/drive/root:/b/../../.." }, name: "c" }],
  ] as const) {
    const r = await app.inject({ method, url, ...(payload ? { payload } : {}) });
    assert.ok(r.statusCode === 400 || r.statusCode === 404, `${method} ${url} -> ${r.statusCode}`);
    assert.deepEqual(fremd().map((c) => `${c.method} ${c.url}`), [], `${method} ${url}`);
  }
  assert.throws(() => encSeg(".."), (e: { status: number }) => e.status === 400);
  assert.throws(() => encSeg("a\\..\\b"), (e: { status: number }) => e.status === 400);
  assert.throws(() => spacePath(D, "a/./b"), (e: { status: number }) => e.status === 400);
  assert.equal(spacePath(D, "a..b/..c/d."), `/remote.php/dav/spaces/${D}/a..b/..c/d.`);
  // zweite Schranke: fertige Adresse ausserhalb der DAV-Bäume bzw. auf einem anderen Host -> kein Aufruf mit Token
  const oc = new OpenCloud({ baseUrl: "https://cloud.test", token: "tok" });
  const vorher = f.calls.length;
  await assert.rejects(oc.dav("GET", "/remote.php/dav/spaces/x/../../../../graph/v1.0/users"), (e: { status: number }) => e.status === 400);
  await assert.rejects(oc.dav("GET", "https://evil.example/remote.php/dav/spaces/x"), (e: { status: number }) => e.status === 400);
  await assert.rejects(oc.graph("GET", "/../../remote.php/x"), (e: { status: number }) => e.status === 400);
  assert.equal(f.calls.length, vorher);
});

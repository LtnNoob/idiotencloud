// Echt-Test des Mail-Bereichs gegen Mailcow (Dovecot/Postfix/Pigeonhole). NICHT Teil von `npm test`.
// Aufruf: npm run test:real:mail  (Umgebung: MAIL_HOST, GRAPH_TEST_USER, GRAPH_TEST_PASS – App-Passwort mit
// imap/smtp/sieve). Sendet nur an das Testpostfach selbst und räumt alles wieder ab, was er anlegt.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const HOST = process.env.MAIL_HOST;
const USER = process.env.GRAPH_TEST_USER;
const PASS = process.env.GRAPH_TEST_PASS;
const skip = !HOST || !USER || !PASS ? "MAIL_HOST/GRAPH_TEST_USER/GRAPH_TEST_PASS fehlen" : false;
if (USER && USER !== "graph-test@wolke.example") throw new Error("Echt-Test nur mit dem Testpostfach graph-test@wolke.example");

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.MAIL_UPLOAD_DIR = mkdtempSync(path.join(os.tmpdir(), "igraph-mail-real-"));
process.env.LOG_LEVEL ??= "warn";

const { buildApp } = await import("../app.js");
const { setAuthOverride } = await import("../auth.js");
const { setMailTestHooks } = await import("../mail/context.js");
const { ImapBackend } = await import("../mail/imap.js");
const { ManageSieve } = await import("../mail/managesieve.js");
const { ManageSieveRepo, SieveSettingsStore, GRAPH_SCRIPT, GRAPH_FOREIGN_COPY } = await import("../mail/sieve.js");

const RUN = `igm${Date.now().toString(36)}`;
const access = { host: HOST ?? "", imapPort: 993, smtpPort: 587, user: USER ?? "", pass: PASS ?? "", secure: true };
const sieveOpts = { host: HOST ?? "", port: 4190, user: USER ?? "", pass: PASS ?? "" };
const caller = { id: "graph-test-real", username: "graph-test", email: USER, name: "Graph Test", groups: [], scopes: [], token: "t", claims: {} };
const me = { emailAddress: { address: USER ?? "", name: "Graph Test" } };

let app: Awaited<ReturnType<typeof buildApp>>;
const timings: string[] = [];
let initialScripts: { name: string; active: boolean }[] = [];

async function req(method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) {
  const t = Date.now();
  const r = await app.inject({ method: method as "GET", url, headers, ...(payload !== undefined ? { payload: payload as object } : {}) });
  timings.push(`${method} ${url.split("?")[0].slice(0, 60)} ${r.statusCode} ${Date.now() - t}ms`);
  if (r.statusCode >= 500) console.log("FEHLER", method, url, r.body.slice(0, 500));
  return r;
}
const get = (url: string, h?: Record<string, string>) => req("GET", url, undefined, h);

async function waitFor<T>(what: string, fn: () => Promise<T | undefined>, ms = 120_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch((e) => { console.log(what, (e as Error).message); return undefined; });
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`Zeitüberschreitung: ${what}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

type Msg = { id: string; subject: string; hasAttachments: boolean; isRead: boolean; parentFolderId: string; flag: { flagStatus: string }; categories: string[] };
const enc = (s: string) => encodeURIComponent(s);
async function findInFolder(folder: string, subject: string): Promise<Msg | undefined> {
  const r = await get(`/v1.0/me/mailFolders/${folder}/messages?$filter=${enc(`contains(subject,'${subject}')`)}&$top=50`);
  assert.equal(r.statusCode, 200, r.body);
  return (r.json().value as Msg[]).find((m) => m.subject === subject);
}

const bytes = (n: number) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = (i * 131 + 17) & 0xff; return b; };

before(async () => {
  if (skip) return;
  app = await buildApp();
  setAuthOverride(async () => caller);
  setMailTestHooks({
    auth: async () => caller,
    backend: async () => new ImapBackend(access),
    settings: async () => new SieveSettingsStore(new ManageSieveRepo(sieveOpts), access.user),
  });
});

test("IMAP direkt: Ordner, Status, Suche, Änderungen seit (auch leerer Ordner)", { skip }, async () => {
  const mb = new ImapBackend(access);
  try {
    const fs = await mb.listFolders();
    const paths = fs.map((f) => `${f.path}${f.specialUse ? `(${f.specialUse})` : ""}`);
    console.log("Ordner:", paths.join(", "));
    assert.ok(fs.some((f) => f.path === "INBOX"));
    const st = await mb.status("INBOX");
    assert.ok(st.uidValidity > 0);
    assert.ok(st.highestModseq !== undefined, "CONDSTORE erwartet");
    await mb.createFolder(`${RUN}-leer`);
    const s2 = await mb.status(`${RUN}-leer`);
    assert.equal(s2.messages, 0);
    assert.deepEqual(await mb.changedSince(`${RUN}-leer`, 1), []);
    assert.deepEqual(await mb.search(`${RUN}-leer`, { all: true }), []);
    await mb.deleteFolder(`${RUN}-leer`);
  } finally {
    await mb.close();
  }
});

test("Pool: wiederverwendete Verbindung sieht neue und gelöschte Nachrichten anderer Sitzungen (NOOP-Abgleich)", { skip }, async () => {
  // Dovecot gleicht eine ausgewählte Mailbox bei UID SEARCH/FETCH/STATUS nicht ab: ohne NOOP sähe die
  // ruhende Verbindung weder neu eingegangene noch anderswo gelöschte Nachrichten.
  const raw = Buffer.from(`From: ${USER}\r\nTo: ${USER}\r\nSubject: ${RUN} Pool\r\nMessage-ID: <${RUN}.pool@wolke.example>\r\n\r\nx\r\n`);
  const a = new ImapBackend(access);
  const b = new ImapBackend(access);
  let uid = 0;
  try {
    await a.search("INBOX", { all: true }); // A wählt INBOX aus und ist belegt
    const before = await a.status("INBOX");
    await b.listFolders(); // B holt sich jetzt eine eigene Verbindung (A ist belegt) und behält sie
    await a.close(); // A ruht mit ausgewähltem INBOX im Pool
    uid = (await b.append("INBOX", raw, ["\\Seen"])).uid;
    const c = new ImapBackend(access); // nimmt die erste freie Verbindung, also A
    try {
      assert.ok((await c.search("INBOX", { all: true })).some((h) => h.uid === uid), "neue Nachricht sichtbar");
      assert.equal((await c.status("INBOX")).messages, before.messages + 1);
    } finally {
      await c.close();
    }
    await b.expunge("INBOX", [uid]);
    const d = new ImapBackend(access);
    try {
      assert.ok(!(await d.search("INBOX", { all: true })).some((h) => h.uid === uid), "gelöschte Nachricht verschwunden");
      const after = await d.status("INBOX");
      assert.equal(after.messages, before.messages);
      assert.ok((after.highestModseq ?? 0) > (before.highestModseq ?? 0));
    } finally {
      await d.close();
    }
  } finally {
    await a.close();
    await b.close();
  }
});

test("ManageSieve direkt: STARTTLS, Fähigkeiten, CHECKSCRIPT, HAVESPACE", { skip }, async () => {
  const c = await ManageSieve.connect(sieveOpts);
  try {
    const ext = (c.capabilities.get("SIEVE") ?? "").split(" ");
    for (const e of ["fileinto", "vacation", "include", "variables", "date", "imap4flags", "relational"]) assert.ok(ext.includes(e), e);
    assert.deepEqual((await c.checkScript('require "fileinto";\r\nfileinto "INBOX";\r\n')).ok, true);
    const bad = await c.checkScript("kaputt;");
    assert.equal(bad.ok, false);
    assert.match(bad.message ?? "", /kaputt/);
    assert.equal(await c.haveSpace("x", 1000), true);
    initialScripts = await c.listScripts();
    console.log("Sieve-Skripte vorher:", JSON.stringify(initialScripts));
  } finally {
    await c.logout();
  }
});

test("Ordner über Graph: wellKnownName, anlegen, umbenennen", { skip }, async () => {
  const r = await get("/v1.0/me/mailFolders?$top=50");
  assert.equal(r.statusCode, 200);
  const wk = r.json().value.map((f: { wellKnownName: string | null }) => f.wellKnownName).filter(Boolean);
  console.log("wellKnownName:", wk.join(", "));
  for (const w of ["inbox", "drafts", "sentitems", "deleteditems", "junkemail"]) assert.ok(wk.includes(w), w);
  const c = await req("POST", "/v1.0/me/mailFolders", { displayName: `${RUN}-Ordner` });
  assert.equal(c.statusCode, 201, c.body);
  const p = await req("PATCH", `/v1.0/me/mailFolders/${c.json().id}`, { displayName: `${RUN}-Ziel` });
  assert.equal(p.statusCode, 200, p.body);
  assert.equal(p.json().displayName, `${RUN}-Ziel`);
});

let inMsg: Msg;
const attText = `Anhang ${RUN} äöü ß`;

test("Senden an sich selbst mit Anhang, finden, lesen inkl. Anhang", { skip, timeout: 180_000 }, async () => {
  const subject = `${RUN} Hallo`;
  const s = await req("POST", "/v1.0/me/sendMail", {
    message: {
      subject,
      body: { contentType: "html", content: `<p>Hallo <b>${RUN}</b> Rechnung</p>` },
      toRecipients: [me],
      importance: "high",
      attachments: [{ "@odata.type": "#microsoft.graph.fileAttachment", name: "gruss.txt", contentType: "text/plain", contentBytes: Buffer.from(attText).toString("base64") }],
    },
  });
  assert.equal(s.statusCode, 202, s.body);
  inMsg = await waitFor("Mail im Posteingang", () => findInFolder("inbox", subject));
  assert.equal(inMsg.hasAttachments, true);
  const sent = await findInFolder("sentitems", subject);
  assert.ok(sent, "Kopie in Gesendet");
  const full = (await get(`/v1.0/me/messages/${inMsg.id}`)).json();
  assert.equal(full.importance, "high");
  assert.match(full.body.content, new RegExp(RUN));
  assert.equal(full.from.emailAddress.address, USER);
  const atts = (await get(`/v1.0/me/messages/${inMsg.id}/attachments`)).json().value;
  assert.equal(atts.length, 1);
  assert.equal(atts[0].name, "gruss.txt");
  assert.equal(Buffer.from(atts[0].contentBytes, "base64").toString(), attText);
  const v = await get(`/v1.0/me/messages/${inMsg.id}/attachments/${atts[0].id}/$value`);
  assert.equal(v.statusCode, 200);
  assert.equal(v.rawPayload.toString("utf8"), attText);
  const raw = await get(`/v1.0/me/messages/${inMsg.id}/$value`);
  assert.match(raw.body, new RegExp(`Subject: ${RUN} Hallo`));
});

test("Kennzeichnen: isRead, flag, categories", { skip }, async () => {
  const p = await req("PATCH", `/v1.0/me/messages/${inMsg.id}`, { isRead: true, flag: { flagStatus: "flagged" }, categories: ["Graph", RUN] });
  assert.equal(p.statusCode, 200, p.body);
  const g = (await get(`/v1.0/me/messages/${inMsg.id}`)).json();
  assert.equal(g.isRead, true);
  assert.equal(g.flag.flagStatus, "flagged");
  assert.deepEqual([...g.categories].sort(), ["Graph", RUN].sort());
  const f = (await get(`/v1.0/me/mailFolders/inbox/messages?$filter=${enc(`categories/any(c:c eq '${RUN}')`)}`)).json();
  assert.ok(f.value.some((m: Msg) => m.id === inMsg.id));
  await req("PATCH", `/v1.0/me/messages/${inMsg.id}`, { flag: { flagStatus: "complete" }, categories: [] });
  const g2 = (await get(`/v1.0/me/messages/${inMsg.id}`)).json();
  assert.equal(g2.flag.flagStatus, "complete");
  assert.deepEqual(g2.categories, []);
});

test("Delta: erst alles, dann geändert und gelöscht", { skip, timeout: 120_000 }, async () => {
  const first = await get("/v1.0/me/mailFolders/inbox/messages/delta", { prefer: "odata.maxpagesize=200" });
  assert.equal(first.statusCode, 200, first.body);
  let page = first.json();
  while (page["@odata.nextLink"]) {
    const u = new URL(page["@odata.nextLink"]);
    page = (await get(u.pathname + u.search, { prefer: "odata.maxpagesize=200" })).json();
  }
  const dl = new URL(page["@odata.deltaLink"]);
  const none = (await get(dl.pathname + dl.search)).json();
  const show = (v: { id: string }[]) => JSON.stringify(v.map((m) => ({ ...m, body: undefined, loc: Buffer.from(m.id, "base64url").toString().replace(/\0/g, "|") })));
  assert.equal(none.value.length, 0, show(none.value));
  await req("PATCH", `/v1.0/me/messages/${inMsg.id}`, { isRead: false });
  const d = (await get(dl.pathname + dl.search)).json();
  assert.ok(d.value.some((m: Msg) => m.id === inMsg.id), "geänderte Nachricht im Delta");
  // Kopie anlegen und löschen -> @removed
  const c = await req("POST", `/v1.0/me/messages/${inMsg.id}/copy`, { destinationId: "inbox" });
  assert.equal(c.statusCode, 201, c.body);
  const dl2 = new URL(d["@odata.deltaLink"]);
  const d2 = (await get(dl2.pathname + dl2.search)).json();
  assert.ok(d2.value.some((m: Msg) => m.id === c.json().id), "Kopie neu im Delta");
  assert.equal((await req("DELETE", `/v1.0/me/messages/${c.json().id}`)).statusCode, 204);
  const dl3 = new URL(d2["@odata.deltaLink"]);
  const d3 = (await get(dl3.pathname + dl3.search)).json();
  assert.ok(d3.value.some((m: { id: string; "@removed"?: unknown }) => m.id === c.json().id && m["@removed"]), "@removed für gelöschte Kopie");
});

test("Suche: search/query (message) und $search mit KQL über Dovecot-FTS", { skip, timeout: 120_000 }, async () => {
  const r = await waitFor("Suchtreffer", async () => {
    const x = await req("POST", "/v1.0/search/query", { requests: [{ entityTypes: ["message"], query: { queryString: `${RUN} Rechnung` }, from: 0, size: 10 }] });
    assert.equal(x.statusCode, 200, x.body);
    const c = x.json().value[0].hitsContainers[0];
    return c.total >= 2 ? c : undefined; // Posteingang + Gesendet
  }, 60_000);
  assert.ok(r.hits.every((h: { resource: { subject: string } }) => h.resource.subject.includes(RUN)));
  assert.match(r.hits[0].summary, /<c0>/);
  const s = (await get(`/v1.0/me/messages?$search=${enc(`"subject:${RUN} from:${USER}"`)}`)).json();
  assert.ok(s.value.length >= 2, JSON.stringify(s).slice(0, 300));
  const none = (await get(`/v1.0/me/messages?$search=${enc(`"${RUN} -Rechnung"`)}`)).json();
  assert.equal(none.value.length, 0);
});

test("Verschieben in eigenen Ordner und zurück", { skip }, async () => {
  const target = encodeURIComponent((await get("/v1.0/me/mailFolders?$top=100")).json().value.find((f: { displayName: string }) => f.displayName === `${RUN}-Ziel`).id);
  const m = await req("POST", `/v1.0/me/messages/${inMsg.id}/move`, { destinationId: decodeURIComponent(target) });
  assert.equal(m.statusCode, 201, m.body);
  assert.notEqual(m.json().id, inMsg.id);
  assert.equal((await get(`/v1.0/me/messages/${inMsg.id}`)).statusCode, 404);
  const back = await req("POST", `/v1.0/me/messages/${m.json().id}/move`, { destinationId: "inbox" });
  assert.equal(back.statusCode, 201);
  inMsg = back.json();
});

test("Entwurf + grosser Anhang per Upload-Sitzung, senden, empfangen, Anhang als Datenstrom", { skip, timeout: 300_000 }, async () => {
  const subject = `${RUN} Gross`;
  const d = await req("POST", "/v1.0/me/messages", { subject, body: { contentType: "text", content: "Grosser Anhang" }, toRecipients: [me] });
  assert.equal(d.statusCode, 201, d.body);
  const size = 3 * 1024 * 1024 + 654_321;
  const data = bytes(size);
  const s = await req("POST", `/v1.0/me/messages/${d.json().id}/attachments/createUploadSession`, {
    AttachmentItem: { attachmentType: "file", name: "gross.bin", size, contentType: "application/octet-stream" },
  });
  assert.equal(s.statusCode, 201, s.body);
  const u = new URL(s.json().uploadUrl);
  const chunk = 2 * 1024 * 1024;
  let loc = "";
  for (let off = 0; off < size; off += chunk) {
    const part = data.subarray(off, Math.min(size, off + chunk));
    const r = await app.inject({ method: "PUT", url: u.pathname, headers: { "content-type": "application/octet-stream", "content-range": `bytes ${off}-${off + part.length - 1}/${size}` }, payload: part });
    assert.ok(r.statusCode === 200 || r.statusCode === 201, `${r.statusCode} ${r.body}`);
    if (r.statusCode === 201) loc = String(r.headers.location);
  }
  const mm = /messages\('([^']+)'\)\/attachments\('([^']+)'\)$/.exec(loc);
  assert.ok(mm, loc);
  const draftId = mm![1];
  const v = await get(`/v1.0/me/messages/${draftId}/attachments/${mm![2]}/$value`);
  assert.equal(v.statusCode, 200);
  assert.ok(v.rawPayload.equals(data), "Entwurf: Anhang Byte für Byte gleich");
  const sendR = await req("POST", `/v1.0/me/messages/${draftId}/send`);
  assert.equal(sendR.statusCode, 202, sendR.body);
  const got = await waitFor("grosse Mail im Posteingang", () => findInFolder("inbox", subject), 180_000);
  const atts = (await get(`/v1.0/me/messages/${got.id}/attachments?$select=name,size`)).json().value;
  assert.equal(atts[0].name, "gross.bin");
  const v2 = await get(`/v1.0/me/messages/${got.id}/attachments/${atts[0].id}/$value`);
  assert.ok(v2.rawPayload.equals(data), "empfangen: Anhang Byte für Byte gleich");
});

test("Antworten und Weiterleiten an sich selbst", { skip, timeout: 240_000 }, async () => {
  const r = await req("POST", `/v1.0/me/messages/${inMsg.id}/reply`, { comment: `Antwort ${RUN}` });
  assert.equal(r.statusCode, 202, r.body);
  const f = await req("POST", `/v1.0/me/messages/${inMsg.id}/forward`, { comment: "fyi", toRecipients: [me] });
  assert.equal(f.statusCode, 202, f.body);
  const aw = await waitFor("Antwort", () => findInFolder("inbox", `AW: ${RUN} Hallo`));
  const wg = await waitFor("Weiterleitung", () => findInFolder("inbox", `WG: ${RUN} Hallo`));
  assert.equal(wg.hasAttachments, true, "Weiterleitung trägt den Anhang");
  const awFull = (await get(`/v1.0/me/messages/${aw.id}?$select=internetMessageHeaders,body`)).json();
  assert.ok(awFull.internetMessageHeaders.some((h: { name: string }) => h.name.toLowerCase() === "in-reply-to"));
  const orig = (await get(`/v1.0/me/messages/${inMsg.id}?$select=internetMessageHeaders`)).json();
  assert.ok(orig);
});

test("$filter, $orderby, Umlaut-Suche", { skip, timeout: 120_000 }, async () => {
  const hasAtt = (await get(`/v1.0/me/mailFolders/inbox/messages?$filter=${enc("hasAttachments eq true and importance eq 'high'")}&$top=100`)).json();
  assert.ok(hasAtt.value.some((m: Msg) => m.id === inMsg.id), "hasAttachments/importance");
  const noAtt = (await get(`/v1.0/me/mailFolders/inbox/messages?$filter=${enc("hasAttachments eq false")}&$top=100`)).json();
  assert.ok(!noAtt.value.some((m: Msg) => m.id === inMsg.id));
  const ord = await get(`/v1.0/me/mailFolders/inbox/messages?$orderby=${enc("subject asc")}&$top=5&$select=subject`);
  assert.equal(ord.statusCode, 200, ord.body);
  const subjects = ord.json().value.map((m: Msg) => m.subject.toLowerCase());
  assert.deepEqual(subjects, [...subjects].sort());
  const subject = `${RUN} Grüße aus Köln`;
  await req("POST", "/v1.0/me/sendMail", { message: { subject, body: { contentType: "text", content: "Straßenbahn fährt über die Brücke" }, toRecipients: [me] }, saveToSentItems: false });
  await waitFor("Umlaut-Mail", () => findInFolder("inbox", subject));
  const s = await waitFor("Umlaut-Suche", async () => {
    const v = (await get(`/v1.0/me/messages?$search=${enc('"Straßenbahn Brücke"')}`)).json().value as Msg[];
    return v.some((m) => m.subject === subject) ? v : undefined;
  }, 60_000);
  assert.ok(s.length >= 1);
  const q = (await req("POST", "/v1.0/search/query", { requests: [{ entityTypes: ["message"], query: { queryString: `subject:"Grüße aus Köln" ${RUN}` } }] })).json();
  assert.equal(q.value[0].hitsContainers[0].total, 1);
});

test("Entwurf ändern: alte ID bleibt gültig (HEADER-Suche X-Graph-Alias), internetMessageId-Filter", { skip }, async () => {
  const d = (await req("POST", "/v1.0/me/messages", { subject: `${RUN} Entwurf v1`, body: { contentType: "text", content: "v1" }, toRecipients: [me] })).json();
  const p = await req("PATCH", `/v1.0/me/messages/${d.id}`, { subject: `${RUN} Entwurf v2` });
  assert.equal(p.statusCode, 200, p.body);
  assert.notEqual(p.json().id, d.id);
  const p2 = await req("PATCH", `/v1.0/me/messages/${p.json().id}`, { body: { contentType: "html", content: "<p>v3</p>" } });
  assert.equal(p2.statusCode, 200, p2.body);
  for (const old of [d.id, p.json().id]) {
    const g = await get(`/v1.0/me/messages/${old}`);
    assert.equal(g.statusCode, 200, `alte ID ${old}: ${g.body}`);
    assert.equal(g.json().subject, `${RUN} Entwurf v2`);
    assert.match(g.json().body.content, /v3/);
  }
  const imid = p2.json().internetMessageId;
  const f = (await get(`/v1.0/me/mailFolders/drafts/messages?$filter=${enc(`internetMessageId eq '${imid}'`)}`)).json();
  assert.deepEqual(f.value.map((m: Msg) => m.id), [p2.json().id]);
  assert.equal((await req("DELETE", `/v1.0/me/messages/${d.id}`)).statusCode, 204, "Löschen über die älteste ID");
  assert.equal((await get(`/v1.0/me/messages/${p2.json().id}`)).statusCode, 404);
});

test("Grosser Entwurf (20 MB) per Upload-Sitzung: Zeit und Datenstrom", { skip, timeout: 300_000 }, async () => {
  const d = (await req("POST", "/v1.0/me/messages", { subject: `${RUN} 20MB`, body: { contentType: "text", content: "gross" }, toRecipients: [me] })).json();
  const size = 20 * 1024 * 1024 + 7;
  const data = bytes(size);
  const s = (await req("POST", `/v1.0/me/messages/${d.id}/attachments/createUploadSession`, { AttachmentItem: { attachmentType: "file", name: "zwanzig.bin", size } })).json();
  const u = new URL(s.uploadUrl);
  const chunk = 4 * 1024 * 1024 - 1;
  let loc = "";
  const t0 = Date.now();
  for (let off = 0; off < size; off += chunk) {
    const part = data.subarray(off, Math.min(size, off + chunk));
    const r = await app.inject({ method: "PUT", url: u.pathname, headers: { "content-type": "application/octet-stream", "content-range": `bytes ${off}-${off + part.length - 1}/${size}` }, payload: part });
    assert.ok(r.statusCode === 200 || r.statusCode === 201, `${r.statusCode} ${r.body}`);
    if (r.statusCode === 201) loc = String(r.headers.location);
  }
  const t1 = Date.now();
  const mm = /messages\('([^']+)'\)\/attachments\('([^']+)'\)$/.exec(loc)!;
  const v = await get(`/v1.0/me/messages/${mm[1]}/attachments/${mm[2]}/$value`);
  const t2 = Date.now();
  assert.ok(v.rawPayload.equals(data));
  const g = await get(`/v1.0/me/messages/${mm[1]}?$select=subject,hasAttachments`);
  const t3 = Date.now();
  assert.equal(g.json().hasAttachments, true);
  console.log(`20 MB: hochladen+anhängen ${t1 - t0} ms, Anhang streamen ${t2 - t1} ms, Nachricht lesen ${t3 - t2} ms, RSS ${Math.round(process.memoryUsage().rss / 1048576)} MB`);
  assert.equal((await req("DELETE", `/v1.0/me/messages/${mm[1]}`)).statusCode, 204);
});

test("Unterordner mit Umlaut (IMAP modified UTF-7)", { skip }, async () => {
  const top = (await req("POST", "/v1.0/me/mailFolders", { displayName: `${RUN} Ä Projekte` })).json();
  const kid = await req("POST", `/v1.0/me/mailFolders/${top.id}/childFolders`, { displayName: "Größen & Maße" });
  assert.equal(kid.statusCode, 201, kid.body);
  assert.equal(kid.json().parentFolderId, top.id);
  const kids = (await get(`/v1.0/me/mailFolders/${top.id}/childFolders`)).json().value;
  assert.deepEqual(kids.map((f: { displayName: string }) => f.displayName), ["Größen & Maße"]);
  const mb = new ImapBackend(access);
  try {
    const paths = (await mb.listFolders()).map((f) => f.path).filter((p) => p.startsWith(RUN));
    console.log("Umlaut-Ordner (IMAP):", JSON.stringify(paths));
    assert.ok(paths.some((p) => p.endsWith("Größen & Maße")));
  } finally {
    await mb.close();
  }
});

test("Regel anlegen: echte Sieve-Ausführung verschiebt eine neue Mail, dann löschen", { skip, timeout: 240_000 }, async () => {
  // Zielordner mit Umlaut: fileinto erwartet den UTF-8-Namen, IMAP speichert modified UTF-7
  const folder = (await req("POST", "/v1.0/me/mailFolders", { displayName: `${RUN}-Regel Ä` })).json();
  const c = await req("POST", "/v1.0/me/mailFolders/inbox/messageRules", {
    displayName: `Test ${RUN}`, sequence: 1, isEnabled: true,
    conditions: { subjectContains: [`${RUN}-REGEL`] },
    actions: { moveToFolder: folder.id, markAsRead: true, stopProcessingRules: true },
  });
  assert.equal(c.statusCode, 201, c.body);
  const subject = `${RUN}-REGEL Sortieren`;
  assert.equal((await req("POST", "/v1.0/me/sendMail", { message: { subject, body: { contentType: "text", content: "x" }, toRecipients: [me] }, saveToSentItems: false })).statusCode, 202);
  const moved = await waitFor("Mail im Regel-Ordner", () => findInFolder(folder.id, subject));
  assert.equal(moved.isRead, true, "addflag \\Seen hat gegriffen");
  assert.equal(await findInFolder("inbox", subject), undefined);
  assert.equal((await req("DELETE", `/v1.0/me/mailFolders/inbox/messageRules/${c.json().id}`)).statusCode, 204);
  assert.equal((await get("/v1.0/me/mailFolders/inbox/messageRules")).json().value.length, 0);
});

test("Abwesenheit setzen, lesen, zurücksetzen (Skript auf dem Server)", { skip }, async () => {
  const p = await req("PATCH", "/v1.0/me/mailboxSettings", {
    automaticRepliesSetting: {
      status: "scheduled", externalAudience: "all",
      internalReplyMessage: "<p>Intern weg</p>", externalReplyMessage: "Extern weg",
      scheduledStartDateTime: { dateTime: "2030-12-20T00:00:00", timeZone: "W. Europe Standard Time" },
      scheduledEndDateTime: { dateTime: "2031-01-06T00:00:00", timeZone: "W. Europe Standard Time" },
    },
  });
  assert.equal(p.statusCode, 200, p.body);
  const g = (await get("/v1.0/me/mailboxSettings")).json();
  assert.equal(g.automaticRepliesSetting.status, "scheduled");
  assert.equal(g.automaticRepliesSetting.externalReplyMessage, "Extern weg");
  const c = await ManageSieve.connect(sieveOpts);
  try {
    const list = await c.listScripts();
    assert.deepEqual(list.filter((s) => s.active).map((s) => s.name), [GRAPH_SCRIPT]);
    const script = (await c.getScript(GRAPH_SCRIPT)) ?? "";
    assert.match(script, /currentdate :zone "\+0000" :value "ge" "iso8601" "2030-12-19T23:00:00Z"/);
    assert.match(script, /:mime text:/);
  } finally {
    await c.logout();
  }
  const r = await req("PATCH", "/v1.0/me/mailboxSettings", { automaticRepliesSetting: { status: "disabled" } });
  assert.equal(r.statusCode, 200);
  assert.equal((await get("/v1.0/me/mailboxSettings")).json().automaticRepliesSetting.status, "disabled");
});

test("Zusammenspiel mit SOGo-Skript: einbinden, nie ändern, Abwesenheit entschärfen (Pigeonhole nimmt alles an)", { skip }, async () => {
  const sogo = [
    'require ["vacation","fileinto","date","relational"];',
    `if anyof (header :contains "subject" "${RUN}-SOGO") {`,
    '    fileinto "Junk";',
    "    stop;",
    "}",
    'if allof ( currentdate :value "ge" "date" "2030-12-20", currentdate :value "le" "date" "2031-01-06" ) {',
    `vacation :days 7 :addresses ["${USER}"] :subject "SOGo-Urlaub" text:`,
    "Ich bin im SOGo-Urlaub.",
    ".",
    ";",
    "}",
    "",
  ].join("\r\n");
  const c = await ManageSieve.connect(sieveOpts);
  try {
    await c.putScript("sogo", sogo);
    await c.setActive("sogo");
  } finally {
    await c.logout();
  }
  const g = (await get("/v1.0/me/mailboxSettings")).json();
  assert.equal(g.automaticRepliesSetting.status, "scheduled", JSON.stringify(g.automaticRepliesSetting));
  assert.equal(g.automaticRepliesSetting.externalReplyMessage, "Ich bin im SOGo-Urlaub.");
  const rules = (await get("/v1.0/me/mailFolders/inbox/messageRules")).json().value;
  assert.equal(rules.length, 1);
  assert.equal(rules[0].isReadOnly, true);
  const p = await req("PATCH", "/v1.0/me/mailboxSettings", { automaticRepliesSetting: { status: "alwaysEnabled", externalReplyMessage: "Graph weg" } });
  assert.equal(p.statusCode, 200, p.body);
  const c2 = await ManageSieve.connect(sieveOpts);
  try {
    const list = await c2.listScripts();
    assert.deepEqual(list.filter((s) => s.active).map((s) => s.name), [GRAPH_SCRIPT]);
    assert.equal(await c2.getScript("sogo"), sogo, "SOGo-Skript unverändert");
    const copy = (await c2.getScript(GRAPH_FOREIGN_COPY)) ?? "";
    assert.doesNotMatch(copy, /vacation :days 7/);
    assert.match((await c2.getScript(GRAPH_SCRIPT)) ?? "", /include :personal :optional "idiotencloud-graph-fremd";/);
  } finally {
    await c2.logout();
  }
  // SOGo speichert erneut (setzt sein Skript aktiv): Graph heilt beim nächsten Lesen
  const c3 = await ManageSieve.connect(sieveOpts);
  try { await c3.setActive("sogo"); } finally { await c3.logout(); }
  await get("/v1.0/me/mailboxSettings");
  const c4 = await ManageSieve.connect(sieveOpts);
  try {
    assert.deepEqual((await c4.listScripts()).filter((s) => s.active).map((s) => s.name), [GRAPH_SCRIPT]);
  } finally {
    await c4.logout();
  }
  assert.equal((await req("PATCH", "/v1.0/me/mailboxSettings", { automaticRepliesSetting: { status: "disabled" } })).statusCode, 200);
});

after(async () => {
  if (skip) return;
  // Aufräumen: alle Nachrichten mit RUN im Betreff, eigene Ordner, Sieve-Skripte (vorher gab es keine)
  const mb = new ImapBackend(access);
  try {
    for (const f of await mb.listFolders()) {
      const hits = await mb.search(f.path, { subject: RUN });
      if (hits.length) await mb.expunge(f.path, hits.map((h) => h.uid));
      if (hits.length) console.log(`aufgeräumt: ${hits.length} in ${f.path}`);
    }
    for (const f of (await mb.listFolders()).filter((x) => x.path.startsWith(RUN)).sort((a, b) => b.path.length - a.path.length)) {
      await mb.deleteFolder(f.path);
      console.log(`Ordner gelöscht: ${f.path}`);
    }
  } finally {
    await mb.close();
  }
  const c = await ManageSieve.connect(sieveOpts);
  try {
    // nur selbst angelegte Skripte löschen; vorher aktives Skript wiederherstellen
    const keep = new Set(initialScripts.map((s) => s.name));
    await c.setActive(initialScripts.find((s) => s.active)?.name ?? "");
    for (const s of await c.listScripts()) if (!keep.has(s.name) && [GRAPH_SCRIPT, GRAPH_FOREIGN_COPY, "sogo"].includes(s.name)) await c.deleteScript(s.name);
    console.log("Sieve-Skripte nachher:", JSON.stringify(await c.listScripts()));
  } finally {
    await c.logout();
  }
  console.log("Zeiten:\n  " + timings.join("\n  "));
  await app.close();
});

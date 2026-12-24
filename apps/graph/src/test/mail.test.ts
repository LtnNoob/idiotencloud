import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
const { buildApp } = await import("../app.js");
const { setMailTestHooks, resetMailHooks } = await import("../mail/context.js");
const { FakeMailBackend } = await import("../mail/fake.js");
const { SieveSettingsStore, MemorySieveClient } = await import("../mail/sieve.js");
const ids = await import("../mail/ids.js");
process.env.MAIL_UPLOAD_DIR = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "igraph-mail-test-"));

const caller = {
  id: "u1", username: "alex", email: "alex@wolke.example", name: "Alex", groups: [], scopes: [], token: "t", claims: {},
};

const { forgetKnown } = await import("../mail/inference.js");
let kontakte: { name: string; address: string }[] = [];
let fake: InstanceType<typeof FakeMailBackend>;
let sieve: InstanceType<typeof MemorySieveClient>;
const app = await buildApp();

function mail(n: number, extra = "", body = `Hallo ${n}`) {
  return `From: Anna <anna@example.org>\nTo: Alex <alex@wolke.example>, Bert <bert@example.org>\nCc: Carl <carl@example.org>\nSubject: Test ${n}\nMessage-ID: <m${n}@example.org>\nDate: Mon, 02 Nov 2026 10:0${n % 10}:00 +0000\n${extra}Content-Type: text/plain; charset=utf-8\n\n${body}\n`;
}
const day = (d: number) => new Date(Date.UTC(2026, 10, d, 12));

beforeEach(async () => {
  fake = new FakeMailBackend();
  sieve = new MemorySieveClient();
  // gemerkte Postfachsprache gehört zum (frischen) Sieve-Zustand
  const { kv } = await import("../lib/store.js");
  for (const ns of ["mail.mailboxLanguage", "mail.mailboxTimeZone", "mail.inferenceOverrides"])
    for (const e of await kv().list(ns)) await kv().delete(ns, e.key);
  forgetKnown();
  kontakte = [];
  setMailTestHooks({
    auth: async () => caller,
    backend: async () => fake,
    settings: async () => new SieveSettingsStore(sieve, "alex@wolke.example"),
    contacts: async () => kontakte,
  });
});

const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: "GET", url, headers });
const send = (method: "POST" | "PATCH" | "DELETE", url: string, payload?: unknown) =>
  app.inject({ method, url, ...(payload !== undefined ? { payload: payload as object } : {}) });

test("ohne Token: 401 im Graph-Fehlerformat", async () => {
  resetMailHooks();
  const r = await get("/v1.0/me/mailFolders");
  assert.equal(r.statusCode, 401);
  assert.equal(r.json().error.code, "InvalidAuthenticationToken");
});

test("mailFolders: Liste mit wellKnownName und Zählern", async () => {
  fake.put("INBOX", mail(1));
  fake.put("INBOX", mail(2), ["\\Seen"]);
  const r = await get("/v1.0/me/mailFolders");
  assert.equal(r.statusCode, 200);
  const b = r.json();
  assert.match(b["@odata.context"], /\$metadata#users\('u1'\)\/mailFolders$/);
  const byWk = Object.fromEntries(b.value.map((f: { wellKnownName: string }) => [f.wellKnownName, f]));
  for (const wk of ["inbox", "drafts", "sentitems", "deleteditems", "junkemail", "archive"]) assert.ok(byWk[wk], wk);
  assert.equal(byWk.inbox.displayName, "Posteingang");
  assert.equal(byWk.inbox.totalItemCount, 2);
  assert.equal(byWk.inbox.unreadItemCount, 1);
  assert.equal(byWk.inbox.childFolderCount, 0);
  assert.ok(byWk.inbox.parentFolderId);
});

test("mailFolders: per wellKnownName lesen, auch unter /users/{id} (eigenes Postfach per Adresse)", async () => {
  // ein fremdes Postfach wäre delegiert nur als Freigabe erreichbar (mail-shared.test.ts)
  const r = await get("/v1.0/users/alex@wolke.example/mailFolders/sentitems");
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().displayName, "Gesendete Elemente", "Anzeigename wie Exchange in der Sprache des Postfachs (Standard de-DE)");
  assert.match(r.json()["@odata.context"], /users\('alex@wolke.example'\)\/mailFolders\/\$entity/);
  assert.equal((await get("/v1.0/me/mailFolders/gibtsnicht")).statusCode, 404);
});

test("mailFolders: anlegen, Unterordner, umbenennen, verschieben, löschen", async () => {
  const c = await send("POST", "/v1.0/me/mailFolders", { displayName: "Projekte" });
  assert.equal(c.statusCode, 201);
  const pid = c.json().id;
  const k = await send("POST", `/v1.0/me/mailFolders/${pid}/childFolders`, { displayName: "Alt" });
  assert.equal(k.statusCode, 201);
  assert.equal(k.json().parentFolderId, pid);
  const kids = (await get(`/v1.0/me/mailFolders/${pid}/childFolders`)).json();
  assert.equal(kids.value.length, 1);
  assert.equal((await get(`/v1.0/me/mailFolders/${pid}`)).json().childFolderCount, 1);
  const p = await send("PATCH", `/v1.0/me/mailFolders/${pid}`, { displayName: "Kunden" });
  assert.equal(p.json().displayName, "Kunden");
  assert.ok(fake.boxes.has("Kunden/Alt"));
  const mv = await send("POST", `/v1.0/me/mailFolders/${p.json().id}/move`, { destinationId: "archive" });
  assert.equal(mv.statusCode, 201);
  assert.ok(fake.boxes.has("Archive/Kunden/Alt"));
  assert.equal((await send("DELETE", `/v1.0/me/mailFolders/${mv.json().id}`)).statusCode, 204);
  assert.equal((await send("DELETE", "/v1.0/me/mailFolders/inbox")).statusCode, 400);
});

test("messages: $top/$skip/nextLink/$count, neueste zuerst", async () => {
  for (let i = 1; i <= 5; i++) fake.put("INBOX", mail(i), [], day(i));
  const r = await get("/v1.0/me/mailFolders/inbox/messages?$top=2&$count=true");
  const b = r.json();
  assert.equal(r.statusCode, 200);
  assert.equal(b["@odata.count"], 5);
  assert.deepEqual(b.value.map((m: { subject: string }) => m.subject), ["Test 5", "Test 4"]);
  const next = new URL(b["@odata.nextLink"]);
  assert.equal(next.searchParams.get("$skip"), "2");
  const r2 = (await get(next.pathname + next.search)).json();
  assert.deepEqual(r2.value.map((m: { subject: string }) => m.subject), ["Test 3", "Test 2"]);
  const r3 = (await get("/v1.0/me/mailFolders/inbox/messages?$top=2&$skip=4")).json();
  assert.equal(r3.value.length, 1);
  assert.equal(r3["@odata.nextLink"], undefined);
  const asc = (await get("/v1.0/me/messages?$orderby=receivedDateTime asc&$top=1")).json();
  assert.equal(asc.value[0].subject, "Test 1");
});

test("messages: Felder wie Graph, $select, internetMessageHeaders nur auf Wunsch", async () => {
  fake.put("INBOX", mail(1, "Importance: high\n"), ["\\Flagged", "Rot"], day(1));
  const list = (await get("/v1.0/me/messages")).json();
  const m = list.value[0];
  assert.equal(m.subject, "Test 1");
  assert.equal(m.importance, "high");
  assert.equal(m.isRead, false);
  assert.equal(m.flag.flagStatus, "flagged");
  assert.deepEqual(m.categories, ["Rot"]);
  assert.equal(m.from.emailAddress.address, "anna@example.org");
  assert.equal(m.toRecipients.length, 2);
  assert.equal(m.ccRecipients[0].emailAddress.name, "Carl");
  assert.equal(m.internetMessageId, "<m1@example.org>");
  assert.equal(m.bodyPreview, "Hallo 1");
  assert.equal(m.internetMessageHeaders, undefined);
  const one = (await get(`/v1.0/me/messages/${m.id}?$select=subject,internetMessageHeaders`)).json();
  assert.equal(one.subject, "Test 1");
  assert.equal(one.from, undefined);
  assert.ok(one.internetMessageHeaders.some((h: { name: string; value: string }) => h.name === "Subject" && h.value === "Test 1"));
  const txt = (await get(`/v1.0/me/messages/${m.id}`, { prefer: 'outlook.body-content-type="text"' })).json();
  assert.equal(txt.body.contentType, "text");
});

test("messages: $filter und $search werden zu IMAP-SEARCH", async () => {
  fake.put("INBOX", mail(1), ["\\Seen"], day(1));
  fake.put("INBOX", mail(2), [], day(2));
  fake.put("INBOX", mail(3, "", "Rechnung anbei"), [], day(3));
  const r = (await get("/v1.0/me/mailFolders/inbox/messages?$filter=isRead eq false")).json();
  assert.deepEqual(r.value.map((m: { subject: string }) => m.subject).sort(), ["Test 2", "Test 3"]);
  assert.deepEqual(fake.criteriaByPath.get("INBOX"), { seen: false });
  const s = (await get('/v1.0/me/mailFolders/inbox/messages?$search="Rechnung"')).json();
  assert.deepEqual(s.value.map((m: { subject: string }) => m.subject), ["Test 3"]);
  const d = (await get("/v1.0/me/mailFolders/inbox/messages?$filter=receivedDateTime ge 2026-11-02T00:00:00Z and receivedDateTime le 2026-11-02T23:59:59Z")).json();
  assert.deepEqual(d.value.map((m: { subject: string }) => m.subject), ["Test 2"]);
  assert.equal((await get("/v1.0/me/messages?$filter=bodyPreview eq 'x'")).statusCode, 400);
});

test("PATCH: isRead, flag, categories", async () => {
  const uid = fake.put("INBOX", mail(1));
  const id = (await get("/v1.0/me/messages")).json().value[0].id;
  const r = await send("PATCH", `/v1.0/me/messages/${id}`, { isRead: true, flag: { flagStatus: "flagged" }, categories: ["Blau"] });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().isRead, true);
  assert.equal(r.json().id, id);
  const flags = fake.boxes.get("INBOX")!.msgs.find((m) => m.uid === uid)!.flags;
  assert.ok(flags.has("\\Seen") && flags.has("\\Flagged") && flags.has("Blau"));
  await send("PATCH", `/v1.0/me/messages/${id}`, { isRead: false, categories: [] });
  assert.ok(!flags.has("\\Seen") && !flags.has("Blau"));
  assert.equal((await send("PATCH", `/v1.0/me/messages/${id}`, { isRead: "ja" })).statusCode, 400);
});

test("Entwurf anlegen, ändern und senden (Bcc nur im Umschlag, Kopie in Gesendet)", async () => {
  const c = await send("POST", "/v1.0/me/messages", {
    subject: "Angebot",
    body: { contentType: "text", content: "Hallo Anna" },
    toRecipients: [{ emailAddress: { address: "anna@example.org", name: "Anna" } }],
    bccRecipients: [{ emailAddress: { address: "chef@example.org" } }],
  });
  assert.equal(c.statusCode, 201);
  const d = c.json();
  assert.equal(d.isDraft, true);
  assert.equal(d.bccRecipients[0].emailAddress.address, "chef@example.org");
  assert.equal(fake.boxes.get("Drafts")!.msgs.length, 1);
  const p = await send("PATCH", `/v1.0/me/messages/${d.id}`, { subject: "Angebot v2" });
  assert.equal(p.json().subject, "Angebot v2");
  // alte ID bleibt gültig (Alias)
  assert.equal((await get(`/v1.0/me/messages/${d.id}`)).json().subject, "Angebot v2");
  const s = await send("POST", `/v1.0/me/messages/${d.id}/send`);
  assert.equal(s.statusCode, 202);
  assert.equal(fake.sent.length, 1);
  const raw = fake.sent[0].raw.toString();
  assert.match(raw, /Subject: Angebot v2/);
  assert.doesNotMatch(raw, /^Bcc:/im);
  assert.deepEqual(fake.sent[0].envelope.to.sort(), ["anna@example.org", "chef@example.org"]);
  assert.equal(fake.sent[0].envelope.from, "alex@wolke.example");
  assert.equal(fake.boxes.get("Drafts")!.msgs.length, 0);
  assert.equal(fake.boxes.get("Sent")!.msgs.length, 1);
});

test("sendMail: senden, saveToSentItems=false legt keine Kopie ab", async () => {
  const msg = { subject: "Hi", body: { contentType: "html", content: "<p>Hi</p>" }, toRecipients: [{ emailAddress: { address: "x@example.org" } }] };
  assert.equal((await send("POST", "/v1.0/me/sendMail", { message: msg })).statusCode, 202);
  assert.equal(fake.boxes.get("Sent")!.msgs.length, 1);
  assert.equal((await send("POST", "/v1.0/me/sendMail", { message: msg, saveToSentItems: false })).statusCode, 202);
  assert.equal(fake.boxes.get("Sent")!.msgs.length, 1);
  assert.equal(fake.sent.length, 2);
  assert.equal((await send("POST", "/v1.0/me/sendMail", { message: { subject: "leer" } })).statusCode, 400);
});

test("reply/replyAll: Betreff AW:, In-Reply-To/References, Zitat, \\Answered", async () => {
  const uid = fake.put("INBOX", mail(1, "References: <root@example.org>\n"));
  const id = (await get("/v1.0/me/messages")).json().value[0].id;
  const r = await send("POST", `/v1.0/me/messages/${id}/reply`, { comment: "Danke!" });
  assert.equal(r.statusCode, 202);
  const raw = fake.sent[0].raw.toString();
  assert.match(raw, /Subject: AW: Test 1/);
  assert.match(raw, /In-Reply-To: <m1@example.org>/);
  assert.match(raw, /References: <root@example.org> <m1@example.org>/);
  assert.deepEqual(fake.sent[0].envelope.to, ["anna@example.org"]);
  assert.ok(fake.boxes.get("INBOX")!.msgs.find((m) => m.uid === uid)!.flags.has("\\Answered"));
  const all = await send("POST", `/v1.0/me/messages/${id}/createReplyAll`, { comment: "Gerne" });
  assert.equal(all.statusCode, 201);
  const d = all.json();
  assert.equal(d.subject, "AW: Test 1");
  assert.equal(d.isDraft, true);
  assert.deepEqual(d.toRecipients.map((x: { emailAddress: { address: string } }) => x.emailAddress.address), ["anna@example.org", "bert@example.org"]);
  assert.deepEqual(d.ccRecipients.map((x: { emailAddress: { address: string } }) => x.emailAddress.address), ["carl@example.org"]);
  assert.match(d.body.content, /Gerne/);
  assert.match(d.body.content, /<b>Von:<\/b> Anna &lt;anna@example.org&gt;/);
  assert.match(d.body.content, /Hallo 1/);
});

test("forward/createForward: Betreff WG:, Anhänge werden mitgenommen", async () => {
  const mime = `From: anna@example.org\nTo: alex@wolke.example\nSubject: AW: Plan\nMessage-ID: <p1@example.org>\nMIME-Version: 1.0\nContent-Type: multipart/mixed; boundary="b"\n\n--b\nContent-Type: text/plain\n\nsiehe Anhang\n--b\nContent-Type: application/pdf\nContent-Disposition: attachment; filename="plan.pdf"\nContent-Transfer-Encoding: base64\n\nJVBERi0xLjQK\n--b--\n`;
  fake.put("INBOX", mime);
  const id = (await get("/v1.0/me/messages")).json().value[0].id;
  assert.equal((await send("POST", `/v1.0/me/messages/${id}/forward`, { comment: "fyi" })).statusCode, 400);
  const f = await send("POST", `/v1.0/me/messages/${id}/createForward`, { toRecipients: [{ emailAddress: { address: "bert@example.org" } }] });
  assert.equal(f.statusCode, 201);
  assert.equal(f.json().subject, "WG: AW: Plan");
  assert.equal(f.json().hasAttachments, true);
  const ok = await send("POST", `/v1.0/me/messages/${id}/forward`, { comment: "fyi", toRecipients: [{ emailAddress: { address: "bert@example.org" } }] });
  assert.equal(ok.statusCode, 202);
  assert.match(fake.sent[0].raw.toString(), /plan\.pdf/);
});

test("Sprache des Postfachs wie Exchange: Ordnernamen, RE:/FW: bzw. AW:/WG:, Zitatkopf, Abwesenheits-Betreff", async () => {
  // erster Zugriff ohne gespeicherte Sprache: Voreinstellung aus Accept-Language (mit Region), danach gemerkt
  const r = await get("/v1.0/me/mailFolders", { "accept-language": "en-GB,en;q=0.9,de;q=0.5" });
  const byWk = Object.fromEntries(r.json().value.map((f: { wellKnownName: string; displayName: string }) => [f.wellKnownName, f.displayName]));
  assert.deepEqual(
    [byWk.inbox, byWk.sentitems, byWk.drafts, byWk.deleteditems, byWk.junkemail, byWk.archive],
    ["Inbox", "Sent Items", "Drafts", "Deleted Items", "Junk Email", "Archive"],
  );
  assert.equal((await get("/v1.0/me/mailFolders/sentitems")).json().displayName, "Sent Items", "ohne Accept-Language: gemerkte Sprache");
  assert.deepEqual((await get("/v1.0/me/mailboxSettings")).json().language, { locale: "en-GB", displayName: "English (United Kingdom)" });
  assert.equal(sieve.script, undefined, "Lesen legt kein Sieve-Skript an");

  fake.put("INBOX", mail(1));
  const id = (await get("/v1.0/me/messages")).json().value[0].id;
  const d = (await send("POST", `/v1.0/me/messages/${id}/createReply`, { comment: "Thanks" })).json();
  assert.equal(d.subject, "RE: Test 1");
  assert.match(d.body.content, /<b>From:<\/b> Anna &lt;anna@example.org&gt;/);
  assert.match(d.body.content, /<b>Sent:<\/b> Monday/);
  assert.match(d.body.content, /<b>To:<\/b> Alex/);
  assert.match(d.body.content, /<b>Cc:<\/b> Carl/);
  assert.match(d.body.content, /<b>Subject:<\/b> Test 1/);
  assert.equal((await send("POST", `/v1.0/me/messages/${id}/createForward`, {})).json().subject, "FW: Test 1");

  // umstellen: gespeichert im Sieve-Skript; die Postfachsprache gilt unabhängig von Accept-Language
  const p = await send("PATCH", "/v1.0/me/mailboxSettings", { language: { locale: "de-DE" } });
  assert.equal(p.statusCode, 200);
  assert.deepEqual(p.json().language, { locale: "de-DE", displayName: "Deutsch (Deutschland)" });
  assert.match(sieve.script!, /# prefs .*"locale":"de-DE"/);
  assert.equal((await get("/v1.0/me/mailFolders/inbox", { "accept-language": "en" })).json().displayName, "Posteingang");
  const d2 = (await send("POST", `/v1.0/me/messages/${id}/createReplyAll`, {})).json();
  assert.equal(d2.subject, "AW: Test 1");
  assert.match(d2.body.content, /<b>Von:<\/b> Anna/);
  assert.match(d2.body.content, /<b>Gesendet:<\/b> Montag, 2\. November 2026 11:01</, "Datum wie Outlook in der Zeitzone des Postfachs (W. Europe)");

  // Zeitzone des Postfachs bestimmt die Uhrzeit im Zitatkopf, die Sprache das Format
  assert.equal((await send("PATCH", "/v1.0/me/mailboxSettings", { timeZone: "Pacific Standard Time", language: { locale: "en-US" } })).statusCode, 200);
  const d3 = (await send("POST", `/v1.0/me/messages/${id}/createReply`, {})).json();
  assert.match(d3.body.content, /<b>Sent:<\/b> Monday, November 2, 2026 2:01\sAM</);
  const st = (await get("/v1.0/me/mailboxSettings")).json();
  assert.deepEqual([st.dateFormat, st.timeFormat], ["MM/dd/yyyy", "h:mm tt"]);
  assert.equal((await send("PATCH", "/v1.0/me/mailboxSettings", { timeZone: "Mars/Olympus" })).statusCode, 400);
  await send("PATCH", "/v1.0/me/mailboxSettings", { timeZone: "W. Europe Standard Time", language: { locale: "de-DE" } });
  assert.deepEqual(((s) => [s.dateFormat, s.timeFormat])((await get("/v1.0/me/mailboxSettings")).json()), ["dd.MM.yyyy", "HH:mm"]);

  // Abwesenheit in englischem Postfach: Betreff "Automatic reply:" wie Exchange
  await send("PATCH", "/v1.0/me/mailboxSettings", { language: { locale: "en-US" }, automaticRepliesSetting: { status: "alwaysEnabled", externalReplyMessage: "Away" } });
  assert.match(sieve.script!, /:subject "Automatic reply: \$\{graph_betreff\}"/);
  assert.equal((await get("/v1.0/me/mailFolders/deleteditems")).json().displayName, "Deleted Items");
  assert.equal((await send("PATCH", "/v1.0/me/mailboxSettings", { language: { locale: "!!" } })).statusCode, 400);
});

test("Sprache des Postfachs: ohne Accept-Language Deutsch (de-DE), gespeicherte Sprache schlägt die Voreinstellung", async () => {
  assert.deepEqual((await get("/v1.0/me/mailboxSettings")).json().language, { locale: "de-DE", displayName: "Deutsch (Deutschland)" });
  const { kv } = await import("../lib/store.js");
  await kv().delete("mail.mailboxLanguage", "alex@wolke.example");
  // im Skript gespeicherte Sprache gilt, auch wenn der Aufrufer eine andere schickt
  sieve.scripts.set("idiotencloud-graph", '# prefs {"timeZone":"UTC","language":{"locale":"en-US","displayName":"English (United States)"}}\n');
  sieve.active = "idiotencloud-graph";
  assert.equal((await get("/v1.0/me/mailFolders/inbox", { "accept-language": "de" })).json().displayName, "Inbox");
});

const mk = (from: string, subject: string, extra = "") =>
  `From: ${from}\nTo: Alex <alex@wolke.example>\nSubject: ${subject}\nMessage-ID: <${subject}.${from}>\nDate: Mon, 02 Nov 2026 10:00:00 +0000\n${extra}Content-Type: text/plain; charset=utf-8\n\nText\n`;

test("Relevant/Sonstige: Einordnung mit Grund, $filter, Nachricht umstellen, Absender-Regeln nur für künftige Mails", async () => {
  kontakte = [{ name: "Kai", address: "Kai@Example.org" }];
  fake.put("INBOX", mk("news@shop.example", "Angebote", "List-Unsubscribe: <mailto:u@shop.example>\n"), [], day(1));
  fake.put("INBOX", mk("Kai <kai@example.org>", "Liste", "List-Id: <x.example.org>\n"), [], day(2));
  fake.put("INBOX", mk("bert@wolke.example", "Intern"), [], day(3));
  fake.put("INBOX", mk("fremd@example.net", "Hallo"), ["\\Seen"], day(4));
  fake.put("INBOX", mk("no-reply@dienst.example", "Konto"), [], day(5));
  fake.put("INBOX", mk("alarm@wolke.example", "Wazuh", "Auto-Submitted: auto-generated\n"), [], day(6));
  fake.put("Sent", "From: alex@wolke.example\nTo: Lena <lena@liste.example>\nSubject: Frage\n\nx\n", ["\\Seen"], day(1));
  fake.put("INBOX", mk("lena@liste.example", "Antwort", "Precedence: list\n"), [], day(7));

  const all = (await get("/v1.0/me/mailFolders/inbox/messages?$top=50")).json().value as Record<string, string>[];
  const by = Object.fromEntries(all.map((m) => [m.subject, `${m.inferenceClassification} ${m["@idiotencloud.inferenceReason"]}`]));
  assert.deepEqual(by, {
    Angebote: "other header:List-Unsubscribe",
    Liste: "focused contact",
    Intern: "focused organization",
    Hallo: "focused default",
    Konto: "other automatedSender",
    Wazuh: "other header:Auto-Submitted: auto-generated",
    Antwort: "focused replied",
  });
  const subj = (r: { json(): { value: { subject: string }[] } }) => r.json().value.map((m) => m.subject);
  const other = await get("/v1.0/me/mailFolders/inbox/messages?$filter=inferenceClassification eq 'other'&$count=true");
  assert.equal(other.statusCode, 200, other.body);
  assert.deepEqual(subj(other), ["Wazuh", "Konto", "Angebote"]);
  assert.equal(other.json()["@odata.count"], 3);
  assert.deepEqual(subj(await get("/v1.0/me/mailFolders/inbox/messages?$filter=inferenceClassification eq 'focused' and isRead eq false")), ["Antwort", "Intern", "Liste"]);
  assert.deepEqual(subj(await get("/v1.0/me/mailFolders/inbox/messages?$filter=inferenceClassification ne 'other'&$top=2")), ["Antwort", "Hallo"]);
  assert.equal((await get("/v1.0/me/mailFolders/inbox/messages?$filter=inferenceClassification eq 'wichtig'")).statusCode, 400);
  assert.equal((await get("/v1.0/me/mailFolders/inbox/messages?$filter=inferenceClassification eq 'other' or isRead eq true")).statusCode, 400);
  // Kopfzeilen je UID nur einmal geholt
  const before = fake.headerFetches;
  await get("/v1.0/me/mailFolders/inbox/messages?$filter=inferenceClassification eq 'other'");
  assert.equal(fake.headerFetches, before, "Merkmale aus dem Speicher");

  // eine Nachricht umstellen (PATCH wie Graph), wirkt nur auf sie
  const hallo = all.find((m) => m.subject === "Hallo")!;
  const p = await send("PATCH", `/v1.0/me/messages/${hallo.id}`, { inferenceClassification: "other" });
  assert.equal(p.statusCode, 200, p.body);
  assert.equal(p.json().inferenceClassification, "other");
  assert.equal(p.json()["@idiotencloud.inferenceReason"], "message");
  assert.deepEqual(p.json().categories, [], "Schlüsselwort erscheint nicht als Kategorie");
  assert.ok(subj(await get("/v1.0/me/mailFolders/inbox/messages?$filter=inferenceClassification eq 'other'")).includes("Hallo"));
  assert.equal((await send("PATCH", `/v1.0/me/messages/${hallo.id}`, { inferenceClassification: "focused" })).json().inferenceClassification, "focused");
  assert.equal((await send("PATCH", `/v1.0/me/messages/${hallo.id}`, { inferenceClassification: "x" })).statusCode, 400);

  // Absender-Regel: gilt für künftige Mails, bestehende bleiben
  const c = await send("POST", "/v1.0/me/inferenceClassification/overrides", { classifyAs: "other", senderEmailAddress: { name: "Bert", address: "Bert@wolke.example" } });
  assert.equal(c.statusCode, 201, c.body);
  const ov = c.json();
  assert.equal(ov.classifyAs, "other");
  assert.deepEqual(ov.senderEmailAddress, { name: "Bert", address: "Bert@wolke.example" });
  fake.put("INBOX", mk("bert@wolke.example", "Neu"), [], new Date(Date.now() + 1000));
  const list2 = (await get("/v1.0/me/mailFolders/inbox/messages?$top=50")).json().value as Record<string, string>[];
  const r2 = Object.fromEntries(list2.map((m) => [m.subject, `${m.inferenceClassification} ${m["@idiotencloud.inferenceReason"]}`]));
  assert.equal(r2.Neu, "other override");
  assert.equal(r2.Intern, "focused organization", "ältere Mail des Absenders bleibt");
  // gleiche Adresse erneut: Regel wird geändert, nicht verdoppelt
  const c2 = await send("POST", "/v1.0/me/inferenceClassification/overrides", { classifyAs: "focused", senderEmailAddress: { address: "bert@wolke.example" } });
  assert.equal(c2.json().id, ov.id);
  const l = (await get("/v1.0/me/inferenceClassification/overrides")).json();
  assert.equal(l.value.length, 1);
  assert.equal(l.value[0].classifyAs, "focused");
  assert.equal((await get("/v1.0/me/inferenceClassification")).json().overrides.length, 1);
  const pa = await send("PATCH", `/v1.0/me/inferenceClassification/overrides/${ov.id}`, { classifyAs: "other" });
  assert.equal(pa.statusCode, 200, pa.body);
  assert.equal(pa.json().classifyAs, "other");
  assert.equal((await send("PATCH", `/v1.0/me/inferenceClassification/overrides/${ov.id}`, { senderEmailAddress: { address: "x@y.z" } })).statusCode, 400);
  assert.equal((await send("POST", "/v1.0/me/inferenceClassification/overrides", { classifyAs: "egal", senderEmailAddress: { address: "a@b.c" } })).statusCode, 400);
  assert.equal((await send("POST", "/v1.0/me/inferenceClassification/overrides", { classifyAs: "other" })).statusCode, 400);
  assert.equal((await send("DELETE", `/v1.0/me/inferenceClassification/overrides/${ov.id}`)).statusCode, 204);
  assert.equal((await send("DELETE", `/v1.0/me/inferenceClassification/overrides/${ov.id}`)).statusCode, 404);
  assert.equal((await get("/v1.0/me/inferenceClassification/overrides")).json().value.length, 0);
});

test("Relevant: gesendete Mail macht den Empfänger sofort bekannt; Kontakte nicht lesbar -> Einordnung läuft weiter", async () => {
  fake.put("INBOX", mk("neu@firma.example", "Erst", "List-Id: <l.firma.example>\n"), [], day(1));
  assert.equal((await get("/v1.0/me/messages")).json().value[0].inferenceClassification, "other");
  await send("POST", "/v1.0/me/sendMail", { message: { subject: "Hi", toRecipients: [{ emailAddress: { address: "neu@firma.example" } }] } });
  const m = (await get("/v1.0/me/mailFolders/inbox/messages")).json().value[0];
  assert.equal(`${m.inferenceClassification} ${m["@idiotencloud.inferenceReason"]}`, "focused replied");
  forgetKnown();
  setMailTestHooks({ contacts: async () => { throw new Error("CardDAV weg"); } });
  const r = await get("/v1.0/me/mailFolders/inbox/messages");
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().value[0]["@idiotencloud.inferenceReason"], "replied", "Gesendete Elemente reichen");
});

test("attachments: list, get, $value, add, delete; $value der Nachricht", async () => {
  const c = (await send("POST", "/v1.0/me/messages", { subject: "Mit Anhang", toRecipients: [{ emailAddress: { address: "a@example.org" } }] })).json();
  const a = await send("POST", `/v1.0/me/messages/${c.id}/attachments`, {
    "@odata.type": "#microsoft.graph.fileAttachment", name: "hallo.txt", contentType: "text/plain", contentBytes: Buffer.from("Hallo Welt").toString("base64"),
  });
  assert.equal(a.statusCode, 201);
  assert.equal(a.json().name, "hallo.txt");
  const list = (await get(`/v1.0/me/messages/${c.id}/attachments`)).json();
  assert.equal(list.value.length, 1);
  const attId = list.value[0].id;
  assert.equal(Buffer.from(list.value[0].contentBytes, "base64").toString(), "Hallo Welt");
  const one = await get(`/v1.0/me/messages/${c.id}/attachments/${attId}`);
  assert.equal(one.json()["@odata.type"], "#microsoft.graph.fileAttachment");
  const v = await get(`/v1.0/me/messages/${c.id}/attachments/${attId}/$value`);
  assert.equal(v.body, "Hallo Welt");
  const raw = await get(`/v1.0/me/messages/${c.id}/$value`);
  assert.match(raw.body, /Subject: Mit Anhang/);
  assert.equal((await send("DELETE", `/v1.0/me/messages/${c.id}/attachments/${attId}`)).statusCode, 204);
  assert.equal((await get(`/v1.0/me/messages/${c.id}/attachments`)).json().value.length, 0);
});

test("move/copy/delete: neue ID im Zielordner", async () => {
  fake.put("INBOX", mail(1));
  const id = (await get("/v1.0/me/messages")).json().value[0].id;
  const c = await send("POST", `/v1.0/me/messages/${id}/copy`, { destinationId: "archive" });
  assert.equal(c.statusCode, 201);
  const m = await send("POST", `/v1.0/me/messages/${id}/move`, { destinationId: "deleteditems" });
  assert.equal(m.statusCode, 201);
  assert.notEqual(m.json().id, id);
  assert.equal(fake.boxes.get("INBOX")!.msgs.length, 0);
  assert.equal((await get(`/v1.0/me/messages/${id}`)).statusCode, 404);
  // DELETE wie Graph: nach "Gelöschte Elemente"; dort erneut DELETE = endgültig; permanentDelete sofort
  assert.equal(fake.boxes.get("Trash")!.msgs.length, 1, "move nach deleteditems");
  assert.equal((await send("DELETE", `/v1.0/me/messages/${c.json().id}`)).statusCode, 204);
  assert.equal(fake.boxes.get("Archive")!.msgs.length, 0);
  assert.equal(fake.boxes.get("Trash")!.msgs.length, 2);
  const inTrash = (await get("/v1.0/me/mailFolders/deleteditems/messages")).json().value;
  assert.equal((await send("DELETE", `/v1.0/me/messages/${inTrash[0].id}`)).statusCode, 204);
  assert.equal(fake.boxes.get("Trash")!.msgs.length, 1);
  assert.equal((await send("POST", `/v1.0/me/messages/${inTrash[1].id}/permanentDelete`)).statusCode, 204);
  assert.equal(fake.boxes.get("Trash")!.msgs.length, 0);
});

test("delta: erst alles, dann neu/geändert/gelöscht mit @removed", async () => {
  const u1 = fake.put("INBOX", mail(1));
  const u2 = fake.put("INBOX", mail(2));
  fake.put("INBOX", mail(3));
  const first = (await get("/v1.0/me/mailFolders/inbox/messages/delta")).json();
  assert.equal(first.value.length, 3);
  const dl = new URL(first["@odata.deltaLink"]);
  assert.ok(dl.searchParams.get("$deltatoken"));
  const none = (await get(dl.pathname + dl.search)).json();
  assert.equal(none.value.length, 0);
  await fake.addFlags("INBOX", [u1], ["\\Seen"]);
  await fake.expunge("INBOX", [u2]);
  fake.put("INBOX", mail(4));
  const d = (await get(dl.pathname + dl.search)).json();
  const subjects = d.value.filter((m: { subject?: string }) => m.subject).map((m: { subject: string }) => m.subject).sort();
  assert.deepEqual(subjects, ["Test 1", "Test 4"]);
  const removed = d.value.filter((m: { "@removed"?: unknown }) => m["@removed"]);
  assert.equal(removed.length, 1);
  assert.deepEqual(removed[0]["@removed"], { reason: "deleted" });
  assert.ok(d["@odata.deltaLink"]);
});

test("delta: Seiten über odata.maxpagesize mit @odata.nextLink", async () => {
  for (let i = 1; i <= 5; i++) fake.put("INBOX", mail(i));
  const p1 = (await get("/v1.0/me/mailFolders/inbox/messages/delta", { prefer: "odata.maxpagesize=2" })).json();
  assert.equal(p1.value.length, 2);
  assert.ok(p1["@odata.nextLink"]);
  assert.equal(p1["@odata.deltaLink"], undefined);
  let link = new URL(p1["@odata.nextLink"]);
  let total = p1.value.length;
  let last = p1;
  while (last["@odata.nextLink"]) {
    link = new URL(last["@odata.nextLink"]);
    last = (await get(link.pathname + link.search, { prefer: "odata.maxpagesize=2" })).json();
    total += last.value.length;
  }
  assert.equal(total, 5);
  assert.ok(last["@odata.deltaLink"]);
});

test("mailboxSettings: GET/PATCH, Abwesenheit landet im Sieve-Skript", async () => {
  const g = (await get("/v1.0/me/mailboxSettings")).json();
  assert.equal(g.timeZone, "W. Europe Standard Time");
  assert.equal(g.automaticRepliesSetting.status, "disabled");
  assert.ok(g.archiveFolder);
  const p = await send("PATCH", "/v1.0/me/mailboxSettings", {
    timeZone: "UTC",
    automaticRepliesSetting: { status: "alwaysEnabled", externalReplyMessage: "<p>Bin im Urlaub</p>" },
  });
  assert.equal(p.statusCode, 200);
  assert.equal(p.json().timeZone, "UTC");
  // HTML-Antwort als :mime, intern (gleiche Domain) und extern, Betreff wie Exchange
  assert.match(sieve.script!, /if address :domain :is "from" "wolke\.example" \{\n {4}vacation :days 1 :subject "Automatische Antwort: \$\{graph_betreff\}" :addresses "alex@wolke\.example" :mime text:\r\nContent-Type: text\/html; charset=utf-8/);
  assert.match(sieve.script!, /<p>Bin im Urlaub<\/p>\r\n\.\r\n;\n {2}\} else \{/);
  assert.equal(sieve.active, "idiotencloud-graph");
  const g2 = (await get("/v1.0/me/mailboxSettings")).json();
  assert.equal(g2.timeZone, "UTC");
  assert.equal(g2.automaticRepliesSetting.status, "alwaysEnabled");
  assert.equal((await send("PATCH", "/v1.0/me/mailboxSettings", { workingHours: {} })).statusCode, 400);
});

test("mailboxSettings: ManageSieve nicht erreichbar -> 502 serviceNotAvailable, Verbindung wird geschlossen", async () => {
  const { Upstream } = await import("../errors.js");
  let closed = 0;
  const broken = Object.assign(new MemorySieveClient(), {
    list: async () => { throw Upstream("Mailcow ManageSieve", "Verbindung abgelehnt"); },
    close: async () => { closed++; },
  });
  setMailTestHooks({ settings: async () => new SieveSettingsStore(broken) });
  const r = await get("/v1.0/me/mailboxSettings");
  assert.equal(r.statusCode, 502);
  assert.equal(r.json().error.code, "serviceNotAvailable");
  assert.equal(closed, 1);
});

test("mailboxSettings: Abwesenheit prüfen (scheduled braucht Zeitraum, Ende nach Beginn)", async () => {
  const bad = await send("PATCH", "/v1.0/me/mailboxSettings", { automaticRepliesSetting: { status: "scheduled" } });
  assert.equal(bad.statusCode, 400);
  const rev = await send("PATCH", "/v1.0/me/mailboxSettings", { automaticRepliesSetting: {
    status: "scheduled", scheduledStartDateTime: { dateTime: "2026-12-24T00:00:00", timeZone: "W. Europe Standard Time" },
    scheduledEndDateTime: { dateTime: "2026-12-20T00:00:00", timeZone: "W. Europe Standard Time" } } });
  assert.equal(rev.statusCode, 400);
  const ok = await send("PATCH", "/v1.0/me/mailboxSettings", { automaticRepliesSetting: {
    status: "scheduled", externalAudience: "none", internalReplyMessage: "Bin weg",
    scheduledStartDateTime: { dateTime: "2026-12-20T00:00:00", timeZone: "W. Europe Standard Time" },
    scheduledEndDateTime: { dateTime: "2027-01-06T00:00:00", timeZone: "W. Europe Standard Time" } } });
  assert.equal(ok.statusCode, 200);
  // Mitteleuropa: 00:00 Ortszeit = 23:00 UTC am Vortag; nur interne Absender bekommen eine Antwort
  assert.match(sieve.script!, /currentdate :zone "\+0000" :value "ge" "iso8601" "2026-12-19T23:00:00Z"/);
  assert.match(sieve.script!, /currentdate :zone "\+0000" :value "lt" "iso8601" "2027-01-05T23:00:00Z"/);
  assert.doesNotMatch(sieve.script!, /\} else \{/);
  const g = (await get("/v1.0/me/mailboxSettings/automaticRepliesSetting")).json();
  assert.equal(g.status, "scheduled");
  assert.equal(g.internalReplyMessage, "Bin weg");
});

test("mailboxSettings/automaticRepliesSetting als Unterpfad: GET/PATCH unter /me und /users/{id}", async () => {
  const g0 = await get("/v1.0/users/alex@wolke.example/mailboxSettings/automaticRepliesSetting");
  assert.equal(g0.statusCode, 200, g0.body);
  assert.equal(g0.json().status, "disabled");
  assert.match(g0.json()["@odata.context"], /mailboxSettings\/automaticRepliesSetting$/);
  const p = await send("PATCH", "/v1.0/me/mailboxSettings/automaticRepliesSetting", { status: "alwaysEnabled", externalReplyMessage: "Bin im Urlaub" });
  assert.equal(p.statusCode, 200, p.body);
  assert.equal(p.json().status, "alwaysEnabled");
  assert.equal(p.json().externalReplyMessage, "Bin im Urlaub");
  assert.match(sieve.script!, /vacation/);
  // nur das Teilfeld ändern, der Rest bleibt
  const p2 = await send("PATCH", "/v1.0/users/alex@wolke.example/mailboxSettings/automaticRepliesSetting", { internalReplyMessage: "Intern weg" });
  assert.equal(p2.statusCode, 200, p2.body);
  const g = (await get("/v1.0/me/mailboxSettings")).json();
  assert.equal(g.automaticRepliesSetting.status, "alwaysEnabled");
  assert.equal(g.automaticRepliesSetting.externalReplyMessage, "Bin im Urlaub");
  assert.equal(g.automaticRepliesSetting.internalReplyMessage, "Intern weg");
  assert.equal((await send("PATCH", "/v1.0/me/mailboxSettings/automaticRepliesSetting", { status: "gibtsnicht" })).statusCode, 400);
  assert.equal((await send("PATCH", "/v1.0/me/mailboxSettings/automaticRepliesSetting", { status: "scheduled" })).statusCode, 400);
});

const SOGO_SCRIPT = [
  'require ["vacation","fileinto","envelope","date","relational"];',
  'if anyof (header :contains "subject" "Werbung") {',
  '    fileinto "Junk";',
  '    stop;',
  '}',
  'if allof ( currentdate :value "ge" "date" "2026-12-20", currentdate :value "le" "date" "2027-01-06" ) {',
  'vacation :days 7 :addresses ["alex@wolke.example"] :subject "Urlaub" text:',
  "Ich bin im Urlaub.",
  "..Punktzeile",
  ".",
  ";",
  "}",
  "",
].join("\r\n");

test("Sieve mit SOGo: SOGo-Skript bleibt unangetastet, wird eingebunden, Abwesenheit sichtbar", async () => {
  sieve.scripts.set("sogo", SOGO_SCRIPT);
  sieve.active = "sogo";
  const g = (await get("/v1.0/me/mailboxSettings")).json();
  assert.equal(g.automaticRepliesSetting.status, "scheduled");
  assert.equal(g.automaticRepliesSetting.externalReplyMessage, "Ich bin im Urlaub.\n.Punktzeile");
  assert.equal(g.automaticRepliesSetting.scheduledStartDateTime.dateTime, "2026-12-20T00:00:00.0000000");
  const rules = (await get("/v1.0/me/mailFolders/inbox/messageRules")).json().value;
  assert.equal(rules.length, 1);
  assert.equal(rules[0].isReadOnly, true);
  assert.equal(rules[0].displayName, "SOGo-Filter");
  assert.equal((await send("DELETE", `/v1.0/me/mailFolders/inbox/messageRules/${rules[0].id}`)).statusCode, 400);
  assert.equal(sieve.script, undefined, "Lesen allein legt nichts an");

  // Graph-Regel: Graph-Skript wird aktiv und bindet "sogo" ein; sogo bleibt Byte für Byte gleich
  const c = await send("POST", "/v1.0/me/mailFolders/inbox/messageRules", { displayName: "Chef", conditions: { senderContains: ["chef@"] }, actions: { markAsRead: true } });
  assert.equal(c.statusCode, 201);
  assert.equal(sieve.active, "idiotencloud-graph");
  assert.match(sieve.script!, /include :personal :optional "sogo";\n$/);
  assert.equal(sieve.scripts.get("sogo"), SOGO_SCRIPT);
  assert.doesNotMatch(sieve.script!, /vacation :days 1/, "SOGo-Abwesenheit gilt weiter, keine zweite");

  // Graph setzt die Abwesenheit: Kopie des SOGo-Skripts ohne vacation wird eingebunden
  const p = await send("PATCH", "/v1.0/me/mailboxSettings", { automaticRepliesSetting: { status: "alwaysEnabled", externalReplyMessage: "Graph-Text" } });
  assert.equal(p.statusCode, 200);
  assert.match(sieve.script!, /include :personal :optional "idiotencloud-graph-fremd";/);
  const copy = sieve.scripts.get("idiotencloud-graph-fremd")!;
  assert.doesNotMatch(copy, /vacation :days 7/);
  assert.match(copy, /fileinto "Junk";/);
  assert.equal(sieve.scripts.get("sogo"), SOGO_SCRIPT);
  assert.equal((await get("/v1.0/me/mailboxSettings")).json().automaticRepliesSetting.externalReplyMessage, "Graph-Text");

  // SOGo speichert neu (aktiviert sein Skript, neue Abwesenheit): zuletzt geschrieben gewinnt, Graph heilt die Einbindung
  sieve.scripts.set("sogo", SOGO_SCRIPT.replace("Ich bin im Urlaub.", "Neu aus SOGo."));
  sieve.active = "sogo";
  const g2 = (await get("/v1.0/me/mailboxSettings")).json();
  assert.equal(g2.automaticRepliesSetting.externalReplyMessage, "Neu aus SOGo.\n.Punktzeile");
  assert.equal(sieve.active, "idiotencloud-graph");
  assert.match(sieve.script!, /include :personal :optional "sogo";/);
  assert.equal(sieve.scripts.has("idiotencloud-graph-fremd"), false, "Kopie wird entfernt");
  assert.equal((await get("/v1.0/me/mailFolders/inbox/messageRules")).json().value.length, 2);
});

test("messageRules: anlegen, lesen, ändern, löschen -> Sieve", async () => {
  const c = await send("POST", "/v1.0/me/mailFolders/inbox/messageRules", {
    displayName: "Newsletter", sequence: 1, isEnabled: true,
    conditions: { senderContains: ["newsletter@"] },
    actions: { moveToFolder: "archive", markAsRead: true, stopProcessingRules: true },
  });
  assert.equal(c.statusCode, 201);
  const id = c.json().id;
  assert.match(sieve.script!, /if address :contains "from" "newsletter@" \{\n {2}addflag "\\\\Seen";\n {2}fileinto "Archive";\n {2}stop;\n\}/);
  assert.equal((await get("/v1.0/me/mailFolders/inbox/messageRules")).json().value.length, 1);
  const p = await send("PATCH", `/v1.0/me/mailFolders/inbox/messageRules/${id}`, { isEnabled: false });
  assert.equal(p.json().isEnabled, false);
  assert.doesNotMatch(sieve.script!, /fileinto "Archive"/);
  assert.equal((await send("POST", "/v1.0/me/mailFolders/inbox/messageRules", { displayName: "x", actions: { forwardTo: [] } })).statusCode, 400);
  assert.equal((await send("DELETE", `/v1.0/me/mailFolders/inbox/messageRules/${id}`)).statusCode, 204);
  assert.equal((await get(`/v1.0/me/mailFolders/inbox/messageRules/${id}`)).statusCode, 404);
});

const draft = async () =>
  (await send("POST", "/v1.0/me/messages", { subject: "Gross", body: { contentType: "text", content: "Anbei" }, toRecipients: [{ emailAddress: { address: "a@example.org" } }] })).json();
const bytes = (n: number) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + 7) & 0xff; return b; };
const put = (url: string, data: Buffer, start: number, total: number) =>
  app.inject({ method: "PUT", url, headers: { "content-type": "application/octet-stream", "content-range": `bytes ${start}-${start + data.length - 1}/${total}` }, payload: data });

test("createUploadSession: Teilstücke per PUT, Abschluss hängt den Anhang an, $value als Datenstrom", async () => {
  const d = await draft();
  const size = 3 * 1024 * 1024 + 123_457;
  const s = await send("POST", `/v1.0/me/messages/${d.id}/attachments/createUploadSession`, {
    AttachmentItem: { attachmentType: "file", name: "gross.bin", size, contentType: "application/x-test" },
  });
  assert.equal(s.statusCode, 201);
  const sess = s.json();
  assert.match(sess["@odata.context"], /\$metadata#microsoft\.graph\.uploadSession$/);
  assert.deepEqual(sess.nextExpectedRanges, ["0-"]);
  assert.ok(Date.parse(sess.expirationDateTime) > Date.now());
  const u = new URL(sess.uploadUrl);
  assert.match(u.pathname, /^\/v1\.0\/attachmentSessions\/[\w-]{40,}$/);
  const data = bytes(size);
  const half = 2 * 1024 * 1024;
  // falscher Anfang -> 416, falsche Gesamtgrösse -> 400
  assert.equal((await put(u.pathname, data.subarray(10, 20), 10, size)).statusCode, 416);
  assert.equal((await put(u.pathname, data.subarray(0, 10), 0, size + 1)).statusCode, 400);
  const p1 = await put(u.pathname, data.subarray(0, half), 0, size);
  assert.equal(p1.statusCode, 200);
  assert.deepEqual(p1.json().nextExpectedRanges, [`${half}-`]);
  assert.deepEqual((await app.inject({ method: "GET", url: u.pathname })).json().nextExpectedRanges, [`${half}-`]);
  // Wiederholung des ersten Teils wird ohne Fehler beantwortet
  assert.equal((await put(u.pathname, data.subarray(0, half), 0, size)).statusCode, 200);
  const p2 = await put(u.pathname, data.subarray(half), half, size);
  assert.equal(p2.statusCode, 201);
  assert.equal(p2.body, "");
  const loc = p2.headers.location as string;
  const m = /messages\('([^']+)'\)\/attachments\('([^']+)'\)$/.exec(loc);
  assert.ok(m, loc);
  // Sitzung ist verbraucht
  assert.equal((await app.inject({ method: "GET", url: u.pathname })).statusCode, 404);
  const list = (await get(`/v1.0/me/messages/${m![1]}/attachments?$select=name,size,contentType`)).json();
  assert.equal(list.value.length, 1);
  assert.equal(list.value[0].name, "gross.bin");
  assert.equal(list.value[0].contentType, "application/x-test");
  // alte Entwurfs-ID gilt weiter (Alias)
  assert.equal((await get(`/v1.0/me/messages/${d.id}/attachments`)).json().value.length, 1);
  const before = fake.streamsOpened;
  const v = await get(`/v1.0/me/messages/${m![1]}/attachments/${m![2]}/$value`);
  assert.equal(v.statusCode, 200);
  assert.equal(v.headers["content-type"], "application/x-test");
  assert.ok(v.rawPayload.equals(data), "Inhalt Byte für Byte gleich");
  assert.equal(fake.streamsOpened, before + 1);
  assert.equal((await get(`/v1.0/me/messages/${m![1]}/attachments/${ids.encodeAttachmentId(5)}/$value`)).statusCode, 404);
  const raw = await get(`/v1.0/me/messages/${m![1]}/$value`);
  assert.match(raw.body, /filename=gross\.bin|filename="gross\.bin"/);
});

test("grosse Nachricht (> 1 MB): Anzeige über Datenstrom, gleiche Felder wie klein", async () => {
  const big = Buffer.alloc(2 * 1024 * 1024, 65).toString("base64");
  const mime = `From: Anna <anna@example.org>\nTo: alex@wolke.example\nSubject: Gross\nMessage-ID: <g1@example.org>\nMIME-Version: 1.0\nContent-Type: multipart/mixed; boundary="b"\n\n--b\nContent-Type: text/plain; charset=utf-8\n\nGrosser Text\n--b\nContent-Type: application/octet-stream\nContent-Disposition: attachment; filename="a.bin"\nContent-Transfer-Encoding: base64\n\n${big.replace(/(.{76})/g, "$1\n")}\n--b--\n`;
  fake.put("INBOX", mime, [], day(1));
  const before = fake.streamsOpened;
  const list = (await get("/v1.0/me/mailFolders/inbox/messages")).json();
  assert.equal(fake.streamsOpened, before + 1);
  const m = list.value[0];
  assert.equal(m.subject, "Gross");
  assert.equal(m.hasAttachments, true);
  assert.equal(m.bodyPreview, "Grosser Text");
  assert.equal(m.internetMessageId, "<g1@example.org>");
  const one = (await get(`/v1.0/me/messages/${m.id}`)).json();
  assert.equal(one.from.emailAddress.address, "anna@example.org");
  const att = (await get(`/v1.0/me/messages/${m.id}/attachments?$select=name,size`)).json().value[0];
  assert.equal(att.size, 2 * 1024 * 1024);
});

test("createUploadSession: Grenzen und Fehler wie Graph", async (t) => {
  // grosse Körper werden ohne Anmeldung gar nicht erst gelesen (401 im Berechtigungs-Hook): Test-Anmeldung auch dort
  const { setAuthOverride } = await import("../auth.js");
  setAuthOverride(async () => caller);
  t.after(() => setAuthOverride(undefined));
  const d = await draft();
  const small = await send("POST", `/v1.0/me/messages/${d.id}/attachments/createUploadSession`, { AttachmentItem: { attachmentType: "file", name: "x", size: 1000 } });
  assert.equal(small.statusCode, 400);
  assert.equal(small.json().error.code, "ErrorAttachmentSizeShouldNotBeLessThanMinimumSize");
  const big = await send("POST", `/v1.0/me/messages/${d.id}/attachments/createUploadSession`, { AttachmentItem: { attachmentType: "file", name: "x", size: 151 * 1024 * 1024 } });
  assert.equal(big.json().error.code, "ErrorAttachmentSizeLimitExceeded");
  assert.equal((await send("POST", `/v1.0/me/messages/${d.id}/attachments/createUploadSession`, {})).statusCode, 400);
  assert.equal((await send("POST", `/v1.0/me/messages/${d.id}/attachments/createUploadSession`, { AttachmentItem: { attachmentType: "reference", name: "x", size: 4e6 } })).statusCode, 400);
  assert.equal((await app.inject({ method: "PUT", url: "/v1.0/attachmentSessions/gibtsnicht", headers: { "content-type": "application/octet-stream", "content-range": "bytes 0-0/1" }, payload: Buffer.from("x") })).statusCode, 404);
  const s = (await send("POST", `/v1.0/me/messages/${d.id}/attachments/createUploadSession`, { AttachmentItem: { attachmentType: "file", name: "x.bin", size: 4_000_000 } })).json();
  const u = new URL(s.uploadUrl);
  // Teilstück ab 4 MB -> 413 (Graph: jede Anfrage unter 4 MB)
  const tooLarge = await put(u.pathname, bytes(4 * 1024 * 1024 + 1), 0, 4_000_000 + 1_000_000);
  assert.equal(tooLarge.statusCode, 400, "Gesamtgrösse passt nicht");
  const s5 = (await send("POST", `/v1.0/me/messages/${d.id}/attachments/createUploadSession`, { AttachmentItem: { attachmentType: "file", name: "y.bin", size: 5_000_000 } })).json();
  const big4 = await put(new URL(s5.uploadUrl).pathname, bytes(4 * 1024 * 1024 + 1), 0, 5_000_000);
  assert.equal(big4.statusCode, 413);
  assert.equal(big4.json().error.code, "RequestEntityTooLarge");
  assert.equal((await app.inject({ method: "DELETE", url: u.pathname })).statusCode, 204);
  assert.equal((await app.inject({ method: "GET", url: u.pathname })).statusCode, 404);
  // direktes POST über 3 MB -> 413 mit Hinweis auf die Upload-Sitzung
  const tooBig = await send("POST", `/v1.0/me/messages/${d.id}/attachments`, {
    "@odata.type": "#microsoft.graph.fileAttachment", name: "gross.bin", contentBytes: bytes(3 * 1024 * 1024 + 1).toString("base64"),
  });
  assert.equal(tooBig.statusCode, 413);
  assert.equal(tooBig.json().error.code, "ErrorAttachmentSizeLimitExceeded");
  assert.match(tooBig.json().error.message, /createUploadSession/);
  // Körper über 5 MB -> 413 im Graph-Fehlerformat (nicht 500)
  const huge = await app.inject({ method: "POST", url: "/v1.0/me/sendMail", headers: { "content-type": "application/json" }, payload: JSON.stringify({ x: "a".repeat(6 * 1024 * 1024) }) });
  assert.equal(huge.statusCode, 413);
  assert.equal(huge.json().error.code, "RequestEntityTooLarge");
});

test("$search mit KQL: from:, subject:, Phrase, Datum", async () => {
  fake.put("INBOX", mail(1, "", "Die Rechnung kommt"), [], day(1));
  fake.put("INBOX", mail(2).replace("anna@example.org", "bert@example.org"), [], day(2));
  fake.put("INBOX", mail(3, "", "Rechnung anbei"), [], day(3));
  const search = (q: string) => get(`/v1.0/me/messages?$search=${encodeURIComponent(q)}`);
  const s = (await search('"from:anna Rechnung"')).json();
  assert.deepEqual(s.value.map((m: { subject: string }) => m.subject).sort(), ["Test 1", "Test 3"]);
  const p = (await search('"subject:\\"Test 2\\""')).json();
  assert.deepEqual(p.value.map((m: { subject: string }) => m.subject), ["Test 2"]);
  const r = (await search('"received>=2026-11-02 Rechnung"')).json();
  assert.deepEqual(r.value.map((m: { subject: string }) => m.subject), ["Test 3"]);
  const n = (await search('"Rechnung -from:bert OR subject:nix"')).json();
  assert.deepEqual(n.value.map((m: { subject: string }) => m.subject).sort(), ["Test 1", "Test 3"]);
  assert.equal((await search('"received>=morgen"')).statusCode, 400);
});

test("search/query: Mailtreffer mit hitId, rank, summary und resource", async (t) => {
  const { setAuthOverride } = await import("../auth.js");
  setAuthOverride(async () => caller);
  t.after(() => setAuthOverride(undefined));
  fake.put("INBOX", mail(1, "", "Hier ist die Rechnung für November, bitte prüfen."), [], day(1));
  fake.put("Archive", mail(2, "", "Alte Rechnung"), [], day(2));
  fake.put("INBOX", mail(3, "", "Nichts"), [], day(3));
  const r =await app.inject({ method: "POST", url: "/v1.0/search/query", payload: { requests: [{ entityTypes: ["message"], query: { queryString: "Rechnung" }, from: 0, size: 1 }] } });
  assert.equal(r.statusCode, 200);
  const c = r.json().value[0].hitsContainers[0];
  assert.equal(c.total, 2);
  assert.equal(c.moreResultsAvailable, true);
  assert.equal(c.hits.length, 1);
  const h = c.hits[0];
  assert.equal(h.rank, 1);
  assert.equal(h.resource["@odata.type"], "#microsoft.graph.message");
  assert.equal(h.resource.subject, "Test 2", "neueste zuerst");
  assert.equal(h.hitId, h.resource.id);
  assert.match(h.summary, /<c0>Rechnung<\/c0>/);
  assert.equal(h.resource.body, undefined);
  const r2 = await app.inject({ method: "POST", url: "/v1.0/search/query", payload: { requests: [{ entityTypes: ["message"], query: { queryString: "Rechnung" }, from: 1, size: 5, fields: ["subject"] }] } });
  const h2 = r2.json().value[0].hitsContainers[0].hits[0];
  assert.equal(h2.rank, 2);
  assert.deepEqual(Object.keys(h2.resource).sort(), ["@odata.type", "id", "subject"]);
});

test("Schreibvorgänge melden Änderungen an /subscriptions (notifyChange)", async () => {
  const subs = await import("../lib/subscriptions.js");
  const store = new subs.MemoryStore();
  const exp = new Date(Date.now() + 3600_000).toISOString();
  const base = { ownerId: "u1", notificationUrl: "https://hook.test/x", expirationDateTime: exp, creatorId: "u1", latestSupportedTlsVersion: "v1_2" };
  await store.create({ ...base, id: "s1", resource: "me/messages", changeType: "created,updated,deleted" });
  await store.create({ ...base, id: "s2", resource: "me/mailFolders('drafts')/messages", changeType: "created" });
  subs.setSubscriptionStore(store);
  const got: { subscriptionId: string; changeType: string; resource: string }[] = [];
  subs.setFetch(async (_u, init) => {
    got.push(...JSON.parse(String((init as RequestInit).body)).value);
    return new Response("", { status: 202 });
  });
  try {
    const d = await draft();
    await send("PATCH", `/v1.0/me/messages/${d.id}`, { isRead: false });
    await send("DELETE", `/v1.0/me/messages/${d.id}`);
    for (let i = 0; i < 50 && got.length < 5; i++) await new Promise((r) => setTimeout(r, 10));
    const s1 = got.filter((g) => g.subscriptionId === "s1").map((g) => g.changeType);
    // DELETE = Verschieben nach Gelöschte Elemente: neu dort, weg aus Entwürfe
    assert.deepEqual(s1, ["created", "updated", "created", "deleted"]);
    const s2 = got.filter((g) => g.subscriptionId === "s2");
    assert.equal(s2.length, 1);
    assert.match(s2[0].resource, /^users\/u1\/mailFolders\('drafts'\)\/messages\//);
  } finally {
    subs.setSubscriptionStore(new subs.MemoryStore());
    subs.setFetch((...a) => fetch(...a));
  }
});

test("OpenAPI enthält Mail-Pfade", async () => {
  const r = (await get("/openapi.json")).json();
  assert.ok(r.paths["/v1.0/me/mailFolders/{folderId}/messages/delta"]);
  assert.ok(r.paths["/v1.0/users/{userId}/sendMail"]);
});

after(async () => {
  await app.close();
});

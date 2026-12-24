// Freigegebene Postfächer: Liste aus dem geteilten IMAP-Namensraum, /users/{postfach}/… über die eigene Anmeldung,
// 403 ohne Freigabe, Lesen/Verschieben/Löschen in den Ordnern des Postfachs, Senden als (Absender, Gesendet-Kopie).
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
const { buildApp } = await import("../app.js");
const { setMailTestHooks } = await import("../mail/context.js");
const { setAuthOverride } = await import("../auth.js");
const { FakeMailBackend } = await import("../mail/fake.js");
const { SieveSettingsStore, MemorySieveClient } = await import("../mail/sieve.js");
const { sharedMailboxesFrom, guessSpecialUse, SharedMailBackend, forgetSharedMailboxes } = await import("../mail/shared.js");
const { decide } = await import("../lib/permissions.js");
const { forgetKnown } = await import("../mail/inference.js");
const kit = await import("./mailserver-kit.js");
const { ImapBackend, closeImapPool } = await import("../mail/imap.js");
type Caller = import("../auth.js").Caller;

const SHARED = "info@wolke.example";
const alex: Caller = { id: "u1", username: "alex", email: "alex@wolke.example", name: "Alex", groups: [], scopes: [], token: "t", claims: {} };
const appCaller: Caller = { id: "app", username: "service-account-app", groups: [], scopes: [], token: "ta", claims: { client_id: "app" }, app: { clientId: "app", roles: ["Mail.Read", "Mail.Send"] } };

let who: Caller = alex;
let fake: InstanceType<typeof FakeMailBackend>;
/** wie oft ein Postfach direkt (mit mailbox-Argument) geöffnet werden sollte – delegiert darf das nie passieren */
let direct: string[] = [];
const app = await buildApp();

function mail(n: number, extra = "") {
  return `From: Anna <anna@example.org>\nTo: Info <${SHARED}>\nSubject: Anfrage ${n}\nMessage-ID: <s${n}@example.org>\nDate: Mon, 02 Nov 2026 10:0${n % 10}:00 +0000\n${extra}Content-Type: text/plain; charset=utf-8\n\nHallo ${n}\n`;
}

beforeEach(async () => {
  fake = new FakeMailBackend();
  for (const f of ["INBOX", "Sent", "Drafts", "Archive", "Junk", "Trash"]) fake.addSharedFolder(SHARED, f);
  direct = [];
  who = alex;
  forgetSharedMailboxes();
  forgetKnown();
  const { kv } = await import("../lib/store.js");
  for (const ns of ["mail.mailboxLanguage", "mail.mailboxTimeZone", "mail.inferenceOverrides"])
    for (const e of await kv().list(ns)) await kv().delete(ns, e.key);
  setAuthOverride(async () => who);
  setMailTestHooks({
    auth: async () => who,
    backend: async (_c, mailbox) => { if (mailbox) direct.push(mailbox); return fake; },
    settings: async () => new SieveSettingsStore(new MemorySieveClient(), "alex@wolke.example"),
    contacts: async () => [],
  });
});
after(async () => { setAuthOverride(undefined); await app.close(); await closeImapPool(); });

const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: "GET", url, headers });
const send = (method: "POST" | "PATCH" | "DELETE", url: string, payload?: unknown) =>
  app.inject({ method, url, ...(payload !== undefined ? { payload: payload as object } : {}) });
const base = `/v1.0/users/${SHARED}`;

// ---------------------------------------------------------------- reine Funktionen
test("sharedMailboxesFrom: Postfächer aus dem geteilten Namensraum, Knoten ohne Ordner zählen nicht, Adresse klein", () => {
  const f = (path: string, extra: Partial<import("../mail/types.js").FolderInfo> = {}) => ({ path, name: path.split("/").pop()!, delimiter: "/", ...extra });
  const list = sharedMailboxesFrom([
    f("INBOX"), f("Sent", { specialUse: "\\Sent" }),
    f("Shared/Info@wolke.example/INBOX", { foreign: true, sharedPrefix: "Shared/" }),
    f("Shared/Info@wolke.example/Sent", { foreign: true, sharedPrefix: "Shared/" }),
    f("Shared/buchhaltung@wolke.example/INBOX", { foreign: true, sharedPrefix: "Shared/" }),
    f("Shared/kaputt", { foreign: true, sharedPrefix: "Shared/" }),
    f("Other Users/anna/INBOX", { foreign: true, sharedPrefix: "Other Users/" }),
  ]);
  assert.deepEqual(list.map((m) => [m.address, m.root, m.folders]), [
    ["anna", "Other Users/anna/", 1],
    ["buchhaltung@wolke.example", "Shared/buchhaltung@wolke.example/", 1],
    ["info@wolke.example", "Shared/Info@wolke.example/", 2],
  ]);
  assert.equal(guessSpecialUse("Sent", "/"), "\\Sent");
  assert.equal(guessSpecialUse("Deleted Items", "/"), "\\Trash");
  assert.equal(guessSpecialUse("Projekte/Sent", "/"), undefined, "nur oberste Ebene");
  assert.equal(guessSpecialUse("Kunden", "/"), undefined);
});

test("SharedMailBackend: Pfade unter der Wurzel, Liste relativ mit Standardordnern, ohne Freigabe 403", async () => {
  const uid = fake.put(`Shared/${SHARED}/INBOX`, mail(1));
  const mb = new SharedMailBackend(fake, "Info@wolke.example");
  const all = await mb.listFolders();
  assert.deepEqual(all.map((f) => f.path).sort(), ["Archive", "Drafts", "INBOX", "Junk", "Sent", "Trash"]);
  assert.equal(all.find((f) => f.path === "Sent")!.specialUse, "\\Sent", "SPECIAL-USE aus dem Namen, Dovecot meldet im Shared-Namensraum keins");
  assert.equal(all.some((f) => f.foreign), false);
  assert.equal((await mb.status("INBOX")).messages, 1);
  assert.deepEqual((await mb.search("INBOX", { all: true })).map((h) => h.uid), [uid]);
  await mb.move("INBOX", [uid], "Archive");
  assert.equal(fake.boxes.get(`Shared/${SHARED}/Archive`)!.msgs.length, 1);
  await mb.createFolder("Kunden");
  assert.ok(fake.boxes.has(`Shared/${SHARED}/Kunden`));
  assert.ok((await mb.listFolders()).some((f) => f.path === "Kunden"));
  const none = new SharedMailBackend(fake, "anna@wolke.example");
  assert.deepEqual(await none.listFolders(), []);
  await assert.rejects(none.status("INBOX"), (e: { code?: string; status?: number }) => e.code === "ErrorAccessDenied" && e.status === 403);
});

test("ImapBackend: Ordner des geteilten Namensraums tragen das Präfix (NAMESPACE und Dovecot-Vorgabe)", async () => {
  const list = ['(\\HasNoChildren) "/" INBOX', '(\\Noselect \\HasChildren) "/" Shared', '(\\Noselect \\HasChildren) "/" "Shared/x@wolke.example"', '(\\HasNoChildren) "/" "Shared/x@wolke.example/INBOX"', '(\\HasNoChildren) "/" "Shared/x@wolke.example/Sent"'];
  for (const namespace of [undefined, '(("" "/")) (("Shared/" "/")) NIL']) {
    const s = await kit.fakeImap({ list, namespace });
    const mb = new ImapBackend({ host: "127.0.0.1", imapPort: s.port, smtpPort: 0, user: "alex@wolke.example", pass: "geheim", secure: false });
    try {
      const all = await mb.listFolders();
      const boxes = sharedMailboxesFrom(all);
      assert.deepEqual(boxes.map((b) => [b.address, b.root, b.folders]), [["x@wolke.example", "Shared/x@wolke.example/", 2]], namespace ?? "ohne NAMESPACE");
      const shared = new SharedMailBackend(mb, "x@wolke.example");
      assert.deepEqual((await shared.listFolders()).map((f) => [f.path, f.specialUse]).sort(), [["INBOX", undefined], ["Sent", "\\Sent"]]);
    } finally { await mb.close(); await s.close(); }
  }
});

// ---------------------------------------------------------------- Liste und Zugriff
test("GET /me/sharedMailboxes: Postfächer mit Ordnerzahl; nur delegiert", async () => {
  fake.addSharedFolder("buchhaltung@wolke.example", "INBOX");
  const r = await get("/v1.0/me/sharedMailboxes");
  assert.equal(r.statusCode, 200, r.body);
  assert.match(r.json()["@odata.context"], /users\('u1'\)\/sharedMailboxes$/);
  assert.deepEqual(r.json().value, [
    { id: "buchhaltung@wolke.example", emailAddress: "buchhaltung@wolke.example", displayName: "buchhaltung@wolke.example", folderCount: 1 },
    { id: SHARED, emailAddress: SHARED, displayName: SHARED, folderCount: 6 },
  ]);
  assert.equal(decide("GET", "/v1.0/me/sharedMailboxes").kind, "delegatedOnly");
  who = appCaller;
  const a = await get("/v1.0/me/sharedMailboxes");
  assert.equal(a.statusCode, 403);
  assert.equal(a.json().error.code, "ErrorAccessDenied");
});

test("Zugriff: freigegebenes Postfach 200 über die eigene Anmeldung, fremdes ohne ACL 403 ErrorAccessDenied", async () => {
  const r = await get(`${base}/mailFolders`);
  assert.equal(r.statusCode, 200, r.body);
  assert.match(r.json()["@odata.context"], /users\('info@wolke.example'\)\/mailFolders$/);
  const byWk = Object.fromEntries(r.json().value.map((f: { wellKnownName: string }) => [f.wellKnownName, f]));
  for (const wk of ["inbox", "drafts", "sentitems", "deleteditems", "junkemail", "archive"]) assert.ok(byWk[wk], wk);
  assert.equal(byWk.inbox.displayName, "Posteingang");
  assert.equal(byWk.sentitems.displayName, "Gesendete Elemente");
  assert.deepEqual(direct, [], "das fremde Postfach wird nie mit eigenem Zugang geöffnet");
  // Gross-/Kleinschreibung der Adresse im Pfad ist egal
  assert.equal((await get("/v1.0/users/Info@Wolke.Example/mailFolders/inbox")).statusCode, 200);

  const d = await get("/v1.0/users/anna@wolke.example/mailFolders");
  assert.equal(d.statusCode, 403);
  assert.equal(d.json().error.code, "ErrorAccessDenied");
  assert.equal((await get("/v1.0/users/anna@wolke.example/messages")).statusCode, 403);
  assert.equal((await send("POST", "/v1.0/users/anna@wolke.example/sendMail", { message: { subject: "x", toRecipients: [{ emailAddress: { address: "x@example.org" } }] } })).statusCode, 403);
  assert.equal(fake.sent.length, 0);
  // Einstellungen und Regeln gehören dem Postfach, nicht dem Berechtigten (wie Graph: 403)
  assert.equal((await get(`${base}/mailboxSettings`)).statusCode, 403);
  assert.equal((await get(`${base}/mailFolders/inbox/messageRules`)).statusCode, 403);
  // Anwendung: eigener Zugang des Zielpostfachs wie bisher (Rolle Mail.Read)
  who = appCaller;
  assert.equal((await get("/v1.0/users/anna@wolke.example/mailFolders")).statusCode, 200);
  assert.deepEqual(direct, ["anna@wolke.example"]);
});

test("Freigabe entzogen: nach der Merkfrist 403 (Liste kurz gemerkt)", async () => {
  assert.equal((await get(`${base}/mailFolders/inbox`)).statusCode, 200);
  for (const p of [...fake.boxes.keys()]) if (p.startsWith("Shared/")) fake.boxes.delete(p);
  forgetSharedMailboxes();
  assert.equal((await get(`${base}/mailFolders/inbox`)).statusCode, 403);
});

// ---------------------------------------------------------------- Nachrichten im freigegebenen Postfach
test("messages: lesen, markieren, verschieben, löschen – alles in den Ordnern des freigegebenen Postfachs", async () => {
  const inbox = `Shared/${SHARED}/INBOX`;
  fake.put(inbox, mail(1));
  fake.put(inbox, mail(2), ["\\Seen"]);
  fake.put("INBOX", `From: x@example.org\nTo: alex@wolke.example\nSubject: Eigene\nMessage-ID: <own@example.org>\n\nHi\n`);
  const list = await get(`${base}/mailFolders/inbox/messages?$select=id,subject,isRead,parentFolderId`);
  assert.equal(list.statusCode, 200, list.body);
  assert.deepEqual(list.json().value.map((m: { subject: string }) => m.subject).sort(), ["Anfrage 1", "Anfrage 2"], "nur das freigegebene Postfach, nicht das eigene");
  assert.equal((await get(`${base}/mailFolders/inbox`)).json().unreadItemCount, 1);
  const m1 = list.json().value.find((m: { subject: string }) => m.subject === "Anfrage 1");
  const one = await get(`${base}/messages/${m1.id}`);
  assert.equal(one.statusCode, 200);
  assert.equal(one.json().from.emailAddress.address, "anna@example.org");
  assert.equal(one.json().parentFolderId, m1.parentFolderId);
  // markieren: Kennzeichen im geteilten Ordner
  const p = await app.inject({ method: "PATCH", url: `${base}/messages/${m1.id}`, payload: { isRead: true }, headers: { prefer: "return=minimal" } });
  assert.equal(p.statusCode, 204, p.body);
  assert.ok(fake.boxes.get(inbox)!.msgs.find((m) => m.uid === 1)!.flags.has("\\Seen"));
  // verschieben ins Archiv des Postfachs
  const mv = await send("POST", `${base}/messages/${m1.id}/move`, { destinationId: "archive" });
  assert.equal(mv.statusCode, 201, mv.body);
  assert.equal(fake.boxes.get(`Shared/${SHARED}/Archive`)!.msgs.length, 1);
  assert.equal(fake.boxes.get("Archive")!.msgs.length, 0, "nicht ins eigene Archiv");
  // löschen: in den Papierkorb des Postfachs
  const m2 = list.json().value.find((m: { subject: string }) => m.subject === "Anfrage 2");
  assert.equal((await send("DELETE", `${base}/messages/${m2.id}`)).statusCode, 204);
  assert.equal(fake.boxes.get(`Shared/${SHARED}/Trash`)!.msgs.length, 1);
  assert.equal(fake.boxes.get(inbox)!.msgs.length, 0);
  assert.equal(fake.boxes.get("INBOX")!.msgs.length, 1, "eigenes Postfach unberührt");
  // Ordner anlegen und löschen (ACL entscheidet beim echten Server)
  const c = await send("POST", `${base}/mailFolders`, { displayName: "Kunden" });
  assert.equal(c.statusCode, 201, c.body);
  assert.ok(fake.boxes.has(`Shared/${SHARED}/Kunden`));
  assert.equal((await send("DELETE", `${base}/mailFolders/${c.json().id}`)).statusCode, 204);
  assert.ok(!fake.boxes.has(`Shared/${SHARED}/Kunden`));
  assert.deepEqual(direct, []);
});

// ---------------------------------------------------------------- Senden als
test("sendMail aus dem freigegebenen Postfach: Absender und Umschlag = Postfach, Kopie in dessen Gesendet", async () => {
  const msg = { subject: "Antwort vom Info-Postfach", body: { contentType: "text", content: "Hallo" }, toRecipients: [{ emailAddress: { address: "kunde@example.org" } }] };
  const r = await send("POST", `${base}/sendMail`, { message: msg });
  assert.equal(r.statusCode, 202, r.body);
  assert.equal(fake.sent.length, 1);
  assert.equal(fake.sent[0].envelope.from, SHARED);
  assert.match(fake.sent[0].raw.toString(), /^From: info@wolke\.example$/m);
  assert.equal(fake.boxes.get(`Shared/${SHARED}/Sent`)!.msgs.length, 1, "Kopie im Gesendet des freigegebenen Postfachs");
  assert.equal(fake.boxes.get("Sent")!.msgs.length, 0, "nicht im eigenen Gesendet");
  // mit Anzeigename im from
  const named = await send("POST", `${base}/sendMail`, { message: { ...msg, from: { emailAddress: { name: "Info IdiotenCloud", address: "Info@wolke.example" } } } });
  assert.equal(named.statusCode, 202, named.body);
  assert.match(fake.sent[1].raw.toString(), /^From: Info IdiotenCloud <info@wolke\.example>$/m);
  // ein anderer Absender aus dem freigegebenen Postfach heraus: nicht erlaubt
  const other = await send("POST", `${base}/sendMail`, { message: { ...msg, from: { emailAddress: { address: "anna@wolke.example" } } } });
  assert.equal(other.statusCode, 403);
  assert.equal(other.json().error.code, "ErrorSendAsDenied");
  assert.equal(fake.sent.length, 2);
});

test("Antworten aus dem freigegebenen Postfach: Absender Postfach, Empfänger der Ursprung, \\Answered im geteilten Ordner", async () => {
  const inbox = `Shared/${SHARED}/INBOX`;
  const uid = fake.put(inbox, mail(1, `Cc: ${SHARED}, Bert <bert@example.org>\n`));
  const id = (await get(`${base}/messages`)).json().value[0].id;
  const r = await send("POST", `${base}/messages/${id}/replyAll`, { comment: "Gern." });
  assert.equal(r.statusCode, 202, r.body);
  const raw = fake.sent[0].raw.toString();
  assert.match(raw, /^From: info@wolke\.example$/m);
  assert.match(raw, /^Subject: AW: Anfrage 1$/m);
  assert.equal(fake.sent[0].envelope.from, SHARED);
  assert.deepEqual(fake.sent[0].envelope.to.sort(), ["anna@example.org", "bert@example.org"], "das Postfach selbst nicht als Empfänger");
  assert.ok(fake.boxes.get(inbox)!.msgs.find((m) => m.uid === uid)!.flags.has("\\Answered"));
  assert.equal(fake.boxes.get(`Shared/${SHARED}/Sent`)!.msgs.length, 1);
  // Entwurf im freigegebenen Postfach: landet in dessen Entwürfen, Senden behält den Absender
  const d = await send("POST", `${base}/messages`, { subject: "Entwurf", toRecipients: [{ emailAddress: { address: "x@example.org" } }], body: { contentType: "text", content: "…" } });
  assert.equal(d.statusCode, 201, d.body);
  assert.equal(fake.boxes.get(`Shared/${SHARED}/Drafts`)!.msgs.length, 1);
  assert.equal(d.json().from.emailAddress.address, SHARED);
  assert.equal((await send("POST", `${base}/messages/${d.json().id}/send`)).statusCode, 202);
  assert.equal(fake.sent[1].envelope.from, SHARED);
  assert.equal(fake.boxes.get(`Shared/${SHARED}/Drafts`)!.msgs.length, 0);
});

test("Senden als aus dem eigenen Postfach (/me/sendMail mit from): freigegebenes Postfach ja, anderes 403", async () => {
  const msg = { subject: "Als Info", body: { contentType: "text", content: "Hallo" }, toRecipients: [{ emailAddress: { address: "kunde@example.org" } }] };
  const ok = await send("POST", "/v1.0/me/sendMail", { message: { ...msg, from: { emailAddress: { name: "Info", address: SHARED } } } });
  assert.equal(ok.statusCode, 202, ok.body);
  assert.equal(fake.sent[0].envelope.from, SHARED);
  assert.match(fake.sent[0].raw.toString(), /^From: Info <info@wolke\.example>$/m);
  assert.equal(fake.boxes.get("Sent")!.msgs.length, 1, "Kopie im eigenen Gesendet (wie Graph ohne MessageCopyForSentAs)");
  const no = await send("POST", "/v1.0/me/sendMail", { message: { ...msg, from: { emailAddress: { address: "chef@wolke.example" } } } });
  assert.equal(no.statusCode, 403);
  assert.equal(no.json().error.code, "ErrorSendAsDenied");
  // eigene Adresse mit Namen bleibt erlaubt
  const self = await send("POST", "/v1.0/me/sendMail", { message: { ...msg, from: { emailAddress: { name: "Alex H.", address: "Alex@wolke.example" } } } });
  assert.equal(self.statusCode, 202, self.body);
  assert.match(fake.sent[1].raw.toString(), /^From: "?Alex H\."? <alex@wolke\.example>$/m);
  assert.equal(fake.sent.length, 2);
});

test("Anhang im freigegebenen Postfach: Upload-Sitzung schliesst über die eigene Anmeldung ab", async () => {
  const d = await send("POST", `${base}/messages`, { subject: "Mit Anhang", toRecipients: [{ emailAddress: { address: "x@example.org" } }] });
  assert.equal(d.statusCode, 201, d.body);
  const a = await send("POST", `${base}/messages/${d.json().id}/attachments`, { "@odata.type": "#microsoft.graph.fileAttachment", name: "a.txt", contentType: "text/plain", contentBytes: Buffer.from("Hallo").toString("base64") });
  assert.equal(a.statusCode, 201, a.body);
  const atts = await get(`${base}/messages/${d.json().id}/attachments`);
  assert.equal(atts.statusCode, 200);
  assert.equal(atts.json().value.length, 1);
  assert.deepEqual(direct, []);
});

test("OpenAPI: sharedMailboxes und /users/{userId}-Pfade vorhanden", async () => {
  const r = (await get("/openapi.json")).json();
  assert.ok(r.paths["/v1.0/me/sharedMailboxes"]);
  assert.ok(r.paths["/v1.0/users/{userId}/mailFolders"]);
});

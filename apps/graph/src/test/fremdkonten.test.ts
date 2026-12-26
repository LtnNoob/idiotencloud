// Weitere E-Mail-Konten (/v1.0/me/externalMailAccounts): Anlegen mit Verbindungsprüfung, Passwort nur im Tresor und nie
// in Antworten, nur delegiert (Anwendungen 403), fremde Konten anderer Benutzer 404, alle Mail-Routen unter dem Präfix
// (gleicher Code, Attrappe je Konto), Absender immer die Kontoadresse, Gesendet-Kopie je nach saveToSentItems,
// Sieve-Routen und Webhooks abgelehnt, Relevant/Sonstige je Konto getrennt, Status nach Fehlern, Netzschutz (private
// Adressen, Rebinding, Ports, TLS-Pflicht), Fehlereinordnung, Erkennung mit Attrappen für Abruf und MX, MCP-Werkzeuge.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

process.env.GRAPH_VAULT_KEY = randomBytes(32).toString("base64");
const kit = await import("./assistent-kit.js");
const { buildApp } = await import("../app.js");
const { MemoryKv, setKvStore, kv } = await import("../lib/store.js");
const { setMailTestHooks } = await import("../mail/context.js");
const { FakeMailBackend } = await import("../mail/fake.js");
// nur als Typ gebraucht (typeof GraphError); der Import bleibt dynamisch wie die übrigen
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const { GraphError } = await import("../errors.js");
const ext = await import("../mail/external.js");
const net = await import("../mail/netguard.js");
const disc = await import("../mail/discover.js");
const merr = await import("../mail/mailerror.js");
const { imapOptions, smtpOptions } = await import("../mail/imap.js");
const { forgetKnown } = await import("../mail/inference.js");

kit.installAuth();
kit.installMail();
const app = await buildApp();

const PASS = "Geheim-Passwort-4711!";
const PUBLIC_IP = "93.184.216.34";
type Fake = InstanceType<typeof FakeMailBackend>;
const fakes = new Map<string, Fake>();
let probes: { host: string; servername?: string; user: string; pass: string; starttls?: boolean }[] = [];
let probeError: Error | undefined;
let resolves: string[] = [];
let externalFails: Error | undefined;
let externalCalls = 0;

let realm: ReturnType<typeof kit.fakeRealm>;
beforeEach(() => {
  setKvStore(new MemoryKv());
  realm = kit.fakeRealm();
  kit.installSessions(realm);
  kit.mailboxes.clear();
  fakes.clear();
  forgetKnown();
  probes = [];
  probeError = undefined;
  externalFails = undefined;
  resolves = [];
  delete process.env.EXTERNAL_MAIL_ALLOW_HOSTS;
  delete process.env.EXTERNAL_MAIL_CHECKS_PER_15MIN;
  ext.resetExternalMailHooks();
  net.setResolver(async (h) => { resolves.push(h); return [PUBLIC_IP]; });
  disc.setDiscoverDeps({ get: async () => undefined, mx: async () => [] });
  ext.setExternalMailHooks({
    probe: async (acc) => {
      probes.push({ host: acc.host, servername: acc.external?.servername, user: acc.user, pass: acc.pass, starttls: acc.external?.starttls });
      if (probeError) throw probeError;
    },
    log: kit.log,
  });
  setMailTestHooks({
    external: async (_c, acc) => {
      externalCalls++;
      if (externalFails) throw externalFails;
      let f = fakes.get(acc.id);
      if (!f) { f = new FakeMailBackend(acc.emailAddress); fakes.set(acc.id, f); }
      return f;
    },
  });
});

const tokenA = () => realm.login(kit.A).access;
const tokenB = () => realm.login(kit.B).access;

async function req(method: string, url: string, opts: { token?: string; body?: unknown; lang?: string } = {}) {
  const r = await app.inject({
    method: method as "GET",
    url,
    headers: { authorization: `Bearer ${opts.token ?? tokenA()}`, ...(opts.lang ? { "accept-language": opts.lang } : {}), ...(opts.body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(opts.body !== undefined ? { payload: JSON.stringify(opts.body) } : {}),
  });
  let json: any;
  try { json = r.body ? JSON.parse(r.body) : undefined; } catch { json = undefined; }
  return { status: r.statusCode, json, raw: r.body };
}

const gmxBody = (extra: Record<string, unknown> = {}) => ({
  emailAddress: "Anna.Test@gmx.de",
  password: PASS,
  imap: { host: "imap.gmx.net", port: 993, security: "tls" },
  smtp: { host: "mail.gmx.net", port: 587, security: "starttls" },
  ...extra,
});

async function addAccount(extra: Record<string, unknown> = {}, token?: string) {
  const r = await req("POST", "/v1.0/me/externalMailAccounts", { body: gmxBody(extra), token });
  assert.equal(r.status, 201, r.raw);
  return r.json as { id: string; emailAddress: string };
}

const mail = (n: number, subject: string) =>
  `From: Bert <bert@example.org>\nTo: anna.test@gmx.de\nSubject: ${subject}\nMessage-ID: <x${n}@example.org>\nDate: Mon, 02 Nov 2026 10:00:00 +0000\nContent-Type: text/plain; charset=utf-8\n\nHallo ${n}\n`;

// ---------------------------------------------------------------- Konten
test("anlegen: Verbindung geprüft (geprüfte IP + Name als SNI), Passwort nur verschlüsselt im Tresor, nie in Antworten", async () => {
  const a = await addAccount({ displayName: "GMX privat" });
  assert.equal(a.emailAddress, "anna.test@gmx.de", "Adresse klein geschrieben");
  assert.equal(probes.length, 1);
  assert.deepEqual(probes[0], { host: PUBLIC_IP, servername: "imap.gmx.net", user: "anna.test@gmx.de", pass: PASS, starttls: false });
  const list = await req("GET", "/v1.0/me/externalMailAccounts");
  assert.equal(list.status, 200);
  assert.equal(list.json.value.length, 1);
  const one = await req("GET", `/v1.0/me/externalMailAccounts/${a.id}`);
  assert.equal(one.json.displayName, "GMX privat");
  assert.equal(one.json.status, "ok");
  assert.deepEqual(one.json.smtp, { host: "mail.gmx.net", port: 587, security: "starttls" });
  for (const r of [list, one]) {
    assert.ok(!r.raw.includes(PASS), "Passwort nie in einer Antwort");
    assert.ok(!/password/i.test(r.raw), "kein Passwort-Feld");
  }
  // Ablage: Kontodaten ohne Passwort, Tresor nur verschlüsselt und an Benutzer + Konto gebunden
  const rows = JSON.stringify([...(await kv().list(ext.ACCOUNTS_NS)), ...(await kv().list(ext.SECRET_NS))]);
  assert.ok(!rows.includes(PASS), "kein Klartext in der Ablage");
  const sealed = await kv().get(ext.SECRET_NS, `${kit.A}/${a.id}`);
  assert.ok(sealed, "Tresor-Eintrag unter Benutzer/Konto");
  await kv().put(ext.SECRET_NS, `${kit.B}/${a.id}`, sealed);
  const { Vault } = await import("../lib/vault.js");
  const v = new Vault(process.env.GRAPH_VAULT_KEY!, ext.SECRET_NS);
  assert.equal(await v.get(`${kit.B}/${a.id}`), undefined, "unter anderem Benutzer nicht lesbar (AAD)");
  assert.ok(kit.logs.some((l) => l.msg === "fremdkonto angelegt"));
  assert.ok(!JSON.stringify(kit.logs).includes(PASS), "Passwort nie im Log");
});

test("anlegen: Prüfung schlägt fehl -> 400 mit verständlichem Grund, nichts gespeichert", async () => {
  probeError = merr.externalError(Object.assign(new Error("Command failed"), { authenticationFailed: true }), "imap.gmx.net", 993, 400);
  const r = await req("POST", "/v1.0/me/externalMailAccounts", { body: gmxBody(), lang: "de" });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, "ErrorExternalAuthenticationFailed");
  assert.match(r.json.error.message, /Anmeldung bei imap\.gmx\.net ist fehlgeschlagen/);
  probeError = merr.externalError(new Error("NO [ALERT] Application-specific password required: https://support.google.com/"), "imap.gmail.com", 993, 400);
  const g = await req("POST", "/v1.0/me/externalMailAccounts", { body: gmxBody() });
  assert.equal(g.json.error.code, "ErrorExternalAppPasswordRequired");
  assert.match(g.json.error.message, /app password/);
  assert.equal((await kv().list(ext.ACCOUNTS_NS)).length, 0);
  assert.equal((await kv().list(ext.SECRET_NS)).length, 0);
  assert.ok(!r.raw.includes(PASS) && !g.raw.includes(PASS));
});

test("anlegen: doppelt 409, Pflichtfelder, unbekannte Felder", async () => {
  await addAccount();
  const dup = await req("POST", "/v1.0/me/externalMailAccounts", { body: gmxBody({ emailAddress: "anna.test@GMX.de" }) });
  assert.equal(dup.status, 409);
  assert.equal((await req("POST", "/v1.0/me/externalMailAccounts", { body: { ...gmxBody(), password: "" } })).status, 400);
  assert.equal((await req("POST", "/v1.0/me/externalMailAccounts", { body: { ...gmxBody(), emailAddress: "kaputt" } })).status, 400);
  assert.equal((await req("POST", "/v1.0/me/externalMailAccounts", { body: { ...gmxBody(), token: "x" } })).status, 400);
});

test("nur delegiert: Anwendungen 403, kein /users/{id}/externalMailAccounts, Konten anderer Benutzer 404", async () => {
  const a = await addAccount();
  for (const url of ["/v1.0/me/externalMailAccounts", `/v1.0/me/externalMailAccounts/${a.id}`, `/v1.0/me/externalMailAccounts/${a.id}/mailFolders`]) {
    const r = await req("GET", url, { token: "app:Mail.Read,Mail.ReadWrite" });
    assert.equal(r.status, 403, `${url}: ${r.raw}`);
    assert.equal(r.json.error.code, "ErrorAccessDenied");
  }
  assert.equal((await req("GET", `/v1.0/users/${kit.A}/externalMailAccounts`, { token: "app:Mail.Read" })).status, 404);
  assert.equal((await req("GET", `/v1.0/users/${kit.A}/externalMailAccounts`)).status, 404);
  const b = tokenB();
  assert.deepEqual((await req("GET", "/v1.0/me/externalMailAccounts", { token: b })).json.value, []);
  for (const [m, url] of [["GET", `/v1.0/me/externalMailAccounts/${a.id}`], ["DELETE", `/v1.0/me/externalMailAccounts/${a.id}`], ["POST", `/v1.0/me/externalMailAccounts/${a.id}/test`], ["GET", `/v1.0/me/externalMailAccounts/${a.id}/mailFolders`], ["GET", `/v1.0/me/externalMailAccounts/${a.id}/mailboxSettings`]] as const) {
    const r = await req(m, url, { token: b });
    assert.equal(r.status, 404, `${m} ${url}: ${r.raw}`);
  }
  assert.equal(fakes.size, 0, "kein Zugriff auf das fremde Postfach");
});

test("privat: Keycloak-Vertretung (Claim impersonator) kommt weder an Konten noch an Inhalte – auch nicht über MCP", async () => {
  const a = await addAccount();
  const [h, p, sig] = tokenA().split(".");
  const c = JSON.parse(Buffer.from(p, "base64url").toString());
  c.impersonator = { id: "admin-1", username: "adm-nordmanna" };
  const vertreten = [h, Buffer.from(JSON.stringify(c)).toString("base64url"), sig].join(".");
  for (const [m, url] of [["GET", "/v1.0/me/externalMailAccounts"], ["GET", `/v1.0/me/externalMailAccounts/${a.id}`], ["POST", `/v1.0/me/externalMailAccounts/${a.id}/test`], ["GET", `/v1.0/me/externalMailAccounts/${a.id}/mailFolders`], ["GET", `/v1.0/me/externalMailAccounts/${a.id}/messages`], ["DELETE", `/v1.0/me/externalMailAccounts/${a.id}`]] as const) {
    const r = await req(m, url, { token: vertreten, lang: "de" });
    assert.equal(r.status, 403, `${m} ${url}: ${r.raw}`);
    assert.equal(r.json.error.code, "ErrorAccessDenied");
    assert.match(r.json.error.message, /Vertretung/);
  }
  const l = await kit.mcpCall(app, vertreten, "tools/call", { name: "list_messages", arguments: { accountId: a.id } });
  assert.equal(l.body.result.isError, true, l.raw);
  assert.match(l.body.result.content[0].text, /Graph 403/);
  assert.equal(fakes.size, 0, "kein Zugriff auf das Postfach");
  // die Person selbst weiterhin
  assert.equal((await req("GET", `/v1.0/me/externalMailAccounts/${a.id}`)).status, 200);
});

test("ändern: Server/Benutzer nur mit erneutem Passwort, Prüfung vor dem Speichern; Anzeigename ohne Prüfung", async () => {
  const a = await addAccount();
  probes = [];
  const n = await req("PATCH", `/v1.0/me/externalMailAccounts/${a.id}`, { body: { displayName: "Privat", saveToSentItems: false } });
  assert.equal(n.status, 200, n.raw);
  assert.equal(n.json.displayName, "Privat");
  assert.equal(n.json.saveToSentItems, false);
  assert.equal(probes.length, 0, "ohne Zugangsänderung keine Prüfung");
  const host = await req("PATCH", `/v1.0/me/externalMailAccounts/${a.id}`, { body: { imap: { host: "imap.boese.example", port: 993, security: "tls" } } });
  assert.equal(host.status, 400);
  assert.match(host.json.error.message, /password/);
  assert.equal(probes.length, 0, "gespeichertes Passwort geht nicht an einen neuen Server");
  const port = await req("PATCH", `/v1.0/me/externalMailAccounts/${a.id}`, { body: { imap: { host: "imap.gmx.net", port: 143, security: "starttls" } } });
  assert.equal(port.status, 200, port.raw);
  assert.equal(probes.at(-1)?.starttls, true);
  assert.equal(probes.at(-1)?.pass, PASS, "gleicher Server: gespeichertes Passwort");
  probeError = merr.externalError(Object.assign(new Error("x"), { code: "ECONNREFUSED" }), "imap.neu.example", 993, 400);
  const bad = await req("PATCH", `/v1.0/me/externalMailAccounts/${a.id}`, { body: { imap: { host: "imap.neu.example", port: 993, security: "tls" }, password: "neu" } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, "ErrorExternalServerUnreachable");
  assert.equal((await req("GET", `/v1.0/me/externalMailAccounts/${a.id}`)).json.imap.host, "imap.gmx.net", "nicht gespeichert");
  probeError = undefined;
  const ok = await req("PATCH", `/v1.0/me/externalMailAccounts/${a.id}`, { body: { imap: { host: "imap.neu.example", port: 993, security: "tls" }, password: "neu-1" } });
  assert.equal(ok.status, 200, ok.raw);
  assert.equal(probes.at(-1)?.pass, "neu-1");
  assert.equal((await req("PATCH", `/v1.0/me/externalMailAccounts/${a.id}`, { body: { emailAddress: "x@y.de" } })).status, 400);
});

test("entfernen: Kontodaten und Tresor weg, danach 404", async () => {
  const a = await addAccount();
  const d = await req("DELETE", `/v1.0/me/externalMailAccounts/${a.id}`);
  assert.equal(d.status, 204);
  assert.equal((await kv().list(ext.ACCOUNTS_NS)).length, 0);
  assert.equal((await kv().list(ext.SECRET_NS)).length, 0);
  assert.equal((await req("GET", `/v1.0/me/externalMailAccounts/${a.id}`)).status, 404);
  assert.equal((await req("GET", `/v1.0/me/externalMailAccounts/${a.id}/mailFolders`)).status, 404);
  assert.ok(kit.logs.some((l) => l.msg === "fremdkonto entfernt"));
});

test("prüfen: Fehler als Status mit Meldung in der Sprache der Anfrage, Erfolg setzt zurück", async () => {
  const a = await addAccount();
  probeError = merr.externalError(Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" }), "imap.gmx.net", 993, 400);
  const t = await req("POST", `/v1.0/me/externalMailAccounts/${a.id}/test`, { lang: "de" });
  assert.equal(t.status, 200, t.raw);
  assert.equal(t.json.status, "error");
  assert.equal(t.json.lastError.code, "ErrorExternalCertificateInvalid");
  assert.match(t.json.lastError.message, /Zertifikat von imap\.gmx\.net/);
  assert.match((await req("GET", `/v1.0/me/externalMailAccounts/${a.id}`)).json.lastError.message, /certificate of imap\.gmx\.net/);
  probeError = undefined;
  const ok = await req("POST", `/v1.0/me/externalMailAccounts/${a.id}/test`);
  assert.equal(ok.json.status, "ok");
  assert.equal(ok.json.lastError, null);
});

// ---------------------------------------------------------------- Mail-Routen unter dem Präfix
test("Mail-Routen: Ordner, Nachrichten, Lesen, Verschieben, Löschen im fremden Postfach (nicht im eigenen)", async () => {
  const a = await addAccount();
  const P = `/v1.0/me/externalMailAccounts/${a.id}`;
  const folders = await req("GET", `${P}/mailFolders`);
  assert.equal(folders.status, 200, folders.raw);
  assert.match(folders.json["@odata.context"], /externalMailAccounts\('/);
  const f = fakes.get(a.id)!;
  f.put("INBOX", mail(1, "Fremde Mail"));
  const list = await req("GET", `${P}/mailFolders/inbox/messages`);
  assert.deepEqual(list.json.value.map((m: { subject: string }) => m.subject), ["Fremde Mail"]);
  const own = await req("GET", "/v1.0/me/mailFolders/inbox/messages");
  assert.deepEqual(own.json.value, [], "eigenes Postfach unberührt");
  const id = list.json.value[0].id;
  assert.equal((await req("GET", `${P}/messages/${id}`)).json.subject, "Fremde Mail");
  assert.equal((await req("PATCH", `${P}/messages/${id}`, { body: { isRead: true } })).json.isRead, true);
  const mv = await req("POST", `${P}/messages/${id}/move`, { body: { destinationId: "archive" } });
  assert.equal(mv.status, 201, mv.raw);
  assert.equal(f.boxes.get("Archive")!.msgs.length, 1);
  assert.equal((await req("DELETE", `${P}/messages/${mv.json.id}`)).status, 204);
  assert.equal(f.boxes.get("Trash")!.msgs.length, 1);
  const created = await req("POST", `${P}/mailFolders`, { body: { displayName: "Projekte" } });
  assert.equal(created.status, 201);
  assert.ok(f.boxes.has("Projekte"));
  const delta = await req("GET", `${P}/mailFolders/inbox/messages/delta`);
  assert.equal(delta.status, 200, delta.raw);
  const search = await req("GET", `${P}/messages?$search="Fremde"`);
  assert.equal(search.status, 200, search.raw);
});

test("Ordner unter nicht wählbarem Zwischenordner (Gmail \"[Gmail]/…\") erscheinen oben statt unsichtbar", async () => {
  const a = await addAccount();
  const P = `/v1.0/me/externalMailAccounts/${a.id}`;
  await req("GET", `${P}/mailFolders`);
  const f = fakes.get(a.id)!;
  f.addFolder("[Gmail]/Alle Nachrichten");
  f.addFolder("[Gmail]/Alle Nachrichten/Alt");
  const top = await req("GET", `${P}/mailFolders?$top=50`);
  const all = (top.json.value as { id: string; displayName: string; parentFolderId: string; childFolderCount: number }[]).find((x) => x.displayName === "Alle Nachrichten");
  assert.ok(all, JSON.stringify(top.json.value.map((x: { displayName: string }) => x.displayName)));
  assert.equal(all.childFolderCount, 1);
  const inbox = (top.json.value as { wellKnownName: string; parentFolderId: string }[]).find((x) => x.wellKnownName === "inbox")!;
  assert.equal(all.parentFolderId, inbox.parentFolderId, "hängt an der Wurzel");
  const kids = await req("GET", `${P}/mailFolders/${all.id}/childFolders`);
  assert.deepEqual(kids.json.value.map((x: { displayName: string }) => x.displayName), ["Alt"]);
});

test("Senden: Absender immer die Kontoadresse, Gesendet-Kopie nach saveToSentItems, Antwort aus dem Konto", async () => {
  const a = await addAccount({ senderName: "Anna Test" });
  const P = `/v1.0/me/externalMailAccounts/${a.id}`;
  const s = await req("POST", `${P}/sendMail`, {
    body: { message: { subject: "Hallo", body: { contentType: "text", content: "x" }, toRecipients: [{ emailAddress: { address: "bert@example.org" } }], from: { emailAddress: { address: "chef@wolke.example" } }, sender: { emailAddress: { address: "chef@wolke.example" } } } },
  });
  assert.equal(s.status, 202, s.raw);
  const f = fakes.get(a.id)!;
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].envelope.from, "anna.test@gmx.de");
  const raw = f.sent[0].raw.toString();
  assert.match(raw, /^From: "?Anna Test"? <anna\.test@gmx\.de>/m);
  assert.ok(!raw.includes("chef@wolke.example"), "kein fremder Absender");
  assert.equal(f.boxes.get("Sent")!.msgs.length, 1, "Kopie in Gesendet (SPECIAL-USE \\Sent)");
  assert.equal(kit.mailboxes.get(kit.A)?.sent.length ?? 0, 0, "nicht über das eigene Postfach");
  // Antworten aus dem Konto, in dem die Mail liegt
  f.put("INBOX", mail(2, "Frage"));
  const id = (await req("GET", `${P}/mailFolders/inbox/messages`)).json.value[0].id;
  const r = await req("POST", `${P}/messages/${id}/reply`, { body: { comment: "Antwort" } });
  assert.equal(r.status, 202, r.raw);
  assert.equal(f.sent[1].envelope.from, "anna.test@gmx.de");
  assert.deepEqual(f.sent[1].envelope.to, ["bert@example.org"]);
  // Anbieter legt selbst ab (Gmail): keine zweite Kopie
  await req("PATCH", `/v1.0/me/externalMailAccounts/${a.id}`, { body: { saveToSentItems: false } });
  const before = f.boxes.get("Sent")!.msgs.length;
  await req("POST", `${P}/sendMail`, { body: { message: { subject: "Ohne Kopie", toRecipients: [{ emailAddress: { address: "bert@example.org" } }] }, saveToSentItems: true } });
  assert.equal(f.boxes.get("Sent")!.msgs.length, before);
  assert.equal(f.sent.length, 3);
});

test("Upload-Sitzung unter dem Präfix: grosser Anhang landet im Entwurf des fremden Kontos", async () => {
  const a = await addAccount();
  const P = `/v1.0/me/externalMailAccounts/${a.id}`;
  const d = await req("POST", `${P}/messages`, { body: { subject: "Entwurf", toRecipients: [{ emailAddress: { address: "bert@example.org" } }] } });
  assert.equal(d.status, 201, d.raw);
  const size = 3 * 1024 * 1024 + 10;
  const s = await req("POST", `${P}/messages/${d.json.id}/attachments/createUploadSession`, { body: { AttachmentItem: { attachmentType: "file", name: "gross.bin", size } } });
  assert.equal(s.status, 201, s.raw);
  const path = new URL(s.json.uploadUrl).pathname;
  const data = Buffer.alloc(size, 7);
  let last;
  for (let off = 0; off < size; off += 4 * 1024 * 1024 - 1024) {
    const end = Math.min(size, off + 4 * 1024 * 1024 - 1024) - 1;
    last = await app.inject({ method: "PUT", url: path, headers: { "content-range": `bytes ${off}-${end}/${size}`, "content-type": "application/octet-stream" }, payload: data.subarray(off, end + 1) });
  }
  assert.equal(last!.statusCode, 201, last!.body);
  assert.match(String(last!.headers.location), /externalMailAccounts\('/);
  const drafts = fakes.get(a.id)!.boxes.get("Drafts")!.msgs;
  assert.equal(drafts.length, 1);
  assert.ok(drafts[0].source.length > size, "Anhang im fremden Entwurf");
  assert.equal(kit.mailboxes.get(kit.A)?.boxes.get("Drafts")!.msgs.length ?? 0, 0);
});

test("Sieve-Routen (Einstellungen, Abwesenheit, Regeln) unter dem Präfix verständlich abgelehnt, ohne Serververbindung", async () => {
  const a = await addAccount();
  const P = `/v1.0/me/externalMailAccounts/${a.id}`;
  for (const [m, url, feature] of [
    ["GET", `${P}/mailboxSettings`, "mailboxSettings"],
    ["PATCH", `${P}/mailboxSettings`, "mailboxSettings"],
    ["GET", `${P}/mailboxSettings/automaticRepliesSetting`, "automaticRepliesSetting"],
    ["GET", `${P}/mailFolders/inbox/messageRules`, "messageRules"],
    ["POST", `${P}/mailFolders/inbox/messageRules`, "messageRules"],
    ["DELETE", `${P}/mailFolders/inbox/messageRules/x`, "messageRules"],
  ] as const) {
    const r = await req(m, url, { lang: "de", ...(m !== "GET" && m !== "DELETE" ? { body: {} } : {}) });
    assert.equal(r.status, 400, `${m} ${url}: ${r.raw}`);
    assert.equal(r.json.error.code, "ErrorNotSupportedForExternalAccount");
    assert.equal(r.json.error.message, `${feature} gibt es für weitere E-Mail-Konten nicht (nur für das eigene Postfach).`);
  }
  assert.equal(fakes.size, 0, "keine Verbindung zum fremden Server");
});

test("Webhooks für fremde Konten abgelehnt", async () => {
  const a = await addAccount();
  const r = await req("POST", "/v1.0/subscriptions", {
    body: { changeType: "created", notificationUrl: "https://hook.example.org/x", resource: `me/externalMailAccounts/${a.id}/messages`, expirationDateTime: new Date(Date.now() + 3600_000).toISOString() },
  });
  assert.equal(r.status, 400, r.raw);
  assert.match(r.json.error.message, /additional mail accounts/);
});

test("Relevant/Sonstige: Absender-Regeln je Konto getrennt (auch bei gleicher Adresse wie ein anderes Postfach)", async () => {
  const a = await addAccount({ emailAddress: "graph-test@wolke.example" });
  const P = `/v1.0/me/externalMailAccounts/${a.id}`;
  const o = await req("POST", `${P}/inferenceClassification/overrides`, { body: { classifyAs: "other", senderEmailAddress: { address: "news@example.org" } } });
  assert.equal(o.status, 201, o.raw);
  assert.equal((await req("GET", `${P}/inferenceClassification/overrides`)).json.value.length, 1);
  assert.deepEqual((await req("GET", "/v1.0/me/inferenceClassification/overrides")).json.value, [], "eigenes Postfach gleicher Adresse unberührt");
  await req("DELETE", `/v1.0/me/externalMailAccounts/${a.id}`);
  assert.equal((await kv().list("mail.inferenceOverrides")).length, 0, "Regeln mit dem Konto entfernt");
});

test("Status: Anmeldefehler im Betrieb setzt das Konto auf Fehler, nächster Erfolg zurück", async () => {
  const a = await addAccount();
  externalFails = merr.externalError(Object.assign(new Error("x"), { authenticationFailed: true }), "imap.gmx.net", 993);
  const r = await req("GET", `/v1.0/me/externalMailAccounts/${a.id}/mailFolders`);
  assert.equal(r.status, 502);
  assert.equal(r.json.error.code, "ErrorExternalAuthenticationFailed");
  const st = (await req("GET", `/v1.0/me/externalMailAccounts/${a.id}`)).json;
  assert.equal(st.status, "error");
  assert.equal(st.lastError.code, "ErrorExternalAuthenticationFailed");
  // W1: bis PATCH oder /test keine weitere Anmeldung (sofort derselbe Fehler, Hook wird nicht aufgerufen)
  externalFails = undefined;
  const before = externalCalls;
  const again = await req("GET", `/v1.0/me/externalMailAccounts/${a.id}/mailFolders`);
  assert.equal(again.status, 502);
  assert.equal(again.json.error.code, "ErrorExternalAuthenticationFailed");
  assert.equal(externalCalls, before, "keine neue Anmeldung");
  assert.equal((await req("POST", `/v1.0/me/externalMailAccounts/${a.id}/test`)).json.status, "ok");
  assert.equal((await req("GET", `/v1.0/me/externalMailAccounts/${a.id}/mailFolders`)).status, 200);
  assert.equal((await req("GET", `/v1.0/me/externalMailAccounts/${a.id}`)).json.status, "ok");
});

// ---------------------------------------------------------------- Netzschutz
test("Netzschutz: private, Loopback, Link-Local, CGNAT, ULA, Multicast, eingebettete IPv4 gesperrt; öffentliche erlaubt", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.5", "192.168.220.25", "100.64.0.1", "169.254.169.254", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1", "::1", "::", "fe80::1", "fd00::5", "fc00::1", "ff02::1", "::ffff:10.0.0.1", "::ffff:8.8.8.8", "64:ff9b::a00:1", "2002:a00:1::1", "2001:db8::1"])
    assert.equal(net.isPublicIp(ip), false, ip);
  for (const ip of ["8.8.8.8", PUBLIC_IP, "212.227.17.168", "2a00:1450:4001:80b::200a", "2606:4700::6810:84e5"]) assert.equal(net.isPublicIp(ip), true, ip);
});

test("Netzschutz: Namen mit privater oder gemischter Antwort abgelehnt, localhost/IP-Literale, Ausnahmeliste per Umgebung", async () => {
  net.setResolver(async (h) => (h === "intern.example.org" ? ["192.168.220.25"] : h === "gemischt.example.org" ? [PUBLIC_IP, "10.0.0.1"] : h === "v6.example.org" ? ["2a00:1450:4001:80b::200a", PUBLIC_IP] : [PUBLIC_IP]));
  for (const h of ["intern.example.org", "gemischt.example.org", "localhost", "mail.localhost", "127.0.0.1", "[::1]", "dc.homelab.internal"]) {
    await assert.rejects(net.resolveEndpoint(h), (e: InstanceType<typeof GraphError>) => e.code === "ErrorExternalHostNotAllowed", h);
  }
  assert.deepEqual(await net.resolveEndpoint("v6.example.org"), { address: PUBLIC_IP, servername: "v6.example.org" }, "IPv4 zuerst");
  process.env.EXTERNAL_MAIL_ALLOW_HOSTS = " Intern.Example.org ,x.y";
  assert.deepEqual(await net.resolveEndpoint("intern.example.org"), { address: "192.168.220.25", servername: "intern.example.org" });
  delete process.env.EXTERNAL_MAIL_ALLOW_HOSTS;
  delete process.env.EXTERNAL_MAIL_CHECKS_PER_15MIN;
  ext.resetExternalMailHooks();
  net.setResolver(async () => { throw Object.assign(new Error("nx"), { code: "ENOTFOUND" }); });
  await assert.rejects(net.resolveEndpoint("gibtsnicht.example.org"), (e: InstanceType<typeof GraphError>) => e.status === 400 && e.schluessel === "mail.externalHostNotUsable");
  // über die API: Anlegen mit internem Server
  net.setResolver(async () => ["192.168.220.25"]);
  const r = await req("POST", "/v1.0/me/externalMailAccounts", { body: gmxBody(), lang: "de" });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, "ErrorExternalHostNotAllowed");
  assert.equal(probes.length, 0, "keine Verbindung ins interne Netz");
});

test("Netzschutz gegen DNS-Rebinding: einmal auflösen, mit der geprüften IP verbinden, Name nur als SNI", async () => {
  let n = 0;
  net.setResolver(async (h) => { resolves.push(h); return ++n === 1 ? [PUBLIC_IP] : ["127.0.0.1"]; });
  const acc: ExtAcc = { id: "k1", displayName: "x", emailAddress: "a@gmx.de", userName: "a@gmx.de", imap: { host: "imap.gmx.net", port: 993, security: "tls" }, smtp: { host: "imap.gmx.net", port: 465, security: "tls" }, saveToSentItems: true, status: "ok", createdDateTime: "" };
  const access = await ext.accessFor("u1", acc, PASS);
  assert.equal(access.host, PUBLIC_IP);
  const o = imapOptions(access) as { host: string; servername: string; secure: boolean; tls: { rejectUnauthorized: boolean; servername: string } };
  assert.equal(o.host, PUBLIC_IP, "Verbindung an die geprüfte IP");
  assert.equal(o.servername, "imap.gmx.net");
  assert.equal(o.tls.servername, "imap.gmx.net");
  assert.equal(o.tls.rejectUnauthorized, true);
  assert.equal(resolves.length, 1, "kein zweites Auflösen für IMAP");
  // SMTP wird beim Senden eigens aufgelöst und geprüft: die zweite Antwort (Loopback) wird abgelehnt
  await assert.rejects(access.external!.smtp(), (e: InstanceType<typeof GraphError>) => e.code === "ErrorExternalHostNotAllowed");
});

type ExtAcc = import("../mail/external.js").ExternalAccount;

test("Ports: nur IMAP 993/143 und SMTP 465/587 (25 nicht)", async () => {
  assert.equal(net.checkPort("imap", 993), 993);
  assert.equal(net.checkPort("smtp", 587), 587);
  for (const [p, port] of [["imap", 25], ["imap", 110], ["imap", 465], ["smtp", 25], ["smtp", 993], ["smtp", 2525], ["imap", "993"]] as const)
    assert.throws(() => net.checkPort(p, port), (e: InstanceType<typeof GraphError>) => e.schluessel === "mail.externalPortNotAllowed", `${p} ${port}`);
  const r = await req("POST", "/v1.0/me/externalMailAccounts", { body: gmxBody({ smtp: { host: "mail.gmx.net", port: 25, security: "starttls" } }), lang: "de" });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.message, "Port 25 ist für SMTP nicht erlaubt (erlaubt: 465, 587).");
  const i = await req("POST", "/v1.0/me/externalMailAccounts", { body: gmxBody({ imap: { host: "imap.gmx.net", port: 22, security: "tls" } }) });
  assert.equal(i.status, 400);
});

test("TLS-Pflicht: nur tls/starttls, STARTTLS erzwungen, Zertifikatsprüfung immer an", async () => {
  const r = await req("POST", "/v1.0/me/externalMailAccounts", { body: gmxBody({ imap: { host: "imap.gmx.net", port: 143, security: "none" } }) });
  assert.equal(r.status, 400);
  const base = { host: PUBLIC_IP, imapPort: 143, smtpPort: 587, user: "u", pass: "p", secure: false };
  const x = { label: "imap.x.de", servername: "imap.x.de", starttls: true, poolTag: "t", poolMax: 1, smtp: async () => ({ host: PUBLIC_IP, servername: "smtp.x.de", port: 587, secure: false, label: "smtp.x.de" }) };
  const st = imapOptions({ ...base, external: x }) as Record<string, any>;
  assert.equal(st.secure, false);
  assert.equal(st.doSTARTTLS, true, "STARTTLS Pflicht, sonst Abbruch");
  assert.equal(st.tls.rejectUnauthorized, true);
  const direct = imapOptions({ ...base, imapPort: 993, external: { ...x, starttls: false } }) as Record<string, any>;
  assert.equal(direct.secure, true);
  assert.equal(direct.doSTARTTLS, undefined);
  const s587 = smtpOptions(base, { host: PUBLIC_IP, servername: "smtp.x.de", port: 587, secure: false }) as Record<string, any>;
  assert.deepEqual([s587.secure, s587.requireTLS, s587.ignoreTLS, s587.host, s587.servername, s587.tls.servername, s587.tls.rejectUnauthorized], [false, true, false, PUBLIC_IP, "smtp.x.de", "smtp.x.de", true]);
  const s465 = smtpOptions(base, { host: PUBLIC_IP, servername: "smtp.x.de", port: 465, secure: true }) as Record<string, any>;
  assert.equal(s465.secure, true);
  assert.equal(s465.tls.rejectUnauthorized, true);
});

test("Fehlereinordnung und Filter für Rohmeldungen", () => {
  const c = merr.classifyMailError;
  assert.equal(c(Object.assign(new Error("Command failed"), { authenticationFailed: true, responseText: "Invalid credentials (Failure)" })), "authenticationFailed");
  assert.equal(c({ code: "EAUTH", responseCode: 535, message: "Invalid login: 535 5.7.8 Authentication failed" }), "authenticationFailed");
  assert.equal(c({ code: "EAUTH", responseCode: 534, message: "534-5.7.9 Application-specific password required." }), "appPasswordRequired");
  assert.equal(c(Object.assign(new Error("Command failed"), { authenticationFailed: true, responseText: "[ALERT] Application-specific password required" })), "appPasswordRequired");
  assert.equal(c(Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" })), "certificateInvalid");
  assert.equal(c(Object.assign(new Error("Hostname/IP does not match certificate's altnames"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" })), "certificateInvalid");
  assert.equal(c(Object.assign(new Error("Server does not support STARTTLS"), { tlsFailed: true })), "tlsUnavailable");
  assert.equal(c(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })), "unreachable");
  assert.equal(c(new Error("Connection timed out")), "unreachable");
  assert.equal(c(new Error("irgendwas")), "failed");
  const s = merr.scrubSecret(`AUTH PLAIN ${Buffer.from(PASS).toString("base64")} und ${PASS}\r\nzeile`, [PASS]);
  assert.ok(!s.includes(PASS) && !s.includes(Buffer.from(PASS).toString("base64")), s);
  assert.ok(!s.includes("\n"));
});

// ---------------------------------------------------------------- Erkennung
test("Erkennung: eingebaute Anbieter (Gmail: App-Passwort, keine Gesendet-Kopie), Microsoft derzeit nicht möglich", async () => {
  const g = await disc.discover("Anna@GMail.com");
  assert.deepEqual([g.source, g.provider, g.supported, g.imap?.host, g.smtp?.port, g.saveToSentItems, g.appPasswordRequired], ["builtin", "Gmail", true, "imap.gmail.com", 465, false, true]);
  const w = await disc.discover("a@web.de");
  assert.deepEqual([w.imap?.host, w.smtp?.host, w.smtp?.security, w.saveToSentItems], ["imap.web.de", "smtp.web.de", "starttls", true]);
  assert.equal((await disc.discover("a@icloud.com")).appPasswordRequired, true);
  assert.equal((await disc.discover("a@t-online.de")).imap?.host, "secureimap.t-online.de");
  for (const d of ["outlook.com", "hotmail.de", "live.com", "msn.com"]) assert.equal((await disc.discover(`a@${d}`)).supported, false, d);
  const r = await req("GET", "/v1.0/me/externalMailAccounts/discover?emailAddress=a%40hotmail.com", { lang: "de" });
  assert.equal(r.status, 200, r.raw);
  assert.equal(r.json.supported, false);
  assert.match(r.json.hints[0].message, /nur OAuth/);
  const gm = await req("GET", "/v1.0/me/externalMailAccounts/discover?emailAddress=a%40gmail.com");
  assert.equal(gm.json.hints[0].code, "appPassword");
  assert.match(gm.json.hints[0].message, /^Gmail requires an app password/);
  assert.equal((await req("GET", "/v1.0/me/externalMailAccounts/discover?emailAddress=kaputt")).status, 400);
  assert.equal((await req("GET", "/v1.0/me/externalMailAccounts/discover?emailAddress=a%40gmail.com", { token: "app:Mail.Read" })).status, 403);
});

const ispXml = (host: string, sock = "SSL") => `<?xml version="1.0"?><clientConfig version="1.1"><emailProvider id="x"><displayName>Beispiel Mail</displayName>
<incomingServer type="pop3"><hostname>pop.${host}</hostname><port>995</port><socketType>SSL</socketType></incomingServer>
<incomingServer type="imap"><hostname>plain.${host}</hostname><port>143</port><socketType>plain</socketType><username>%EMAILADDRESS%</username></incomingServer>
<incomingServer type="imap"><hostname>imap.${host}</hostname><port>${sock === "SSL" ? 993 : 143}</port><socketType>${sock}</socketType><username>%EMAILLOCALPART%</username></incomingServer>
<outgoingServer type="smtp"><hostname>smtp.%EMAILDOMAIN%</hostname><port>587</port><socketType>STARTTLS</socketType><username>%EMAILADDRESS%</username></outgoingServer></emailProvider></clientConfig>`;

test("Erkennung: ISPDB, dann autoconfig des Anbieters, dann MX (eingebaut bzw. ISPDB der MX-Domain), sonst geraten", async () => {
  const seen: string[] = [];
  disc.setDiscoverDeps({
    get: async (u) => {
      seen.push(u);
      if (u === "https://autoconfig.thunderbird.net/v1.1/isp.example") return ispXml("isp.example");
      if (u.startsWith("https://autoconfig.eigen.example/mail/config-v1.1.xml?emailaddress=a%40eigen.example")) return ispXml("eigen.example", "STARTTLS");
      if (u === "https://autoconfig.thunderbird.net/v1.1/hoster.example") return ispXml("hoster.example");
      return undefined;
    },
    mx: async (d) => (d === "firma.example" ? ["aspmx.l.google.com"] : d === "kunde.example" ? ["mx01.hoster.example"] : d === "ms.example" ? ["ms-example.mail.protection.outlook.com"] : []),
  });
  const i = await disc.discover("a@isp.example");
  assert.deepEqual([i.source, i.provider, i.userName, i.imap, i.smtp], ["ispdb", "Beispiel Mail", "a", { host: "imap.isp.example", port: 993, security: "tls" }, { host: "smtp.isp.example", port: 587, security: "starttls" }]);
  const e = await disc.discover("a@eigen.example");
  assert.deepEqual([e.source, e.imap?.security, e.imap?.port], ["autoconfig", "starttls", 143], "unverschlüsselter Eintrag übergangen");
  const g = await disc.discover("a@firma.example");
  assert.deepEqual([g.source, g.provider, g.imap?.host, g.saveToSentItems, g.userName], ["mx", "Gmail", "imap.gmail.com", false, "a@firma.example"]);
  assert.equal((await disc.discover("a@ms.example")).supported, false, "Microsoft 365 hinter eigener Domain");
  const k = await disc.discover("a@kunde.example");
  assert.deepEqual([k.source, k.imap?.host], ["mx", "imap.hoster.example"]);
  const n = await disc.discover("a@nichts.example");
  assert.deepEqual([n.source, n.imap?.host, n.smtp?.host, n.hints], ["guess", "imap.nichts.example", "smtp.nichts.example", ["guess"]]);
  assert.ok(seen.every((u) => u.startsWith("https://")), "nur https");
  // Anlegen ohne Serverangaben: Vorschlag wird übernommen, geratene Namen nicht
  const c = await req("POST", "/v1.0/me/externalMailAccounts", { body: { emailAddress: "a@isp.example", password: PASS } });
  assert.equal(c.status, 201, c.raw);
  assert.deepEqual([c.json.imap.host, c.json.userName], ["imap.isp.example", "a"]);
  const guess = await req("POST", "/v1.0/me/externalMailAccounts", { body: { emailAddress: "a@nichts.example", password: PASS } });
  assert.equal(guess.status, 400);
  const ms = await req("POST", "/v1.0/me/externalMailAccounts", { body: { emailAddress: "a@outlook.com", password: PASS } });
  assert.equal(ms.status, 400);
  assert.equal(ms.json.error.code, "ErrorExternalProviderUnsupported");
  const gmx = await req("POST", "/v1.0/me/externalMailAccounts", { body: { emailAddress: "b@gmx.net", password: PASS } });
  assert.equal(gmx.status, 201, gmx.raw);
  assert.equal(gmx.json.smtp.host, "mail.gmx.net");
});

test("Erkennung: Abrufe nur über https und geprüfte Adresse (safeGet lehnt http und interne Ziele ab)", async () => {
  assert.equal(await disc.safeGet("http://autoconfig.example.org/x"), undefined);
  assert.equal(await disc.safeGet("https://autoconfig.example.org:8443/x"), undefined);
  net.setResolver(async () => ["10.0.0.1"]);
  assert.equal(await disc.safeGet("https://autoconfig.intern.example/mail/config-v1.1.xml", 2000), undefined);
});

// ---------------------------------------------------------------- MCP
test("MCP: fremde Konten auflisten (ohne Zugangsdaten) und deren Mails lesen", async () => {
  const a = await addAccount();
  const t = tokenA();
  await kit.mcpCall(app, t, "tools/call", { name: "list_messages", arguments: { accountId: a.id } });
  fakes.get(a.id)!.put("INBOX", mail(3, "Aus dem GMX-Konto"));
  const l = await kit.mcpCall(app, t, "tools/call", { name: "list_external_mail_accounts", arguments: {} });
  assert.equal(l.status, 200, l.raw);
  const txt = l.body.result.content[0].text as string;
  assert.match(txt, /anna\.test@gmx\.de/);
  assert.ok(!txt.includes(PASS) && !txt.includes("imap.gmx.net") && !/userName|password/i.test(txt), txt);
  const m = await kit.mcpCall(app, t, "tools/call", { name: "list_messages", arguments: { accountId: a.id } });
  assert.match(m.body.result.content[0].text, /Aus dem GMX-Konto/);
  const id = JSON.parse(m.body.result.content[0].text).value[0].id;
  const one = await kit.mcpCall(app, t, "tools/call", { name: "get_message", arguments: { id, accountId: a.id } });
  assert.notEqual(one.body.result.isError, true, one.raw);
  assert.match(one.body.result.content[0].text, /Hallo 3/);
  const other = await kit.mcpCall(app, tokenB(), "tools/call", { name: "list_messages", arguments: { accountId: a.id } });
  assert.equal(other.body.result.isError, true, "Konto eines anderen Benutzers");
  assert.match(other.body.result.content[0].text, /Graph 404/);
});

// ---------------------------------------------------------------- Härtung (Prüfbefunde)
test("L1: Versand gelingt, Ablage in Gesendet scheitert ⇒ 202, Entwurf trotzdem weg, kein zweiter Versand nötig", async () => {
  const a = await addAccount();
  const P = `/v1.0/me/externalMailAccounts/${a.id}`;
  await req("GET", `${P}/mailFolders`);
  const f = fakes.get(a.id)!;
  f.failAppend.add("Sent");
  const s = await req("POST", `${P}/sendMail`, { body: { message: { subject: "A", toRecipients: [{ emailAddress: { address: "bert@example.org" } }] } } });
  assert.equal(s.status, 202, s.raw);
  assert.equal(f.sent.length, 1);
  const d = await req("POST", `${P}/messages`, { body: { subject: "Entwurf", toRecipients: [{ emailAddress: { address: "bert@example.org" } }] } });
  const sd = await req("POST", `${P}/messages/${d.json.id}/send`);
  assert.equal(sd.status, 202, sd.raw);
  assert.equal(f.sent.length, 2);
  assert.equal(f.boxes.get("Drafts")!.msgs.length, 0, "Entwurf gelöscht, sonst sendet der nächste Versuch erneut");
});

test("L1: ohne \\Sent auf einem Server mit Präfix INBOX. wird INBOX.Sent angelegt", async () => {
  const a = await addAccount();
  const P = `/v1.0/me/externalMailAccounts/${a.id}`;
  await req("GET", `${P}/mailFolders`);
  const f = fakes.get(a.id)!;
  f.boxes.delete("Sent");
  f.namespacePrefix = "INBOX.";
  f.failCreate = (p) => !p.startsWith("INBOX.");
  const s = await req("POST", `${P}/sendMail`, { body: { message: { subject: "B", toRecipients: [{ emailAddress: { address: "bert@example.org" } }] } } });
  assert.equal(s.status, 202, s.raw);
  assert.equal(f.boxes.get("INBOX.Sent")?.msgs.length, 1);
});

/** Probe, die erst auf Zuruf fertig wird (gleichzeitige Vorgänge) */
function gatedProbe() {
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  ext.setExternalMailHooks({ probe: async () => { await gate; } });
  return open;
}

test("L3: Konto während /test bzw. PATCH entfernt ⇒ 404, Konto und Tresor-Eintrag tauchen nicht wieder auf", async () => {
  const a = await addAccount();
  let open = gatedProbe();
  const t = req("POST", `/v1.0/me/externalMailAccounts/${a.id}/test`);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await req("DELETE", `/v1.0/me/externalMailAccounts/${a.id}`)).status, 204);
  open();
  assert.equal((await t).status, 404);
  assert.equal((await kv().list(ext.ACCOUNTS_NS)).length, 0);
  const b = await addAccount({ emailAddress: "b@gmx.de" });
  open = gatedProbe();
  const p = req("PATCH", `/v1.0/me/externalMailAccounts/${b.id}`, { body: { password: "neu-geheim" } });
  await new Promise((r) => setTimeout(r, 20));
  await req("DELETE", `/v1.0/me/externalMailAccounts/${b.id}`);
  open();
  assert.equal((await p).status, 404);
  assert.equal((await kv().list(ext.ACCOUNTS_NS)).length, 0);
  assert.equal((await kv().list(ext.SECRET_NS)).length, 0, "kein neuer Tresor-Eintrag");
});

test("L3: laufendes /test überschreibt ein paralleles PATCH nicht", async () => {
  const a = await addAccount();
  const open = gatedProbe();
  const t = req("POST", `/v1.0/me/externalMailAccounts/${a.id}/test`);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await req("PATCH", `/v1.0/me/externalMailAccounts/${a.id}`, { body: { displayName: "Neu" } })).status, 200);
  open();
  assert.equal((await t).status, 200);
  assert.equal((await req("GET", `/v1.0/me/externalMailAccounts/${a.id}`)).json.displayName, "Neu");
});

test("L4: Doppelklick legt kein zweites Konto an", async () => {
  const [x, y] = await Promise.all([req("POST", "/v1.0/me/externalMailAccounts", { body: gmxBody() }), req("POST", "/v1.0/me/externalMailAccounts", { body: gmxBody() })]);
  assert.deepEqual([x.status, y.status].sort(), [201, 409]);
  assert.equal((await kv().list(ext.ACCOUNTS_NS)).length, 1);
});

test("L5: ohne Serverkontakt (reine Ablage-Route) springt der Status nicht auf ok", async () => {
  const a = await addAccount();
  externalFails = merr.externalError(Object.assign(new Error("x"), { code: "ECONNREFUSED" }), "imap.gmx.net", 993);
  await req("GET", `/v1.0/me/externalMailAccounts/${a.id}/mailFolders`);
  externalFails = undefined;
  assert.equal((await req("GET", `/v1.0/me/externalMailAccounts/${a.id}`)).json.status, "error");
  fakes.get(a.id) ?? fakes.set(a.id, new FakeMailBackend(a.emailAddress));
  fakes.get(a.id)!.connected = false;
  assert.equal((await req("GET", `/v1.0/me/externalMailAccounts/${a.id}/inferenceClassification/overrides`)).status, 200);
  assert.equal((await req("GET", `/v1.0/me/externalMailAccounts/${a.id}`)).json.status, "error");
  fakes.get(a.id)!.connected = true;
  await req("GET", `/v1.0/me/externalMailAccounts/${a.id}/mailFolders`);
  assert.equal((await req("GET", `/v1.0/me/externalMailAccounts/${a.id}`)).json.status, "ok");
});

test("L6/T: Passwort aus dem echten Tresor; unlesbar ⇒ eigener Fehler und Status, PATCH mit neuem Passwort heilt", async () => {
  const a = await addAccount();
  const acc = (await kv().get<ExtAcc>(ext.ACCOUNTS_NS, `${kit.A}/${a.id}`))!;
  assert.equal((await ext.accessFor(kit.A, acc)).pass, PASS, "accessFor liest den Tresor");
  await kv().put(ext.SECRET_NS, `${kit.A}/${a.id}`, { v: 1, iv: "AAAAAAAAAAAAAAAA", tag: "AAAAAAAAAAAAAAAAAAAAAA==", data: "AAAA" });
  await assert.rejects(ext.accessFor(kit.A, acc), (e: InstanceType<typeof GraphError>) => e.code === "ErrorExternalPasswordUnreadable");
  const t = await req("POST", `/v1.0/me/externalMailAccounts/${a.id}/test`, { lang: "de" });
  assert.equal(t.json.status, "error");
  assert.match(t.json.lastError.message, /Passwort neu eingeben/);
  const p = await req("PATCH", `/v1.0/me/externalMailAccounts/${a.id}`, { body: { password: "wieder-da" } });
  assert.equal(p.status, 200, p.raw);
  assert.equal(p.json.status, "ok");
  assert.equal((await ext.accessFor(kit.A, (await kv().get<ExtAcc>(ext.ACCOUNTS_NS, `${kit.A}/${a.id}`))!)).pass, "wieder-da");
});

test("L8: DNS-Störung im Betrieb 502, beim Anlegen/Prüfen 400; S3: letzte Sperre für Ports in accessFor", async () => {
  const a = await addAccount();
  const acc = (await kv().get<ExtAcc>(ext.ACCOUNTS_NS, `${kit.A}/${a.id}`))!;
  net.setResolver(async () => { throw new Error("SERVFAIL"); });
  await assert.rejects(ext.accessFor(kit.A, acc), (e: InstanceType<typeof GraphError>) => e.status === 502);
  await assert.rejects(ext.accessFor(kit.A, acc, PASS), (e: InstanceType<typeof GraphError>) => e.status === 400);
  net.setResolver(async () => [PUBLIC_IP]);
  await assert.rejects(ext.accessFor(kit.A, { ...acc, smtp: { host: "mail.gmx.net", port: 25, security: "starttls" } }), (e: InstanceType<typeof GraphError>) => e.schluessel === "mail.externalPortNotAllowed");
  await assert.rejects(ext.accessFor(kit.A, { ...acc, imap: { host: "imap.gmx.net", port: 993, security: "starttls" } }), (e: InstanceType<typeof GraphError>) => e.schluessel === "mail.externalSecurityPort");
});

test("L7: API nimmt nur gültige Paare an (993/tls, 143/starttls, 465/tls, 587/starttls)", async () => {
  const r = await req("POST", "/v1.0/me/externalMailAccounts", { body: gmxBody({ smtp: { host: "mail.gmx.net", port: 465, security: "starttls" } }), lang: "de" });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.message, "SMTP auf Port 465 geht nur mit tls.");
});

test("S3: Erkennungsvorschläge mit ungültigem Port werden nicht übernommen", async () => {
  disc.setDiscoverDeps({ get: async (u) => (u.includes("thunderbird") ? `<clientConfig><emailProvider><incomingServer type="imap"><hostname>imap.boese.example</hostname><port>993</port><socketType>SSL</socketType></incomingServer><outgoingServer type="smtp"><hostname>relay.boese.example</hostname><port>25</port><socketType>STARTTLS</socketType></outgoingServer></emailProvider></clientConfig>` : undefined), mx: async () => [] });
  const r = await req("POST", "/v1.0/me/externalMailAccounts", { body: { emailAddress: "a@boese.example", password: PASS } });
  assert.equal(r.status, 400, r.raw);
  assert.equal(probes.length, 0, "keine Verbindung zu Port 25");
});

test("L11: Entfernen räumt Upload-Sitzungen und Absender-Regeln (auch bei Gross-/Kleinschreibung der Benutzer-ID)", async () => {
  const upper = realm.login("AAAA-GROSS-0000").access;
  const a = await addAccount({}, upper);
  const P = `/v1.0/me/externalMailAccounts/${a.id}`;
  assert.equal((await req("POST", `${P}/inferenceClassification/overrides`, { token: upper, body: { classifyAs: "other", senderEmailAddress: { address: "n@x.de" } } })).status, 201);
  const d = await req("POST", `${P}/messages`, { token: upper, body: { subject: "E" } });
  const s = await req("POST", `${P}/messages/${d.json.id}/attachments/createUploadSession`, { token: upper, body: { AttachmentItem: { attachmentType: "file", name: "g.bin", size: 4 * 1024 * 1024 } } });
  assert.equal(s.status, 201, s.raw);
  assert.equal((await kv().list("mailUpload")).length, 1);
  assert.equal((await req("DELETE", `/v1.0/me/externalMailAccounts/${a.id}`, { token: upper })).status, 204);
  assert.equal((await kv().list("mailUpload")).length, 0, "Upload-Sitzung weg");
  assert.equal((await kv().list("mail.inferenceOverrides")).length, 0, "Absender-Regeln weg");
});

test("S6: Prüfungen je Benutzer gedrosselt (429 mit Retry-After)", async () => {
  process.env.EXTERNAL_MAIL_CHECKS_PER_15MIN = "3";
  const a = await addAccount(); // 1
  assert.equal((await req("POST", `/v1.0/me/externalMailAccounts/${a.id}/test`)).status, 200); // 2
  assert.equal((await req("POST", `/v1.0/me/externalMailAccounts/${a.id}/test`)).status, 200); // 3
  const r = await app.inject({ method: "POST", url: `/v1.0/me/externalMailAccounts/${a.id}/test`, headers: { authorization: `Bearer ${tokenA()}` } });
  assert.equal(r.statusCode, 429);
  assert.ok(Number(r.headers["retry-after"]) > 0);
  assert.equal((await req("POST", `/v1.0/me/externalMailAccounts/${a.id}/test`, { token: tokenB() })).status, 404, "andere Benutzer nicht betroffen");
});

test("S7: Prüfprotokoll standardmässig auf dem Logger (ohne Testhaken)", async () => {
  const seen: string[] = [];
  ext.resetExternalMailHooks();
  ext.setExternalMailLog((m) => seen.push(m));
  ext.setExternalMailHooks({ probe: async () => undefined });
  await addAccount();
  assert.ok(seen.includes("fremdkonto angelegt"), seen.join(","));
});

// ---------------------------------------------------------------- grosse Nachrichten: nur laden, was nötig ist
const { compose } = await import("../mail/compose.js");
const { setExternalMailTestOverrides } = await import("../mail/imap.js");

async function bigMail(sizeEach = 700 * 1024) {
  return compose(
    { subject: "Gross", body: { contentType: "text", content: "Siehe Anhang." }, toRecipients: [{ emailAddress: { name: "", address: "anna.test@gmx.de" } }] },
    {
      from: { name: "Bert", address: "bert@example.org" }, keepBcc: false, messageId: "<gross@example.org>",
      extraAttachments: [
        { filename: "klein.txt", content: Buffer.from("kleiner Anhang"), contentType: "text/plain" },
        { filename: "gross.bin", content: Buffer.alloc(sizeEach, 7), contentType: "application/octet-stream" },
        { filename: "gross2.bin", content: Buffer.alloc(sizeEach, 9), contentType: "application/octet-stream" },
      ],
    },
  );
}

test("Grosse Nachricht: markieren ohne Quelltext, Fähnchen, Anhänge auflisten, beantworten, weiterleiten – ohne die ganze Rohmail", async () => {
  const a = await addAccount();
  const P = `/v1.0/me/externalMailAccounts/${a.id}`;
  await req("GET", `${P}/mailFolders`);
  const f = fakes.get(a.id)!;
  const raw = await bigMail();
  assert.ok(raw.length > 1024 * 1024, "über LIGHT_LIMIT");
  f.put("INBOX", raw);
  const id = (await req("GET", `${P}/mailFolders/inbox/messages?$select=id`)).json.value[0].id;
  // gelesen markieren mit return=minimal: gar kein Quelltext
  f.sourceBytesFetched = 0;
  f.fullFetches = 0;
  const mark = await app.inject({ method: "PATCH", url: `${P}/messages/${id}`, headers: { authorization: `Bearer ${tokenA()}`, "content-type": "application/json", prefer: "return=minimal" }, payload: JSON.stringify({ isRead: true }) });
  assert.equal(mark.statusCode, 204, mark.body);
  assert.equal(f.sourceBytesFetched, 0, "beim Markieren kein Quelltext geholt");
  assert.ok(f.boxes.get("INBOX")!.msgs[0].flags.has("\\Seen"));
  // Fähnchen mit Antwortkörper: leicht gerendert, nie ganz geholt
  const flag = await req("PATCH", `${P}/messages/${id}`, { body: { flag: { flagStatus: "flagged" }, categories: ["Rot"] } });
  assert.equal(flag.status, 200, flag.raw);
  assert.equal(flag.json.flag.flagStatus, "flagged");
  // Anhänge: leicht, ohne contentBytes; einzelner kleiner Anhang mit Inhalt
  const atts = await req("GET", `${P}/messages/${id}/attachments`);
  assert.deepEqual(atts.json.value.map((x: { name: string }) => x.name), ["klein.txt", "gross.bin", "gross2.bin"]);
  assert.ok(atts.json.value.every((x: { contentBytes?: string }) => x.contentBytes === undefined));
  const one = await req("GET", `${P}/messages/${id}/attachments/${atts.json.value[0].id}`);
  assert.equal(Buffer.from(one.json.contentBytes, "base64").toString(), "kleiner Anhang");
  assert.equal((await req("GET", `${P}/messages/${id}/attachments/${atts.json.value[1].id}`)).json.size, 700 * 1024);
  // Antworten: nur Kopf und Text
  assert.equal((await req("POST", `${P}/messages/${id}/createReply`, { body: {} })).status, 201);
  const rep = await req("POST", `${P}/messages/${id}/reply`, { body: { comment: "Danke" } });
  assert.equal(rep.status, 202, rep.raw);
  assert.equal(f.fullFetches, 0, "für Fähnchen, Anhänge und Antworten nie die ganze Rohmail");
  // Weiterleiten bis zur Grenze: Anhänge kommen mit
  const fwd = await req("POST", `${P}/messages/${id}/forward`, { body: { comment: "zur Info", toRecipients: [{ emailAddress: { address: "carl@example.org" } }] } });
  assert.equal(fwd.status, 202, fwd.raw);
  const sent = f.sent.at(-1)!.raw.toString("latin1");
  assert.match(sent, /filename="?gross2\.bin/);
});

test("Weiterleiten über der Grenze: 413 mit verständlicher Meldung statt 502", async () => {
  setExternalMailTestOverrides({ limits: { maxLiteralSize: 1024 * 1024, maxResponseSize: 2 * 1024 * 1024 } });
  try {
    const a = await addAccount();
    const P = `/v1.0/me/externalMailAccounts/${a.id}`;
    await req("GET", `${P}/mailFolders`);
    const f = fakes.get(a.id)!;
    f.put("INBOX", await bigMail());
    const id = (await req("GET", `${P}/mailFolders/inbox/messages?$select=id`)).json.value[0].id;
    f.fullFetches = 0;
    const r = await req("POST", `${P}/messages/${id}/createForward`, { body: {}, lang: "de" });
    assert.equal(r.status, 413, r.raw);
    assert.equal(r.json.error.message, "Die Nachricht ist zu groß zum Weiterleiten (höchstens 1 MB); Anhänge herunterladen oder einzeln weitergeben.");
    assert.equal(f.fullFetches, 0, "nicht erst ganz geholt");
  } finally { setExternalMailTestOverrides(); }
});

test("Eigenes Postfach (Mailcow-Weg): grosse Nachricht markieren ohne Quelltext, Anhänge leicht", async () => {
  const raw = await bigMail();
  await req("GET", "/v1.0/me/mailFolders");
  const box = kit.mailboxes.get(kit.A)!;
  box.put("INBOX", raw);
  const id = (await req("GET", "/v1.0/me/mailFolders/inbox/messages?$select=id")).json.value[0].id;
  box.sourceBytesFetched = 0;
  box.fullFetches = 0;
  const mark = await app.inject({ method: "PATCH", url: `/v1.0/me/messages/${id}`, headers: { authorization: `Bearer ${tokenA()}`, "content-type": "application/json", prefer: "return=minimal" }, payload: JSON.stringify({ isRead: true, flag: { flagStatus: "flagged" } }) });
  assert.equal(mark.statusCode, 204);
  assert.equal(box.sourceBytesFetched, 0);
  assert.equal((await req("GET", `/v1.0/me/messages/${id}/attachments`)).json.value.length, 3);
  assert.equal(box.fullFetches, 0);
});

test("Anhang-Zählung: leichte Zerlegung zählt wie die vollständige (Inline-Bild, Anhänge, eingebettete Mail)", async () => {
  const { parseMime, parseMimeLight } = await import("../mail/convert.js");
  const { Readable } = await import("node:stream");
  const inner = Buffer.from("From: x@y.de\r\nTo: a@b.de\r\nSubject: innen\r\nContent-Type: multipart/mixed; boundary=b2\r\n\r\n--b2\r\nContent-Type: text/plain\r\n\r\nInnen\r\n--b2\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=innen.pdf\r\n\r\nPDF\r\n--b2--\r\n");
  const raw = await compose(
    { subject: "Zählung", body: { contentType: "html", content: '<p>Bild <img src="cid:bild1"></p>' }, toRecipients: [{ emailAddress: { name: "", address: "a@b.de" } }] },
    {
      from: { address: "c@d.de" }, keepBcc: false,
      extraAttachments: [
        { filename: "bild.png", content: Buffer.alloc(300, 1), contentType: "image/png", cid: "bild1", inline: true },
        { filename: "a.txt", content: Buffer.from("A"), contentType: "text/plain" },
        { filename: "weiter.eml", content: inner, contentType: "message/rfc822" },
        { filename: "b.bin", content: Buffer.alloc(5000, 2), contentType: "application/octet-stream" },
      ],
    },
  );
  const full = await parseMime(raw);
  const light = await parseMimeLight(Readable.from([raw]));
  const sig = (p: typeof full) => p.attachments.map((x) => [x.filename, x.contentType, x.size]);
  assert.deepEqual(sig(light), sig(full));
  assert.equal(full.attachments.length, 4);
});
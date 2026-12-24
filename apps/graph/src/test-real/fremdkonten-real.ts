// Echt-Test "weitere E-Mail-Konten": das Testpostfach graph-test@wolke.example wird über seinen öffentlichen
// Mailserver-Namen (Host von MAILCOW_URL) wie ein fremdes Konto angebunden – echte Namensauflösung und Netzschutz,
// TLS mit Zertifikatsprüfung, IMAP-Anmeldung, SMTP (STARTTLS 587 und TLS 465). NICHT Teil von `npm test`.
// Aufruf über den Tresor-Zugang (tools/real-test.sh): node dist/test-real/zugang.js npm run -s test:real:fremd
// Umgebung: GRAPH_TEST_USER/GRAPH_TEST_PASS (App-Passwort aus zugang.js), MAILCOW_URL, GRAPH_VAULT_KEY und
// EXTERNAL_MAIL_ALLOW_HOSTS (auf dem Entwicklungsserver löst der Mailserver-Name privat auf). Zugangsdaten werden nie ausgegeben.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

const USER = process.env.GRAPH_TEST_USER;
const PASS = process.env.GRAPH_TEST_PASS;
const HOST = process.env.MAILCOW_URL ? new URL(process.env.MAILCOW_URL).hostname : "";
const ALLOW = (process.env.EXTERNAL_MAIL_ALLOW_HOSTS ?? "").split(",").map((s) => s.trim().toLowerCase());
const skip = !USER || !PASS ? "GRAPH_TEST_USER/GRAPH_TEST_PASS fehlen (Aufruf über zugang.js)"
  : !HOST ? "MAILCOW_URL fehlt"
  : !process.env.GRAPH_VAULT_KEY ? "GRAPH_VAULT_KEY fehlt"
  : !ALLOW.includes(HOST) ? `EXTERNAL_MAIL_ALLOW_HOSTS enthält ${HOST} nicht (löst auf dem Entwicklungsserver privat auf)`
  : false;
if (USER && USER !== "graph-test@wolke.example") throw new Error("Echt-Test nur mit dem Testpostfach graph-test@wolke.example");

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.LOG_LEVEL ??= "warn";

const { buildApp } = await import("../app.js");
const { setAuthOverride } = await import("../auth.js");
const { kv } = await import("../lib/store.js");
const { ACCOUNTS_NS, SECRET_NS } = await import("../mail/external.js");
const { discover } = await import("../mail/discover.js");

const RUN = `igf${Date.now().toString(36)}`;
const caller = { id: "graph-test-fremd-real", username: "graph-test", email: USER, name: "Graph Test", groups: [], scopes: [], token: "t", claims: {} };
let app: Awaited<ReturnType<typeof buildApp>>;
let accountId: string | undefined;

async function req(method: string, url: string, payload?: unknown) {
  const r = await app.inject({ method: method as "GET", url, headers: { "accept-language": "de" }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  assert.ok(!r.body.includes(PASS ?? "\u0000"), `Passwort in der Antwort von ${method} ${url}`);
  let json: any;
  try { json = r.body ? JSON.parse(r.body) : undefined; } catch { json = undefined; }
  return { status: r.statusCode, json, body: r.body };
}
const why = (r: { status: number; body: string }) => `HTTP ${r.status}: ${r.body.slice(0, 400)}`;

async function waitFor<T>(what: string, fn: () => Promise<T | undefined>, ms = 120_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`Zeitüberschreitung: ${what}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

const body = (extra: Record<string, unknown> = {}) => ({
  emailAddress: USER,
  password: PASS,
  displayName: `Echt-Test ${RUN}`,
  imap: { host: HOST, port: 993, security: "tls" },
  smtp: { host: HOST, port: 587, security: "starttls" },
  saveToSentItems: true,
  ...extra,
});

before(async () => {
  if (skip) return;
  app = await buildApp();
  setAuthOverride(async () => caller);
});

after(async () => {
  if (skip) return;
  if (accountId) await req("DELETE", `/v1.0/me/externalMailAccounts/${accountId}`).catch(() => undefined);
  await app.close();
});

test("echt: Netzschutz greift bei echter Auflösung (ohne Ausnahme ist der Mailserver gesperrt)", { skip }, async () => {
  const saved = process.env.EXTERNAL_MAIL_ALLOW_HOSTS;
  process.env.EXTERNAL_MAIL_ALLOW_HOSTS = "";
  try {
    const r = await req("POST", "/v1.0/me/externalMailAccounts", body());
    assert.equal(r.status, 400, why(r));
    assert.equal(r.json.error.code, "ErrorExternalHostNotAllowed");
  } finally {
    process.env.EXTERNAL_MAIL_ALLOW_HOSTS = saved;
  }
});

test("echt: falsches Passwort -> 400 Anmeldung fehlgeschlagen, nichts gespeichert", { skip }, async () => {
  const r = await req("POST", "/v1.0/me/externalMailAccounts", body({ password: `falsch-${RUN}` }));
  assert.equal(r.status, 400, why(r));
  assert.equal(r.json.error.code, "ErrorExternalAuthenticationFailed", why(r));
  assert.equal((await kv().list(ACCOUNTS_NS)).length, 0);
});

test("echt: anbinden, Ordner, Mail an sich selbst senden, lesen, löschen, Konto entfernen", { skip }, async () => {
  const c = await req("POST", "/v1.0/me/externalMailAccounts", body());
  assert.equal(c.status, 201, why(c));
  accountId = c.json.id;
  assert.equal(c.json.status, "ok");
  const P = `/v1.0/me/externalMailAccounts/${accountId}`;

  const t = await req("POST", `${P}/test`);
  assert.equal(t.json.status, "ok", why(t));
  // SMTP direkt über TLS (465) – gleicher Server, daher ohne erneutes Passwort; wird vor dem Speichern geprüft
  const s465 = await req("PATCH", `/v1.0/me/externalMailAccounts/${accountId}`, { smtp: { host: HOST, port: 465, security: "tls" } });
  assert.equal(s465.status, 200, why(s465));

  const f = await req("GET", `${P}/mailFolders?$top=50`);
  assert.equal(f.status, 200, why(f));
  const wk = (f.json.value as { wellKnownName?: string }[]).map((x) => x.wellKnownName);
  for (const w of ["inbox", "sentitems", "deleteditems"]) assert.ok(wk.includes(w), `${w} fehlt: ${JSON.stringify(wk)}`);

  const subject = `${RUN} Fremdkonto`;
  const sent = await req("POST", `${P}/sendMail`, { message: { subject, body: { contentType: "Text", content: "Echt-Test weiteres E-Mail-Konto." }, toRecipients: [{ emailAddress: { address: USER } }] }, saveToSentItems: true });
  assert.equal(sent.status, 202, why(sent));
  const find = async (folder: string) => {
    const r = await req("GET", `${P}/mailFolders/${folder}/messages?$top=50&$select=id,subject,from`);
    assert.equal(r.status, 200, why(r));
    return (r.json.value as { id: string; subject: string; from: { emailAddress: { address: string } } }[]).find((m) => m.subject === subject);
  };
  const got = await waitFor("Mail im Posteingang", () => find("inbox"));
  assert.equal(got.from.emailAddress.address, USER);
  const one = await req("GET", `${P}/messages/${got.id}`);
  assert.equal(one.status, 200, why(one));
  assert.match(one.json.body.content, /Echt-Test weiteres/);
  const copy = await find("sentitems");
  assert.ok(copy, "Kopie in Gesendet");
  // löschen: nach Gelöschte Elemente, dort endgültig
  for (const id of [got.id, copy!.id]) assert.equal((await req("DELETE", `${P}/messages/${id}`)).status, 204);
  const trash = await req("GET", `${P}/mailFolders/deleteditems/messages?$top=50&$select=id,subject`);
  for (const m of trash.json.value as { id: string; subject: string }[])
    if (m.subject === subject) assert.equal((await req("DELETE", `${P}/mailFolders/deleteditems/messages/${m.id}`)).status, 204);
  assert.equal(await find("inbox"), undefined);

  // Sieve gibt es dort nicht
  const ms = await req("GET", `${P}/mailboxSettings`);
  assert.equal(ms.status, 400, why(ms));

  const d = await req("DELETE", `/v1.0/me/externalMailAccounts/${accountId}`);
  assert.equal(d.status, 204, why(d));
  accountId = undefined;
  assert.equal((await kv().list(ACCOUNTS_NS)).length, 0);
  assert.equal((await kv().list(SECRET_NS)).length, 0);
  assert.equal((await req("GET", `${P}/mailFolders`)).status, 404);
});

test("echt: Erkennung über die Mozilla-ISPDB (Domain ohne eingebaute Vorgabe)", { skip: skip || false }, async (t) => {
  const d = await discover("test@arcor.de");
  if (d.source === "guess") return t.skip("ISPDB nicht erreichbar oder ohne Eintrag für arcor.de");
  assert.equal(d.source, "ispdb");
  assert.ok(d.imap && d.imap.port && (d.imap.security === "tls" || d.imap.security === "starttls"), JSON.stringify(d));
});

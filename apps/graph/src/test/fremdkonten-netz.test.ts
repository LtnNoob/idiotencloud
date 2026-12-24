// Härtung der weiteren E-Mail-Konten gegen feindliche Server – mit echten Verbindungen zu Attrappen-Servern (TLS mit
// Testzertifikat): Grössengrenzen (endlose Zeile, riesiges Literal), harte Frist, Byte-Budget je Anfrage, Obergrenze
// und Warteschlange je Konto, Ordnerzahl, Anmeldefehler ohne Passwort in der Meldung, SMTP mit gekapptem Eingang und
// erzwungener Anmeldung, APPEND ohne UIDPLUS, fremde Namensräume (Shared/) nicht im eigenen Baum. Dazu reine
// Funktionen: Erkennung ohne ReDoS, Frist/Grösse/IP-Literal bei Abrufen, Ordner-Index linear, Netz- und Fehlerregeln.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { rootCertificates } from "node:tls";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
const kit = await import("./mailserver-kit.js");
const { ImapBackend, closeImapPool, closeImapPoolTag, openConnections, setExternalMailTestOverrides, withExternalSmtp, smtpOptions } = await import("../mail/imap.js");
const { GraphError } = await import("../errors.js");
const { folderIndex } = await import("../mail/convert.js");
const disc = await import("../mail/discover.js");
const net = await import("../mail/netguard.js");
const merr = await import("../mail/mailerror.js");
type MailAccess = import("../lib/services.js").MailAccess;
type GE = InstanceType<typeof GraphError>;

const PASS = "Geheim-Passwort-4711!";
let n = 0;
beforeEach(() => setExternalMailTestOverrides({ ca: kit.TEST_CERT }));
after(async () => { setExternalMailTestOverrides(); await closeImapPool(); });

/** Zugang wie aus accessFor (geprüfte IP 127.0.0.1, Zertifikatsname mail.test.example) */
function ext(port: number, o: { poolMax?: number; pass?: string; smtpPort?: number } = {}): MailAccess {
  const tag = `fremd:test:${++n}`;
  return {
    host: "127.0.0.1", imapPort: port, smtpPort: o.smtpPort ?? 0, user: "anna@test.example", pass: o.pass ?? "geheim", secure: true, address: "anna@test.example",
    external: {
      label: "mail.test.example", servername: "mail.test.example", starttls: false, poolTag: tag, poolMax: o.poolMax ?? 2,
      smtp: async () => ({ host: "127.0.0.1", servername: "mail.test.example", port: o.smtpPort ?? 0, secure: true, label: "mail.test.example" }),
    },
  };
}
const plain = (port: number): MailAccess => ({ host: "127.0.0.1", imapPort: port, smtpPort: 0, user: "alex@wolke.example", pass: "geheim", secure: false });

async function within<T>(ms: number, p: Promise<T>): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<T>((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error(`nicht innerhalb von ${ms} ms beendet`), { code: "TEST_TIMEOUT" })), ms); })]);
  } finally { clearTimeout(t); }
}
/** Wie within, aber eine Zeitüberschreitung gilt nicht als erwarteter Fehler (assert.rejects schlägt dann fehl). */
const fast = <T>(ms: number, p: Promise<T>) => within(ms, p).catch((e: { code?: string }) => { if (e?.code === "TEST_TIMEOUT") return "ZEITÜBERSCHREITUNG" as unknown as T; throw e; });

// ---------------------------------------------------------------- IMAP über TLS
test("Gegenprobe: TLS-Attrappe mit Testzertifikat funktioniert (Ordner, connected)", async () => {
  const s = await kit.fakeImap({ tls: true, list: ['(\\HasNoChildren) "/" INBOX', '(\\HasNoChildren \\Sent) "/" Sent'] });
  const acc = ext(s.port);
  const mb = new ImapBackend(acc);
  try {
    const f = await within(5000, mb.listFolders());
    assert.deepEqual(f.map((x) => x.path), ["INBOX", "Sent"]);
    assert.equal(mb.connected, true);
  } finally { await mb.close(); await closeImapPoolTag(acc.external!.poolTag); await s.close(); }
});

test("Anmeldefehler: eingeordnet (ErrorExternalAuthenticationFailed), kein Passwort in der Meldung, connected bleibt false", async () => {
  const s = await kit.fakeImap({ tls: true, password: "anderes" });
  const acc = ext(s.port, { pass: PASS });
  const mb = new ImapBackend(acc);
  try {
    await assert.rejects(fast(5000, mb.listFolders()), (e: GE) => e.code === "ErrorExternalAuthenticationFailed" && e.status === 502 && !e.message.includes(PASS));
    assert.equal(mb.connected, false);
  } finally { await mb.close(); await s.close(); }
});

test("S1: endlose Zeile wird an maxResponseSize abgebrochen statt den Speicher zu füllen", async () => {
  setExternalMailTestOverrides({ ca: kit.TEST_CERT, limits: { maxResponseSize: 64 * 1024, maxLiteralSize: 32 * 1024 } });
  let timer: NodeJS.Timeout | undefined;
  const s = await kit.fakeImap({ tls: true, onList: (sock) => { sock.write("* LIST () \"/\" "); timer = setInterval(() => { if (!sock.destroyed) sock.write("x".repeat(8192)); }, 2); return true; } });
  const acc = ext(s.port);
  const mb = new ImapBackend(acc);
  try {
    await assert.rejects(fast(5000, mb.listFolders()));
  } finally { clearInterval(timer); await mb.close(); await s.close(); }
});

test("S1: angekündigtes Riesen-Literal wird abgelehnt, ohne es zu lesen", async () => {
  setExternalMailTestOverrides({ ca: kit.TEST_CERT, limits: { maxResponseSize: 64 * 1024, maxLiteralSize: 32 * 1024 } });
  const s = await kit.fakeImap({ tls: true, onList: (sock) => { sock.write("* LIST () \"/\" {500000000}\r\n"); return true; } });
  const mb = new ImapBackend(ext(s.port));
  try {
    await assert.rejects(fast(5000, mb.listFolders()));
  } finally { await mb.close(); await s.close(); }
});

test("S1: tröpfelnder Server – harte Frist je Vorgang schliesst die Verbindung", async () => {
  setExternalMailTestOverrides({ ca: kit.TEST_CERT, limits: { opMs: 800 } });
  let timer: NodeJS.Timeout | undefined;
  const s = await kit.fakeImap({ tls: true, onList: (sock) => { timer = setInterval(() => { if (!sock.destroyed) sock.write("*"); }, 100); return true; } });
  const mb = new ImapBackend(ext(s.port));
  const t0 = Date.now();
  try {
    await assert.rejects(fast(5000, mb.listFolders()), (e: GE) => e.code === "ErrorExternalServerUnreachable");
    assert.ok(Date.now() - t0 < 3000, `Frist griff erst nach ${Date.now() - t0} ms`);
  } finally { clearInterval(timer); await mb.close(); await s.close(); }
});

test("S1: Byte-Budget je Anfrage (viele gültige Zeilen) bricht ab", async () => {
  setExternalMailTestOverrides({ ca: kit.TEST_CERT, limits: { requestBytes: 100 * 1024 } });
  const s = await kit.fakeImap({
    tls: true,
    onList: (sock, tag) => {
      let i = 0;
      const t = setInterval(() => {
        if (sock.destroyed) return clearInterval(t);
        const lines = Array.from({ length: 400 }, (_, k) => `* LIST (\\HasNoChildren) "/" "Ordner-${i}-${k}"\r\n`).join("");
        sock.write(lines);
        if (++i === 60) { clearInterval(t); sock.write(`${tag} OK fertig\r\n`); }
      }, 20);
      return true;
    },
  });
  const mb = new ImapBackend(ext(s.port));
  try {
    await assert.rejects(fast(8000, mb.listFolders()), (e: GE) => e.code === "ErrorExternalResponseTooLarge");
  } finally { await mb.close(); await s.close(); }
});

test("S1/L9: höchstens poolMax Verbindungen je Konto (auch parallel), closeImapPoolTag schliesst sie", async () => {
  const s = await kit.fakeImap({ tls: true, delayListMs: 200 });
  const acc = ext(s.port, { poolMax: 1 });
  const tag = acc.external!.poolTag;
  const run = async () => { const mb = new ImapBackend(acc); try { return await mb.listFolders(); } finally { await mb.close(); } };
  try {
    const out = await within(8000, Promise.all([run(), run(), run()]));
    assert.equal(out.length, 3);
    assert.equal(s.stats.maxOpen, 1, "nie mehr als eine Verbindung gleichzeitig");
    assert.ok(openConnections(tag) <= 1);
    await closeImapPoolTag(tag);
    assert.equal(openConnections(tag), 0);
    await within(3000, (async () => { while (s.stats.open > 0) await new Promise((r) => setTimeout(r, 20)); })());
  } finally { await closeImapPoolTag(tag); await s.close(); }
});

test("S1: Warteschlange je Konto mit Frist – belegt ⇒ 503 ErrorExternalServerBusy, danach wieder frei", async () => {
  setExternalMailTestOverrides({ ca: kit.TEST_CERT, limits: { queueMs: 300 } });
  const s = await kit.fakeImap({ tls: true });
  const acc = ext(s.port, { poolMax: 1 });
  const a = new ImapBackend(acc);
  try {
    await a.listFolders(); // hält die einzige Verbindung (nicht geschlossen)
    const b = new ImapBackend(acc);
    await assert.rejects(fast(3000, b.listFolders()), (e: GE) => e.status === 503 && e.code === "ErrorExternalServerBusy");
    await b.close();
    await a.close();
    const c = new ImapBackend(acc);
    assert.equal((await within(3000, c.listFolders())).length, 1);
    await c.close();
  } finally { await closeImapPoolTag(acc.external!.poolTag); await s.close(); }
});

test("S4: Ordnerzahl eines fremden Kontos begrenzt", async () => {
  setExternalMailTestOverrides({ ca: kit.TEST_CERT, limits: { maxFolders: 10 } });
  const s = await kit.fakeImap({ tls: true, list: Array.from({ length: 30 }, (_, i) => `(\\HasNoChildren) "/" "F${i}"`) });
  const acc = ext(s.port);
  const mb = new ImapBackend(acc);
  try {
    assert.equal((await mb.listFolders()).length, 10);
  } finally { await mb.close(); await closeImapPoolTag(acc.external!.poolTag); await s.close(); }
});

// ---------------------------------------------------------------- SMTP
test("Gegenprobe SMTP: verify mit angebotener Anmeldung gelingt", async () => {
  const s = await kit.fakeSmtp({ tls: true, mode: "auth" });
  const acc = ext(0, { smtpPort: s.port });
  try {
    await within(5000, withExternalSmtp(acc, await acc.external!.smtp(), (t) => t.verify()));
    assert.ok(s.seen.includes("AUTH ***"));
  } finally { await s.close(); }
});

test("S3: SMTP ohne AUTH-Angebot – keine Anmeldung ist kein Erfolg (forceAuth, kein offenes Relais)", async () => {
  const s = await kit.fakeSmtp({ tls: true, mode: "noauth" });
  const acc = ext(0, { smtpPort: s.port });
  try {
    await assert.rejects(fast(5000, withExternalSmtp(acc, await acc.external!.smtp(), (t) => t.verify())));
    assert.equal((smtpOptions(acc, { host: "1.2.3.4", servername: "x", port: 465, secure: true }) as { forceAuth?: boolean }).forceAuth, true);
  } finally { await s.close(); }
});

test("S1: endlose EHLO-Zeile – SMTP-Eingang wird gekappt", async () => {
  setExternalMailTestOverrides({ ca: kit.TEST_CERT, limits: { smtpInboundBytes: 64 * 1024 } });
  const s = await kit.fakeSmtp({ tls: true, mode: "endless" });
  const acc = ext(0, { smtpPort: s.port });
  try {
    await assert.rejects(fast(5000, withExternalSmtp(acc, await acc.external!.smtp(), (t) => t.verify())));
  } finally { await s.close(); }
});

// ---------------------------------------------------------------- Klartext-IMAP (Mailcow-Weg)
test("L1: APPEND ohne UIDPLUS – UID über die Message-ID gefunden (Gegenprobe mit UIDPLUS)", async () => {
  const raw = Buffer.from("From: a@b.de\r\nMessage-ID: <abc@test>\r\nSubject: x\r\n\r\nHallo\r\n");
  const s = await kit.fakeImap({ searchUids: [3, 7] });
  const mb = new ImapBackend(plain(s.port));
  try {
    assert.deepEqual(await within(5000, mb.append("Sent", raw, ["\\Seen"])), { uid: 7, uidValidity: 1 });
    assert.ok(s.seen.some((l) => l.startsWith("UID SEARCH") && l.includes("<abc@test>")), s.seen.join(" | "));
  } finally { await mb.close(); await s.close(); }
  const u = await kit.fakeImap({ uidplus: true });
  const mb2 = new ImapBackend(plain(u.port));
  try {
    assert.equal((await within(5000, mb2.append("Sent", raw, []))).uid, 41);
  } finally { await mb2.close(); await u.close(); }
});

const SHARED_LIST = ['(\\HasNoChildren) "/" INBOX', '(\\HasNoChildren) "/" "Sent"', '(\\HasNoChildren) "/" "Archiv/&AMQ-lter"', '(\\Noselect \\HasChildren) "/" Shared', '(\\HasNoChildren) "/" "Shared/x@wolke.example/INBOX"'];

test("L2: Freigaben (Shared/…) erscheinen nicht im eigenen Baum – mit und ohne NAMESPACE", async () => {
  for (const namespace of [undefined, '(("" "/")) (("Shared/" "/")) NIL']) {
    const s = await kit.fakeImap({ list: SHARED_LIST, namespace });
    const mb = new ImapBackend(plain(s.port));
    try {
      const all = await within(5000, mb.listFolders());
      const shared = all.find((f) => f.path === "Shared/x@wolke.example/INBOX")!;
      assert.equal(shared.foreign, true, `foreign (${namespace ?? "ohne NAMESPACE"})`);
      const idx = folderIndex(all);
      const top = all.filter((f) => idx.parent.get(f.path) === "").map((f) => f.path);
      assert.ok(!top.includes("Shared/x@wolke.example/INBOX"), `oben: ${top.join(", ")}`);
      // im eigenen Namensraum werden fehlende Zwischenordner weiterhin übersprungen
      const archiv = all.find((f) => f.path.startsWith("Archiv/"))!;
      assert.equal(idx.parent.get(archiv.path), "", archiv.path);
    } finally { await mb.close(); await s.close(); }
  }
});

test("L1: Präfix des persönlichen Namensraums wird gemeldet (z. B. INBOX.)", async () => {
  const s = await kit.fakeImap({ list: ['(\\HasChildren) "." INBOX'], namespace: '(("INBOX." ".")) NIL NIL' });
  const mb = new ImapBackend(plain(s.port));
  try {
    await mb.listFolders();
    assert.equal(mb.namespacePrefix, "INBOX.");
  } finally { await mb.close(); await s.close(); }
});

// ---------------------------------------------------------------- Erkennung, Abrufe
test("S2: Autoconfig ohne ReDoS – 250k Leerzeichen ohne schliessendes Tag, viele offene Blöcke", () => {
  const evil1 = `<clientConfig><emailProvider><displayName>${" ".repeat(250_000)}x`;
  const evil2 = `<clientConfig>${"<incomingServer type=\"imap\"><hostname> ".repeat(20_000)}`;
  const evil3 = `<clientConfig><incomingServer type="imap"><hostname>${" ".repeat(250_000)}</hostname>`;
  for (const x of [evil1, evil2, evil3]) {
    const t0 = Date.now();
    disc.parseAutoconfig(x, "a@b.de");
    assert.ok(Date.now() - t0 < 300, `${Date.now() - t0} ms`);
  }
});

test("S3/L7: Autoconfig liefert nur gültige Port-Paare (kein Port 25, kein 465/STARTTLS)", () => {
  const xml = `<clientConfig><emailProvider><displayName>X</displayName>
<incomingServer type="imap"><hostname>imap.x.de</hostname><port>110</port><socketType>SSL</socketType></incomingServer>
<outgoingServer type="smtp"><hostname>smtp.x.de</hostname><port>25</port><socketType>STARTTLS</socketType></outgoingServer>
<outgoingServer type="smtp"><hostname>smtp2.x.de</hostname><port>465</port><socketType>STARTTLS</socketType></outgoingServer></emailProvider></clientConfig>`;
  const c = disc.parseAutoconfig(xml, "a@x.de");
  assert.equal(c, undefined, JSON.stringify(c));
});

function spyHttps(fn: (url: URL, opts: Record<string, unknown>, cb: (res: unknown) => void) => unknown) {
  return import("node:https").then((m) => {
    const h = m.default as unknown as { get: unknown };
    const orig = h.get;
    const calls: { url: URL; opts: Record<string, unknown> }[] = [];
    h.get = (url: URL, opts: Record<string, unknown>, cb: (res: unknown) => void) => { calls.push({ url, opts }); return fn(url, opts, cb); };
    return { calls, restore: () => { h.get = orig; } };
  });
}
const fakeReq = () => Object.assign(new EventEmitter(), { destroyed: false, destroy() { (this as { destroyed: boolean }).destroyed = true; } });

test("S1: Abruf der Erkennung mit harter Gesamtfrist (Server antwortet nie)", async () => {
  const req = fakeReq();
  const spy = await spyHttps(() => req);
  try {
    const t0 = Date.now();
    assert.equal(await within(3000, disc.safeGet("https://autoconfig.example.org/x", 300)), undefined);
    assert.ok(Date.now() - t0 < 1500);
    assert.equal(req.destroyed, true);
  } finally { spy.restore(); }
});

test("S1: Antwort der Erkennung auf 32 KB begrenzt; Wurzeln nur öffentlich (keine interne CA)", async () => {
  const req = fakeReq();
  const spy = await spyHttps((_u, _o, cb) => {
    const res = Object.assign(Readable.from([Buffer.alloc(20_000, 97), Buffer.alloc(20_000, 97)]), { statusCode: 200, headers: {} });
    setImmediate(() => cb(res));
    return req;
  });
  try {
    assert.equal(await within(3000, disc.safeGet("https://autoconfig.example.org/x")), undefined);
    assert.equal((spy.calls[0].opts.ca as string[]).length, rootCertificates.length);
  } finally { spy.restore(); }
});

test("S5: IP-Literale in Abrufen werden vor dem Verbinden geprüft (lookup greift dort nicht)", async () => {
  const spy = await spyHttps(() => fakeReq());
  try {
    for (const u of ["https://10.0.0.1/mail/config-v1.1.xml", "https://127.0.0.1/x", "https://[::1]/x", "https://169.254.169.254/x"]) assert.equal(await disc.safeGet(u, 300), undefined, u);
    assert.equal(spy.calls.length, 0, "kein Verbindungsversuch");
  } finally { spy.restore(); }
});

test("L13: Erkennung insgesamt mit Frist (langsame Quellen) – danach geraten", async () => {
  disc.setDiscoverDeps({ get: () => new Promise((r) => setTimeout(() => r(undefined), 400)), mx: () => new Promise((r) => setTimeout(() => r(["mx.slow.example"]), 400)) });
  try {
    const t0 = Date.now();
    const d = await within(5000, disc.discover("a@langsam.example", 600));
    assert.equal(d.source, "guess");
    assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
  } finally { disc.setDiscoverDeps(undefined); }
});

test("S1: Namensauflösung mit Frist (hängender DNS)", async () => {
  process.env.EXTERNAL_MAIL_DNS_TIMEOUT_MS = "200";
  net.setResolver(() => new Promise(() => undefined));
  try {
    await assert.rejects(fast(2000, net.resolveEndpoint("haengt.example.org")), (e: GE) => e.code === "ErrorExternalHostNotAllowed");
  } finally { net.setResolver(undefined); delete process.env.EXTERNAL_MAIL_DNS_TIMEOUT_MS; }
});

// ---------------------------------------------------------------- reine Regeln
test("S4: Ordner-Index linear (20 000 Ordner, tiefe Pfade)", () => {
  const all = Array.from({ length: 20_000 }, (_, i) => ({ path: `A/B${i % 100}/C${i}`, name: `C${i}`, delimiter: "/" }));
  const t0 = Date.now();
  const idx = folderIndex(all);
  assert.ok(Date.now() - t0 < 500, `${Date.now() - t0} ms`);
  assert.equal(idx.parent.get("A/B1/C1"), "");
});

test("S8: IPv4-kompatible IPv6-Adressen (::/96) gesperrt", () => {
  for (const ip of ["::a00:1", "::7f00:1", "::1.2.3.4", "::ffff"]) assert.equal(net.isPublicIp(ip), false, ip);
  assert.equal(net.isPublicIp("2a00:1450:4001:80b::200a"), true);
});

test("L7: nur gültige Paare; Zeitüberschreitungen gelten als nicht erreichbar, ERR_SSL_ nicht als Zertifikatsfehler", () => {
  assert.deepEqual(net.checkPortSecurity("imap", 993, "tls"), { port: 993, security: "tls" });
  for (const [p, port, sec] of [["imap", 993, "starttls"], ["imap", 143, "tls"], ["smtp", 465, "starttls"], ["smtp", 587, "tls"]] as const)
    assert.throws(() => net.checkPortSecurity(p, port, sec), (e: GE) => e.schluessel === "mail.externalSecurityPort", `${p} ${port} ${sec}`);
  for (const code of ["CONNECT_TIMEOUT", "GREETING_TIMEOUT", "UPGRADE_TIMEOUT"]) assert.equal(merr.classifyMailError({ code, message: "x" }), "unreachable", code);
  assert.equal(merr.classifyMailError({ code: "ERR_SSL_WRONG_VERSION_NUMBER", message: "wrong version number" }), "failed");
});

test("S6: gesperrt und nicht auflösbar melden nach aussen dasselbe", async () => {
  net.setResolver(async (h) => { if (h === "intern.example.org") return ["10.1.1.1"]; throw new Error("ENOTFOUND"); });
  try {
    const a = await net.resolveEndpoint("intern.example.org").catch((e: GE) => e);
    const b = await net.resolveEndpoint("gibtsnicht.example.org").catch((e: GE) => e);
    assert.ok(a instanceof GraphError && b instanceof GraphError);
    assert.deepEqual([a.code, a.schluessel, a.status], [b.code, b.schluessel, b.status]);
    assert.equal(a.meldung("en").replace("intern.example.org", "H"), b.meldung("en").replace("gibtsnicht.example.org", "H"));
  } finally { net.setResolver(undefined); }
});

// ---------------------------------------------------------------- grosse Nachricht gegen den echten Test-IMAP-Server
test("Grosse Nachricht gegen echten IMAP-Server über gesenkter Literal-Grenze: markieren ohne Quelltext, Fähnchen, Anhänge, Antwort; Weiterleiten 413 bzw. klein möglich", async () => {
  const { buildApp } = await import("../app.js");
  const { setAuthOverride } = await import("../auth.js");
  const { setMailTestHooks } = await import("../mail/context.js");
  const { kv } = await import("../lib/store.js");
  const { ACCOUNTS_NS } = await import("../mail/external.js");
  const { compose } = await import("../mail/compose.js");
  setExternalMailTestOverrides({ ca: kit.TEST_CERT, limits: { maxLiteralSize: 5 * 1024 * 1024, maxResponseSize: 5.5 * 1024 * 1024 } });
  const mk = (subject: string, each: number) => compose(
    { subject, body: { contentType: "text", content: "Hallo" }, toRecipients: [{ emailAddress: { name: "", address: "anna@test.example" } }] },
    { from: { address: "bert@example.org" }, keepBcc: false, messageId: `<${subject}@example.org>`, extraAttachments: [
      { filename: "eins.bin", content: Buffer.alloc(each, 1), contentType: "application/octet-stream" },
      { filename: "zwei.bin", content: Buffer.alloc(each, 2), contentType: "application/octet-stream" },
    ] },
  );
  const big = await mk("gross", 2200 * 1024);
  const small = await mk("klein", 20 * 1024);
  assert.ok(big.length > 5 * 1024 * 1024, `${big.length}`);
  const store: Record<string, import("./mailserver-kit.js").StoredMsg[]> = { INBOX: [{ uid: 7, flags: [], source: big }, { uid: 8, flags: [], source: small }], Drafts: [], Sent: [] };
  const s = await kit.fakeImap({
    tls: true, uidplus: true, store,
    list: ['(\\HasNoChildren) "/" INBOX', '(\\HasNoChildren \\Drafts) "/" Drafts', '(\\HasNoChildren \\Sent) "/" Sent'],
  });
  const access = ext(s.port);
  const caller = { id: "u-gross", username: "anna", email: "anna@wolke.example", groups: [], scopes: [], token: "t", claims: {} };
  setAuthOverride(async () => caller);
  setMailTestHooks({ auth: async () => caller, external: async () => new ImapBackend(access), contacts: async () => [] });
  await kv().put(ACCOUNTS_NS, "u-gross/k1", { id: "k1", displayName: "x", emailAddress: "anna@test.example", userName: "anna@test.example", imap: { host: "mail.test.example", port: 993, security: "tls" }, smtp: { host: "mail.test.example", port: 465, security: "tls" }, saveToSentItems: true, status: "ok", createdDateTime: "" });
  const app = await buildApp();
  const P = "/v1.0/me/externalMailAccounts/k1";
  const call = (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: method as "GET", url, headers: { "content-type": "application/json", ...headers }, ...(body !== undefined ? { payload: JSON.stringify(body) } : {}) });
  const fullFetchOf = (uid: number) => s.seen.filter((l) => l.startsWith(`UID FETCH ${uid} `) && /BODY\.PEEK\[\](?!<)/i.test(l));
  try {
    const list = await call("GET", `${P}/mailFolders/inbox/messages?$select=id,subject`);
    assert.equal(list.statusCode, 200, list.body);
    const id = (list.json().value as { id: string; subject: string }[]).find((m) => m.subject === "gross")!.id;
    const idSmall = (list.json().value as { id: string; subject: string }[]).find((m) => m.subject === "klein")!.id;
    s.seen.length = 0;
    const mark = await call("PATCH", `${P}/messages/${id}`, { isRead: true }, { prefer: "return=minimal" });
    assert.equal(mark.statusCode, 204, mark.body);
    assert.ok(!s.seen.some((l) => l.startsWith("UID FETCH") && /BODY/i.test(l)), `beim Markieren kein Quelltext: ${s.seen.filter((l) => l.startsWith("UID FETCH")).join(" | ")}`);
    assert.ok(store.INBOX[0].flags.includes("\\Seen"));
    const flag = await call("PATCH", `${P}/messages/${id}`, { flag: { flagStatus: "flagged" } });
    assert.equal(flag.statusCode, 200, flag.body);
    assert.ok(store.INBOX[0].flags.includes("\\Flagged"));
    const atts = await call("GET", `${P}/messages/${id}/attachments`);
    assert.equal(atts.statusCode, 200, atts.body);
    assert.deepEqual(atts.json().value.map((x: { name: string; size: number }) => [x.name, x.size]), [["eins.bin", 2200 * 1024], ["zwei.bin", 2200 * 1024]]);
    const rep = await call("POST", `${P}/messages/${id}/createReply`, {});
    assert.equal(rep.statusCode, 201, rep.body);
    assert.equal(store.Drafts.length, 1, "Antwortentwurf abgelegt");
    assert.equal(fullFetchOf(7).length, 0, "die grosse Nachricht wurde nie ganz geholt");
    const fwd = await call("POST", `${P}/messages/${id}/createForward`, {}, { "accept-language": "en" });
    assert.equal(fwd.statusCode, 413, fwd.body);
    assert.equal(fwd.json().error.code, "ErrorMessageSizeExceeded");
    const fwdSmall = await call("POST", `${P}/messages/${idSmall}/createForward`, {});
    assert.equal(fwdSmall.statusCode, 201, fwdSmall.body);
    assert.equal(store.Drafts.length, 2);
    assert.match(store.Drafts[1].source.toString("latin1"), /filename="?zwei\.bin/);
  } finally {
    await app.close();
    setAuthOverride(undefined);
    await closeImapPoolTag(access.external!.poolTag);
    await s.close();
  }
});

test("Grenzen: Literal 150 MB < Antwort 160 MB < Byte-Budget je Anfrage (auch bei zu kleiner Einstellung)", async () => {
  const { externalLimits } = await import("../mail/imap.js");
  for (const env of [undefined, "1000"]) {
    if (env) process.env.EXTERNAL_MAIL_MAX_REQUEST_BYTES = env; else delete process.env.EXTERNAL_MAIL_MAX_REQUEST_BYTES;
    setExternalMailTestOverrides();
    const x = externalLimits();
    assert.equal(x.maxLiteralSize, 150 * 1024 * 1024);
    assert.equal(x.maxResponseSize, 160 * 1024 * 1024);
    assert.ok(x.requestBytes > x.maxResponseSize, `${env}: ${x.requestBytes}`);
  }
  delete process.env.EXTERNAL_MAIL_MAX_REQUEST_BYTES;
  setExternalMailTestOverrides({ ca: kit.TEST_CERT });
});
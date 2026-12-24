import { test } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
const { parseFilter } = await import("../lib/odata.js");
const { filterToCriteria, preprocessFilter, exactDateFilter } = await import("../mail/filter.js");
const ids = await import("../mail/ids.js");
const { replySubject, compose } = await import("../mail/compose.js");
const { parseMime, importanceOf } = await import("../mail/convert.js");
const { generateSieve, parseSieveState, DEFAULT_STATE } = await import("../mail/sieve.js");
const { GraphError } = await import("../errors.js");

const tr = (f: string) => filterToCriteria(parseFilter(preprocessFilter(f)));

test("filter: isRead, from, subject, flag", () => {
  assert.deepEqual(tr("isRead eq false"), { seen: false });
  assert.deepEqual(tr("isRead ne true"), { seen: false });
  assert.deepEqual(tr("from/emailAddress/address eq 'anna@example.org'"), { from: "anna@example.org" });
  assert.deepEqual(tr("contains(subject,'Rechnung')"), { subject: "Rechnung" });
  assert.deepEqual(tr("flag/flagStatus eq 'flagged'"), { flagged: true });
});

test("filter: and/or/not und Kollisionen", () => {
  assert.deepEqual(tr("isRead eq false and contains(subject,'x')"), { seen: false, subject: "x" });
  assert.deepEqual(tr("isRead eq true or isRead eq false or contains(subject,'y')"), { or: [{ seen: true }, { seen: false }, { subject: "y" }] });
  assert.deepEqual(tr("not (isRead eq true)"), { not: { seen: true } });
  // gleicher Schlüssel zweimal in UND -> NICHT(NICHT a ODER NICHT b)
  assert.deepEqual(tr("contains(subject,'a') and contains(subject,'b')"), { not: { or: [{ not: { subject: "a" } }, { not: { subject: "b" } }] } });
});

test("filter: receivedDateTime ge/le tageweise + exakte Nachprüfung", () => {
  const c = tr("receivedDateTime ge 2026-11-01T10:00:00Z and receivedDateTime le 2026-11-03T08:00:00Z");
  assert.deepEqual(c, { since: new Date("2026-11-01T00:00:00Z"), before: new Date("2026-11-04T00:00:00Z") });
  const ex = exactDateFilter(parseFilter("receivedDateTime ge 2026-11-01T10:00:00Z"));
  assert.equal(ex(new Date("2026-11-01T09:59:59Z")), false);
  assert.equal(ex(new Date("2026-11-01T10:00:00Z")), true);
  assert.deepEqual(tr("sentDateTime lt 2026-11-01T00:00:00Z"), { sentBefore: new Date("2026-11-02T00:00:00Z") });
});

test("filter: hasAttachments, importance, categories/any, Fehler", () => {
  assert.deepEqual(tr("hasAttachments eq true"), { header: { "Content-Type": "multipart/mixed" } });
  assert.deepEqual(tr("hasAttachments eq false"), { not: { header: { "Content-Type": "multipart/mixed" } } });
  assert.deepEqual(tr("importance eq 'high'"), { or: [{ header: { Importance: "high" } }, { header: { "X-Priority": "1" } }] });
  assert.deepEqual(tr("categories/any(c:c eq 'Rot')"), { keyword: "Rot" });
  assert.throws(() => tr("bodyPreview eq 'x'"), (e: unknown) => e instanceof GraphError && e.status === 400);
  assert.throws(() => tr("isRead eq 'ja'"), (e: unknown) => e instanceof GraphError && e.status === 400);
});

test("ids: Nachricht/Ordner umkehrbar, UID-Mengen", () => {
  const id = ids.encodeMessageId("INBOX/Ä Projekte", 42, 7);
  assert.match(id, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(ids.decodeMessageId(id), { path: "INBOX/Ä Projekte", uidValidity: 42, uid: 7 });
  assert.equal(ids.decodeFolderId(ids.encodeFolderId("Archive/2026")), "Archive/2026");
  assert.equal(ids.decodeFolderId("inbox"), undefined);
  assert.throws(() => ids.decodeMessageId("kaputt"));
  assert.equal(ids.encodeUidSet([5, 1, 2, 3, 9, 10]), "1:3,5,9:10");
  assert.deepEqual(ids.decodeUidSet("1:3,5,9:10"), [1, 2, 3, 5, 9, 10]);
});

test("replySubject wie Outlook DE", () => {
  assert.equal(replySubject("Termin", "reply"), "AW: Termin");
  assert.equal(replySubject("RE: Termin", "replyAll"), "AW: Termin");
  assert.equal(replySubject("AW: Termin", "reply"), "AW: Termin");
  assert.equal(replySubject("Termin", "forward"), "WG: Termin");
  assert.equal(replySubject("FW: Termin", "forward"), "WG: Termin");
  assert.equal(replySubject("WG: Termin", "reply"), "AW: WG: Termin");
});

test("compose: Kopfzeilen, Wichtigkeit, Bcc nur mit keepBcc", async () => {
  const m = {
    subject: "Grüße",
    importance: "high",
    body: { contentType: "html", content: "<b>Hallo</b>" },
    toRecipients: [{ emailAddress: { name: "Anna", address: "anna@example.org" } }],
    bccRecipients: [{ emailAddress: { name: "", address: "geheim@example.org" } }],
  };
  const opts = { from: { name: "Alex", address: "alex@wolke.example" }, messageId: "<x1@wolke.example>", inReplyTo: "<o@example.org>", references: ["<r@example.org>", "<o@example.org>"] };
  const withBcc = await parseMime(await compose(m, { ...opts, keepBcc: true }));
  const wire = await compose(m, { ...opts, keepBcc: false });
  const p = await parseMime(wire);
  assert.equal(p.subject, "Grüße");
  assert.equal(importanceOf(p), "high");
  assert.equal(p.messageId, "<x1@wolke.example>");
  assert.equal(p.inReplyTo, "<o@example.org>");
  assert.equal(String(p.html).trim(), "<b>Hallo</b>");
  assert.equal(p.bcc, undefined);
  assert.ok(withBcc.bcc);
});

test("sieve: Regeln + Abwesenheit erzeugen und zurücklesen", () => {
  const st = DEFAULT_STATE();
  st.rules.push({
    id: "r1", displayName: "Chef", sequence: 1, isEnabled: true, hasError: false, isReadOnly: false,
    conditions: { fromAddresses: [{ emailAddress: { address: "chef@example.org" } }], subjectContains: ["dringend"] },
    actions: { moveToFolder: "F1", markAsRead: false },
  });
  st.vacation = { ...st.vacation, status: "scheduled", externalReplyMessage: 'Bis "Montag"', scheduledStartDateTime: { dateTime: "2026-12-20T00:00:00", timeZone: "UTC" }, scheduledEndDateTime: { dateTime: "2027-01-06T00:00:00", timeZone: "UTC" } };
  st.vacationByGraph = true;
  const s = generateSieve(st, (id) => (id === "F1" ? "Chef" : undefined));
  assert.match(s, /if allof\(address :is "from" "chef@example.org", header :contains "subject" "dringend"\) \{\n {2}fileinto "Chef";\n\}/);
  assert.match(s, /currentdate :zone "\+0000" :value "ge" "iso8601" "2026-12-20T00:00:00Z"/);
  assert.match(s, /vacation :days 1 :subject "Automatische Antwort: \$\{graph_betreff\}" "Bis \\"Montag\\"";/);
  // Abwesenheit steht vor den Regeln (stop darf sie nicht verhindern)
  assert.ok(s.indexOf("vacation :days") < s.indexOf('fileinto "Chef"'));
  const back = parseSieveState(s);
  assert.equal(back.rules[0].displayName, "Chef");
  assert.equal(back.vacation.status, "scheduled");
  assert.equal(back.vacationByGraph, true);
  // ältere Skripte ohne meta-Zeile: eingeschaltete Abwesenheit stammte von Graph
  assert.equal(parseSieveState(s.replace(/^# meta .*$/m, "")).vacationByGraph, true);
});

test("sieve: Fremdskript (SOGo) lesen – Abwesenheit, Zeitraum, Filter, Entschärfen", async () => {
  const { analyzeForeign, stripVacation, tokenizeSieve } = await import("../mail/sieve.js");
  const sogo = [
    'require ["vacation","fileinto"]; # Kommentar mit "Anführungszeichen"',
    "/* Block { } */",
    'if header :contains "subject" "x" { fileinto "INBOX/x"; }',
    'if allof (currentdate :zone "+0100" :value "ge" "date" "2026-12-20", currentdate :value "le" "date" "2027-01-06") {',
    '  vacation :days 7 :addresses ["a@b.de", "c@b.de"] :subject "Weg" :mime text:',
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Bin weg.",
    ".",
    ";",
    "}",
    "",
  ].join("\n");
  const info = analyzeForeign(sogo);
  assert.equal(info.hasFilters, true);
  assert.equal(info.vacation?.message, "Bin weg.");
  assert.equal(info.vacation?.subject, "Weg");
  assert.equal(info.vacation?.start, "2026-12-20");
  assert.equal(info.vacation?.end, "2027-01-06");
  const stripped = stripVacation(sogo, info.vacation!.spans);
  assert.doesNotMatch(stripped, /vacation :days/);
  assert.match(stripped, /fileinto "INBOX\/x"/);
  assert.equal(analyzeForeign(stripped).vacation, undefined);
  // nur Abwesenheit, keine Filter
  const only = analyzeForeign('require "vacation";\nvacation "Urlaub";\n');
  assert.equal(only.hasFilters, false);
  assert.equal(only.vacation?.message, "Urlaub");
  assert.deepEqual(tokenizeSieve('"a\\"b"').map((t) => t.v), ['a"b']);
});

test("parseMimeLight: gleiche Metadaten wie parseMime, Anhangsinhalt nur gezählt, cid:-Verweise bleiben", async () => {
  const { Readable } = await import("node:stream");
  const { parseMimeLight } = await import("../mail/convert.js");
  const big = Buffer.alloc(300_000, 7);
  const raw = await compose(
    {
      subject: "Bild + Datei", body: { contentType: "html", content: '<p>Hallo <img src="cid:bild1"></p>' },
      toRecipients: [{ emailAddress: { name: "Anna", address: "anna@example.org" } }],
      attachments: [
        { name: "bild.png", contentType: "image/png", contentBytes: Buffer.from("PNG").toString("base64"), isInline: true, contentId: "bild1" },
        { name: "daten.bin", contentType: "application/octet-stream", contentBytes: big.toString("base64") },
      ],
    },
    { from: { name: "Alex", address: "alex@wolke.example" }, keepBcc: false, messageId: "<l1@wolke.example>" },
  );
  const full = await parseMime(raw);
  const light = await parseMimeLight(Readable.from([raw.subarray(0, 1000), raw.subarray(1000)]));
  assert.equal(light.subject, full.subject);
  assert.equal(light.messageId, "<l1@wolke.example>");
  assert.deepEqual(light.from, full.from);
  assert.equal(light.html, full.html);
  assert.match(String(full.html), /cid:bild1/);
  assert.deepEqual(light.attachments.map((a) => [a.filename, a.size, a.cid, a.contentDisposition]), full.attachments.map((a) => [a.filename, a.size, a.cid, a.contentDisposition]));
  assert.equal(light.attachments[1].size, 300_000);
  assert.equal(light.attachments[1].content.length, 0);
});

test("kql: Wörter, Eigenschaften, Operatoren, Datum", async () => {
  const { kqlToCriteria, summarize } = await import("../mail/kql.js");
  const k = (s: string) => kqlToCriteria(s).criteria;
  assert.deepEqual(k("Rechnung"), { text: "Rechnung" });
  assert.deepEqual(k("from:anna subject:\"Angebot 2026\""), { from: "anna", subject: "Angebot 2026" });
  assert.deepEqual(k("a b"), { not: { or: [{ not: { text: "a" } }, { not: { text: "b" } }] } });
  assert.deepEqual(k("a OR b"), { or: [{ text: "a" }, { text: "b" }] });
  assert.deepEqual(k("NOT isread:true"), { not: { seen: true } });
  assert.deepEqual(k("-from:x"), { not: { from: "x" } });
  assert.deepEqual(k("received>=2026-11-01"), { since: new Date("2026-11-01T00:00:00Z") });
  assert.deepEqual(k("received<=01.11.2026"), { before: new Date("2026-11-02T00:00:00Z") });
  assert.deepEqual(k("received:2026-11-01"), { since: new Date("2026-11-01T00:00:00Z"), before: new Date("2026-11-02T00:00:00Z") });
  assert.deepEqual(k("sent<2026-11-01"), { sentBefore: new Date("2026-11-01T00:00:00Z") });
  assert.deepEqual(k("hasattachment:true"), { header: { "Content-Type": "multipart/mixed" } });
  assert.deepEqual(k("(a OR b) from:c"), { or: [{ text: "a" }, { text: "b" }], from: "c" });
  assert.deepEqual(k("http://x.de"), { text: "http://x.de" });
  assert.deepEqual(k(""), { all: true });
  assert.throws(() => k("(a"), (e: unknown) => e instanceof GraphError && e.status === 400);
  assert.deepEqual(kqlToCriteria('"genau so" body:x').terms, ["genau so", "x"]);
  assert.equal(summarize("Hallo, hier kommt die Rechnung.", ["rechnung"]), "Hallo, hier kommt die <c0>Rechnung</c0>.");
  const long = "Wort ".repeat(100) + "Treffer " + "Ende ".repeat(100);
  const sm = summarize(long, ["Treffer"]);
  assert.match(sm, /^<ddd\/>.*<c0>Treffer<\/c0>.*<ddd\/>$/);
});

test("managesieve: Anmeldung, Literale, Fehlercodes, Zeitlimit (Attrappen-Server ohne TLS)", async () => {
  const net = await import("node:net");
  const { ManageSieve, SieveError } = await import("../mail/managesieve.js");
  const seen: string[] = [];
  const scripts = new Map<string, string>([["sogo", 'require "fileinto";\r\nfileinto "Ä";\r\n']]);
  let active = "sogo";
  let silent = false;
  const server = net.createServer((sock) => {
    let buf = "";
    const caps = '"IMPLEMENTATION" "Test"\r\n"SASL" "PLAIN"\r\n"SIEVE" "fileinto vacation include"\r\nOK "bereit"\r\n';
    sock.write(caps);
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      for (;;) {
        // Befehl mit Literal {n+}: erst vollständig sammeln
        const lit = /\{(\d+)\+\}\r\n/.exec(buf);
        const nl = buf.indexOf("\r\n");
        if (nl < 0) return;
        let line: string;
        if (lit && lit.index < nl + 2 && lit.index <= nl) {
          const start = lit.index + lit[0].length;
          const n = Number(lit[1]);
          if (Buffer.byteLength(buf.slice(start)) < n + 2) return;
          const body = Buffer.from(buf.slice(start)).subarray(0, n).toString("utf8");
          line = buf.slice(0, lit.index) + "<" + body + ">";
          buf = Buffer.from(buf.slice(start)).subarray(n + 2).toString("utf8");
        } else {
          line = buf.slice(0, nl);
          buf = buf.slice(nl + 2);
        }
        seen.push(line);
        if (silent) continue;
        const name = /"([^"]*)"/.exec(line.replace(/^\w+ /, ""))?.[1];
        if (line.startsWith("AUTHENTICATE")) {
          const tok = /"PLAIN" "([^"]+)"/.exec(line)?.[1] ?? "";
          sock.write(Buffer.from(tok, "base64").toString() === "\0u@x.de\0geheim" ? 'OK "drin"\r\n' : 'NO "falsch"\r\n');
        } else if (line === "LISTSCRIPTS") {
          for (const k of scripts.keys()) sock.write(`{${Buffer.byteLength(k)}}\r\n${k}${k === active ? " ACTIVE" : ""}\r\n`);
          sock.write('OK "Listscripts completed."\r\n');
        } else if (line.startsWith("GETSCRIPT")) {
          const s = scripts.get(name!);
          if (s === undefined) sock.write('NO (NONEXISTENT) "Script does not exist."\r\n');
          else sock.write(`{${Buffer.byteLength(s)}}\r\n${s}\r\nOK "Getscript completed."\r\n`);
        } else if (line.startsWith("PUTSCRIPT")) {
          const body = /<([\s\S]*)>$/.exec(line)?.[1] ?? "";
          if (body.includes("kaputt")) sock.write('NO "line 1: error: unknown command \'kaputt\'."\r\n');
          else { scripts.set(name!, body); sock.write('OK (WARNINGS) "line 2: Warnung"\r\n'); }
        } else if (line.startsWith("SETACTIVE")) { active = name!; sock.write('OK\r\n'); }
        else if (line.startsWith("HAVESPACE")) sock.write(line.endsWith(" 99999999") ? 'NO (QUOTA/MAXSIZE) "zu gross"\r\n' : 'OK\r\n');
        else if (line.startsWith("CHECKSCRIPT")) sock.write(line.includes("kaputt") ? 'NO {12}\r\nSyntaxfehler\r\n' : "OK\r\n");
        else if (line.startsWith("DELETESCRIPT")) { scripts.delete(name!); sock.write("OK\r\n"); }
        else if (line === "LOGOUT") { sock.end('OK "Bye."\r\n'); }
        else sock.write('NO "unbekannt"\r\n');
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    // ohne STARTTLS wird ohne ausdrückliche Erlaubnis nicht angemeldet
    await assert.rejects(ManageSieve.connect({ host: "127.0.0.1", port, user: "u@x.de", pass: "geheim" }), /kein STARTTLS/);
    await assert.rejects(ManageSieve.connect({ host: "127.0.0.1", port, user: "u@x.de", pass: "falsch", requireTls: false }), /Anmeldung fehlgeschlagen/);
    const c = await ManageSieve.connect({ host: "127.0.0.1", port, user: "u@x.de", pass: "geheim", requireTls: false });
    assert.equal(c.capabilities.get("SIEVE"), "fileinto vacation include");
    assert.deepEqual(await c.listScripts(), [{ name: "sogo", active: true }]);
    assert.equal(await c.getScript("sogo"), 'require "fileinto";\r\nfileinto "Ä";\r\n');
    assert.equal(await c.getScript("fehlt"), undefined);
    const text = '# Grüße "zitiert"\r\nrequire "vacation";\r\n';
    assert.deepEqual(await c.putScript("neu", text), { warnings: "line 2: Warnung" });
    assert.equal(scripts.get("neu"), text);
    await assert.rejects(c.putScript("neu", "kaputt;"), (e: unknown) => e instanceof SieveError && e.kind === "NO" && /unknown command/.test(e.message));
    assert.deepEqual(await c.checkScript("kaputt"), { ok: false, message: "Syntaxfehler" });
    assert.deepEqual(await c.checkScript("keep;"), { ok: true, message: undefined });
    await c.setActive("neu");
    assert.equal(active, "neu");
    assert.equal(await c.haveSpace("neu", 100), true);
    assert.equal(await c.haveSpace("neu", 99999999), false);
    await c.deleteScript("sogo");
    // parallel abgesetzte Befehle laufen nacheinander
    const [a, b] = await Promise.all([c.getScript("neu"), c.listScripts()]);
    assert.equal(a, text);
    assert.equal(b.length, 1);
    await c.logout();
    assert.ok(seen.some((l) => l.startsWith('PUTSCRIPT "neu" <# Grüße')));
    // Zeitlimit: Server antwortet nicht mehr
    const d = await ManageSieve.connect({ host: "127.0.0.1", port, user: "u@x.de", pass: "geheim", requireTls: false, timeoutMs: 200 });
    silent = true;
    await assert.rejects(d.listScripts(), (e: unknown) => e instanceof SieveError && e.kind === "timeout");
    await assert.rejects(d.listScripts(), (e: unknown) => e instanceof SieveError);
  } finally {
    server.close();
  }
});

// Mehrsprachigkeit: Kataloge vollständig und ohne verwaiste Schlüssel, Sprachwahl nach Accept-Language (q-Werte,
// Rückfall Englisch), Meldungen im Fehlerformat und in $batch, englische OpenAPI, Betreff-Präfixe je Sprache.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
const i18n = await import("../i18n/index.js");
const { buildApp } = await import("../app.js");
const { setAuthOverride } = await import("../auth.js");
const { GraphError, NotFound } = await import("../errors.js");
const { replySubject } = await import("../mail/compose.js");

// Quelltexte (Tests laufen aus dist/test; src liegt daneben)
const SRC = fileURLToPath(new URL("../../src/", import.meta.url));
function quellen(dir = SRC): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) {
      if (!/^(test|test-real|i18n)$/.test(n)) out.push(...quellen(p));
    } else if (n.endsWith(".ts")) out.push(readFileSync(p, "utf8"));
  }
  return out;
}
const platzhalter = (s: string) => new Set([...s.matchAll(/\{(\w+)\}/g)].map((x) => x[1]));

test("Kataloge: jede Sprache hat genau die Schlüssel des englischen, Platzhalter nur aus dem englischen Text", () => {
  const en = i18n.katalog("en")!;
  assert.ok(Object.keys(en).length > 100);
  assert.ok(i18n.sprachen().includes("de"));
  for (const s of i18n.sprachen()) {
    const k = i18n.katalog(s)!;
    if (s.includes("-")) {
      // regionale Kataloge (de-AT …) dürfen einzelne Schlüssel überschreiben, aber keine neuen erfinden
      for (const key of Object.keys(k)) assert.ok(key in en, `${s}: unbekannter Schlüssel ${key}`);
    } else {
      assert.deepEqual(Object.keys(k).sort(), Object.keys(en).sort(), `Katalog ${s} weicht ab`);
    }
    for (const [key, v] of Object.entries(k)) {
      assert.ok(v.trim(), `${s}: ${key} ist leer`);
      const erlaubt = platzhalter(en[key]);
      for (const p of platzhalter(v)) assert.ok(erlaubt.has(p), `${s}: ${key} nutzt {${p}}, das der englische Text nicht kennt`);
    }
  }
});

test("Kataloge: jeder verwendete Schlüssel existiert, keiner ist verwaist", () => {
  const src = quellen().join("\n");
  const en = i18n.katalog("en")!;
  // verwendet: erster Zeichenketten-Parameter der Meldungs-Helfer, Schlüssel-Parameter von GraphError und text()
  const muster = [
    /\b(?:BadRequest|NotFound|Forbidden|Unauthorized|Bad|Denied|NotImplemented|meldung)\(\s*"([^"]+)"/g,
    /\bGraphError\(\s*[^,()]+,\s*"[^"]*",\s*"([^"]+)"/g,
    /\btext\(\s*[^,()]+,\s*"([^"]+)"/g,
  ];
  const benutzt = new Set<string>();
  for (const re of muster) for (const x of src.matchAll(re)) benutzt.add(x[1]);
  assert.ok(benutzt.size > 100, `nur ${benutzt.size} Schlüssel gefunden – Muster prüfen`);
  for (const k of benutzt) assert.ok(k in en, `Schlüssel ${k} fehlt in en.json`);
  for (const k of Object.keys(en)) assert.ok(src.includes(`"${k}"`), `Schlüssel ${k} wird nirgends verwendet (verwaist)`);
});

test("Sprachwahl: Accept-Language mit q-Werten, Regionen, * und Rückfall Englisch", () => {
  const w = i18n.waehleSprache;
  assert.equal(w(undefined), "en");
  assert.equal(w(""), "en");
  assert.equal(w("de"), "de");
  assert.equal(w("de-DE"), "de");
  assert.equal(w("DE-at"), "de");
  assert.equal(w("fr-FR, fr;q=0.9"), "en", "ohne Katalog: Englisch");
  assert.equal(w("fr-FR,fr;q=0.9,de;q=0.8,en;q=0.7"), "de", "erste verfügbare Sprache nach q");
  assert.equal(w("de;q=0.5, en;q=0.9"), "en");
  assert.equal(w("en;q=0.5, de"), "de", "ohne q gilt 1");
  assert.equal(w("de;q=0, en-US"), "en", "q=0 heisst nicht gewünscht");
  assert.equal(w("*"), "en");
  assert.equal(w(["fr", "de-CH"]), "de");
  assert.equal(i18n.gewuenschtesLocale("fr, en-GB;q=0.8"), "en-GB");
  assert.equal(i18n.gewuenschtesLocale("de"), "de-DE");
  assert.equal(i18n.gewuenschtesLocale("en"), "en-US");
  assert.equal(i18n.gewuenschtesLocale("fr"), undefined);
  assert.equal(i18n.sprachName("de-DE"), "Deutsch (Deutschland)");
  assert.equal(i18n.sprachName("en-US"), "English (United States)");
});

test("Meldungen: Parameter, verschachtelte Meldungen, unbekannte Sprache fällt auf Englisch", () => {
  assert.equal(i18n.text("en", "request.missing", { name: "start" }), "start is missing.");
  assert.equal(i18n.text("de-DE", "request.missing", { name: "start" }), "start fehlt.");
  assert.equal(i18n.text("fr", "request.missing", { name: "start" }), "start is missing.");
  const grund = i18n.meldung("conflict.alias", { address: "a@b.de" });
  assert.equal(i18n.text("de", "directory.sharedMailboxAddressTaken", { reason: grund }), "Die Adresse des Funktionspostfachs ist nicht frei: a@b.de ist als Alias vergeben.");
  assert.equal(i18n.text("en", "directory.sharedMailboxAddressTaken", { reason: grund }), "The address of the shared mailbox is not available: a@b.de is already used as an alias.");
  // Platzhalter ohne Parameter bleiben stehen (z. B. {id} in Pfadangaben)
  assert.match(i18n.text("en", "files.restoreById"), /items\/\{id\}/);
  // GraphError: Code unverändert, message (Server-Log) deutsch, Meldung je Sprache
  const e = NotFound("mail.messageNotFound");
  assert.equal(e.code, "itemNotFound");
  assert.equal(e.message, "Die Nachricht wurde nicht gefunden.");
  assert.equal(e.meldung("en"), "The specified object was not found in the store.");
  assert.ok(e instanceof GraphError);
});

test("Fehlerformat: Englisch als Standard, Deutsch per Accept-Language, Codes bleiben", async () => {
  const app = await buildApp();
  const msg = async (headers: Record<string, string>, url = "/v1.0/gibtsnicht") => {
    const r = await app.inject({ method: "GET", url, headers });
    return { status: r.statusCode, ...r.json().error } as { status: number; code: string; message: string };
  };
  assert.deepEqual(await msg({}).then((x) => [x.status, x.code, x.message]), [404, "itemNotFound", "The resource could not be found."]);
  assert.equal((await msg({ "accept-language": "de-DE,de;q=0.9,en;q=0.8" })).message, "Die Ressource wurde nicht gefunden.");
  assert.equal((await msg({ "accept-language": "fr-FR" })).message, "The resource could not be found.");
  assert.equal((await msg({ "accept-language": "de;q=0.3, en;q=0.7" })).message, "The resource could not be found.");
  const noToken = await msg({}, "/v1.0/me");
  assert.deepEqual([noToken.status, noToken.code, noToken.message], [401, "InvalidAuthenticationToken", "Access token is empty."]);
  assert.equal((await msg({ "accept-language": "de" }, "/v1.0/me")).message, "Das Zugriffstoken fehlt.");
  await app.close();
});

test("$batch: Teilantworten in der Sprache der Teilanfrage, sonst der äusseren Anfrage", async () => {
  const app = await buildApp();
  setAuthOverride(async () => ({ id: "u1", username: "alex", groups: [], scopes: [], token: "t", claims: {} }));
  try {
    const r = await app.inject({
      method: "POST",
      url: "/v1.0/$batch",
      headers: { "accept-language": "de-DE", authorization: "Bearer x" },
      payload: {
        requests: [
          { id: "1", method: "GET", url: "/gibtsnicht" },
          { id: "2", method: "GET", url: "/gibtsnicht", headers: { "Accept-Language": "en-US" } },
          { id: "3", method: "GET", url: "/gibtsnicht", dependsOn: ["1"] },
          { id: "4", method: "GET", url: "/gibtsnicht", dependsOn: ["1"], headers: { "accept-language": "en" } },
        ],
      },
    });
    assert.equal(r.statusCode, 200);
    const by = Object.fromEntries(r.json().responses.map((x: { id: string; status: number; body: { error: { code: string; message: string } } }) => [x.id, x]));
    assert.equal(by["1"].body.error.message, "Die Ressource wurde nicht gefunden.");
    assert.equal(by["2"].body.error.message, "The resource could not be found.");
    assert.deepEqual([by["3"].status, by["3"].body.error.code, by["3"].body.error.message], [424, "failedDependency", "Eine Abhängigkeit ist fehlgeschlagen."]);
    assert.equal(by["4"].body.error.message, "A request this request depends on failed.");
    // Fehler des Batches selbst: Sprache der äusseren Anfrage
    const bad = await app.inject({ method: "POST", url: "/v1.0/$batch", headers: { authorization: "Bearer x" }, payload: { requests: [] } });
    assert.deepEqual([bad.statusCode, bad.json().error.code, bad.json().error.message], [400, "invalidRequest", "The requests array is missing or empty."]);
  } finally {
    setAuthOverride(undefined);
    await app.close();
  }
});

test("OpenAPI: Zusammenfassungen und Tags auf Englisch", async () => {
  const app = await buildApp();
  const doc = (await app.inject({ method: "GET", url: "/openapi.json" })).json() as { info: { description: string }; paths: Record<string, Record<string, { summary?: string; tags?: string[] }>> };
  const deutsch = /[äöüÄÖÜß]|\b(und|oder|der|die|das|eines?|einer|Benutzer|Gruppen?|Ordner|Nachricht|Anhang|Laufwerk|Regel|Abo|anlegen|löschen|lesen|ändern|Kalender|Kontakte|Aufgaben|Dateien|Suche|Allgemein)\b/;
  assert.doesNotMatch(doc.info.description, deutsch);
  const tags = new Set<string>();
  let n = 0;
  for (const [path, ops] of Object.entries(doc.paths))
    for (const [method, op] of Object.entries(ops)) {
      if (op.summary) { n++; assert.doesNotMatch(op.summary, deutsch, `${method} ${path}: ${op.summary}`); }
      for (const t of op.tags ?? []) tags.add(t);
    }
  assert.ok(n > 50, `nur ${n} Zusammenfassungen`);
  for (const t of tags) assert.ok(["General", "Search", "Users", "Groups", "Lifecycle", "Mail", "Calendar", "Contacts", "To Do", "Files", "Change notifications", "Assistant", "Reports", "Service health", "Administration", "Remote sessions", "Tunnel"].includes(t), `Tag ${t}`);
  await app.close();
});

test("Betreff-Präfixe je Sprache wie Outlook (AW:/WG: deutsch, RE:/FW: englisch), fremde Präfixe werden ersetzt", () => {
  assert.equal(replySubject("Termin", "reply", "en-US"), "RE: Termin");
  assert.equal(replySubject("AW: Termin", "replyAll", "en-GB"), "RE: Termin");
  assert.equal(replySubject("Termin", "forward", "en"), "FW: Termin");
  assert.equal(replySubject("WG: Termin", "forward", "en"), "FW: Termin");
  assert.equal(replySubject("Fwd: Termin", "forward", "de-DE"), "WG: Termin");
  assert.equal(replySubject("RE: Termin", "reply", "de-DE"), "AW: Termin");
  assert.equal(replySubject("Termin", "reply", "fr-FR"), "RE: Termin", "ohne Katalog: Englisch");
});

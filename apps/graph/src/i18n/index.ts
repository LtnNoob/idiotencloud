// Mehrsprachigkeit: Meldungen und Texte sind Schlüssel + Parameter, der Wortlaut steht in Katalogen je Sprache
// (i18n/<sprache>.json, flach: { "schluessel": "Text mit {parameter}" }).
// - Englisch ist die Grundsprache (wie Microsoft Graph) und der Rückfall für fehlende Sprachen und Schlüssel.
// - Weitere Sprachen: Katalogdatei neben en.json legen (fr.json, de-AT.json …), der Build kopiert sie mit –
//   ohne Codeänderung. Zusätzlich liest GRAPH_I18N_DIR Kataloge aus einem eigenen Verzeichnis (ohne Neubau);
//   dort ergänzen oder überschreiben sie einzelne Schlüssel.
// - Regionale Kataloge erben: de-AT → de → en.
// Der Prüftest (test/i18n.test.ts) hält alle Kataloge vollständig, ohne verwaiste Schlüssel und mit gleichen Parametern.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
// nur der Typ (Schlüssel des englischen Katalogs); zur Laufzeit liest ladeVerzeichnis() die Dateien
type Englisch = typeof import("./en.json", { with: { type: "json" } });

/** Alle bekannten Schlüssel (aus dem englischen Katalog, damit der Compiler Tippfehler findet). */
export type Schluessel = Extract<keyof Englisch, string>;

/** Eine übersetzbare Meldung; Parameter dürfen selbst Meldungen sein (z. B. ein Grund in einer Meldung). */
export interface Meldung {
  schluessel: Schluessel;
  parameter?: Parameter;
}
export type Wert = string | number | Meldung;
export type Parameter = Record<string, Wert>;

export const meldung = (schluessel: Schluessel, parameter?: Parameter): Meldung => ({ schluessel, parameter });

export const GRUNDSPRACHE = "en";

const kataloge = new Map<string, Record<string, string>>();
const TAG = /^([a-z]{2,3}(?:-[a-z0-9]{2,8})*)\.json$/i;

function ladeVerzeichnis(dir: string, pflicht: boolean) {
  let namen: string[];
  try {
    namen = readdirSync(dir);
  } catch (e) {
    if (pflicht) throw new Error(`Sprachkataloge in ${dir} nicht lesbar: ${(e as Error).message}`, { cause: e });
    return;
  }
  for (const n of namen.sort()) {
    const t = TAG.exec(n);
    if (!t) continue;
    let roh: unknown;
    try {
      roh = JSON.parse(readFileSync(join(dir, n), "utf8"));
    } catch (e) {
      throw new Error(`Sprachkatalog ${join(dir, n)} ist kein gültiges JSON: ${(e as Error).message}`, { cause: e });
    }
    if (!roh || typeof roh !== "object" || Array.isArray(roh)) throw new Error(`Sprachkatalog ${join(dir, n)}: JSON-Objekt erwartet.`);
    const sprache = t[1].toLowerCase();
    const k = kataloge.get(sprache) ?? {};
    for (const [s, v] of Object.entries(roh)) if (typeof v === "string") k[s] = v;
    kataloge.set(sprache, k);
  }
}

ladeVerzeichnis(fileURLToPath(new URL(".", import.meta.url)), true);
if (process.env.GRAPH_I18N_DIR) ladeVerzeichnis(process.env.GRAPH_I18N_DIR, false);
if (!kataloge.has(GRUNDSPRACHE)) throw new Error("Sprachkatalog en.json fehlt (Grundsprache).");

/** Sprach-Tags aller geladenen Kataloge (klein geschrieben). */
export const sprachen = (): string[] => [...kataloge.keys()].sort();

/** Rohkatalog einer Sprache (für den Prüftest). */
export const katalog = (sprache: string): Readonly<Record<string, string>> | undefined => kataloge.get(sprache.toLowerCase());

/** de-AT-x → [de-at-x, de-at, de] */
function vorfahren(tag: string): string[] {
  const teile = tag.toLowerCase().split(/[-_]/).filter(Boolean);
  const out: string[] = [];
  for (let n = teile.length; n > 0; n--) out.push(teile.slice(0, n).join("-"));
  return out;
}

/** Nachschlage-Kette: de-AT → de-at, de, en. */
function kette(sprache: string): string[] {
  const out = vorfahren(sprache);
  if (!out.includes(GRUNDSPRACHE)) out.push(GRUNDSPRACHE);
  return out;
}

/** Bester Katalog für einen Sprach-Tag (de-DE → de) oder undefined. */
const passend = (tag: string): string | undefined => vorfahren(tag).find((t) => kataloge.has(t));

/**
 * Sprache aus Accept-Language (RFC 9110: Liste mit q-Werten, q=0 heisst "nicht gewünscht").
 * Gewählt wird der höchstbewertete Eintrag, für den es einen Katalog gibt; sonst die Grundsprache.
 */
export function waehleSprache(header: string | string[] | undefined, standard = GRUNDSPRACHE): string {
  const w = ersteWahl(header);
  return w?.katalog ?? standard;
}

/**
 * Gebietsschema, das der Aufrufer am liebsten hat und für das es einen Katalog gibt, mit seiner Region
 * (en-GB bleibt en-GB, en wird en-US); undefined, wenn er keine verfügbare Sprache nennt.
 */
export function gewuenschtesLocale(header: string | string[] | undefined): string | undefined {
  const w = ersteWahl(header);
  return w?.katalog ? vollesLocale(w.tag) : undefined;
}

/** Höchstbewerteter Eintrag aus Accept-Language mit Katalog; "*" heisst "egal" (katalog undefined). */
function ersteWahl(header: string | string[] | undefined): { tag: string; katalog?: string } | undefined {
  const roh = Array.isArray(header) ? header.join(",") : header;
  if (!roh) return undefined;
  const wahl = roh
    .split(",")
    .map((teil, i) => {
      const [tag, ...ps] = teil.trim().split(";");
      let q = 1;
      for (const p of ps) {
        const x = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(p);
        if (x) q = Number(x[1]);
      }
      return { tag: tag.trim().toLowerCase(), q: Number.isFinite(q) ? Math.min(q, 1) : 0, i };
    })
    .filter((x) => x.tag && x.q > 0)
    .sort((a, b) => b.q - a.q || a.i - b.i);
  for (const w of wahl) {
    if (w.tag === "*") return { tag: w.tag };
    const katalog = passend(w.tag);
    if (katalog) return { tag: w.tag, katalog };
  }
  return undefined;
}

function nachschlagen(sprache: string, schluessel: string): string | undefined {
  for (const s of kette(sprache)) {
    const v = kataloge.get(s)?.[schluessel];
    if (v !== undefined) return v;
  }
  return undefined;
}

/** Text eines Schlüssels in einer Sprache; {name} wird durch den Parameter ersetzt (Meldungen rekursiv). */
export function text(sprache: string, schluessel: Schluessel, parameter: Parameter = {}): string {
  const roh = nachschlagen(sprache, schluessel) ?? schluessel;
  return roh.replace(/\{(\w+)\}/g, (alles, name: string) => {
    const v = parameter[name];
    if (v === undefined) return alles;
    return typeof v === "object" ? text(sprache, v.schluessel, v.parameter) : String(v);
  });
}

/** Alle Übersetzungen eines Schlüssels (z. B. um Betreff-Präfixe jeder Sprache zu erkennen). */
export function alleTexte(schluessel: Schluessel): string[] {
  const out = new Set<string>();
  for (const k of kataloge.values()) if (k[schluessel] !== undefined) out.add(k[schluessel]);
  return [...out];
}

/** Vollständiges Gebietsschema wie bei Exchange (de → de-DE, en → en-US); ungültige Tags → undefined. */
export function vollesLocale(tag: string): string | undefined {
  try {
    const l = new Intl.Locale(tag.replace(/_/g, "-"));
    const region = l.region ?? l.maximize().region;
    return region ? `${l.language}-${region}` : l.language;
  } catch {
    return undefined;
  }
}

/** Anzeigename eines Gebietsschemas in seiner eigenen Sprache wie Exchange ("Deutsch (Deutschland)", "English (United States)"). */
export function sprachName(locale: string): string {
  try {
    return new Intl.DisplayNames([locale], { type: "language", languageDisplay: "standard" }).of(locale) ?? locale;
  } catch {
    return locale;
  }
}

// Namensregel für persönliche Postfächer (Betreiber-Regel, verbindlich):
//   vorname.nachname@<domäne>; gibt es nur einen Namen, dann name@<domäne>.
//   Umlaute, ß und Akzente werden sinnvoll umgeschrieben (ä→ae, ß→ss, é→e …).
//   Kollisionen werden erkannt und gemeldet, nie still durchnummeriert.
// Alles, was nicht so heißt, ist ein Funktionspostfach (Rollen-Gruppen GG-FP-<lokalteil>).
import { meldung, text, type Meldung } from "../i18n/index.js";

/** Buchstaben, die nicht durch bloßes Entfernen des Akzents entstehen (nach Kleinschreibung). */
const UMSCHRIFT: Record<string, string> = {
  "ä": "ae", "ö": "oe", "ü": "ue", "ß": "ss",
  "æ": "ae", "œ": "oe", "ø": "oe", "å": "aa",
  "þ": "th", "ð": "d", "đ": "d", "ł": "l", "ħ": "h", "ı": "i", "ŀ": "l", "ŋ": "ng", "ſ": "s", "ĸ": "k",
};

/** Kleinschreiben und umschreiben; verbleibende Akzente (é, ñ, č …) fallen weg. */
export function transliterate(s: string): string {
  let out = "";
  for (const ch of s.toLowerCase()) out += UMSCHRIFT[ch] ?? ch;
  return out.normalize("NFD").replace(/[̀-ͯ]/g, "");
}

/** Fehlschlag: grund (deutsch, für Pläne und Logs) und dieselbe Aussage als übersetzbare Meldung (für die API). */
export type Fehlschlag = { ok: false; grund: string; meldung: Meldung };
const fehlschlag = (meldung: Meldung): Fehlschlag => ({ ok: false, grund: text("de", meldung.schluessel, meldung.parameter), meldung });

export type NamePart = { ok: true; value: string } | Fehlschlag;

/**
 * Ein Namensteil als Adressbaustein: Leerzeichen/Punkte/Unterstriche werden zu Bindestrichen
 * ("Anna Maria" → anna-maria, "von der Heide" → von-der-heide), Bindestrich-Namen bleiben,
 * Apostrophe fallen weg (O'Brien → obrien). Schriftzeichen ohne sinnvolle Umschrift werden gemeldet.
 */
export function namePart(s?: string | null): NamePart {
  if (!s || !s.trim()) return { ok: true, value: "" };
  let t = transliterate(s.trim());
  t = t.replace(/['’‘`´ʼ]/g, "");
  t = t.replace(/[\s_.]+/g, "-");
  const fremd = [...t].filter((c) => /\p{L}/u.test(c) && !/[a-z]/.test(c));
  if (fremd.length) return fehlschlag(meldung("naming.untransliterable", { name: s, chars: [...new Set(fremd)].join("") }));
  t = t.replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return { ok: true, value: t };
}

export type AddressResult = { ok: true; localPart: string; address: string } | Fehlschlag;

/** Persönliche Adresse aus Vor- und Nachname (AD givenName/sn). */
export function personalAddress(givenName: string | null | undefined, surname: string | null | undefined, domain: string): AddressResult {
  const g = namePart(givenName);
  if (!g.ok) return g;
  const s = namePart(surname);
  if (!s.ok) return s;
  const lp = g.value && s.value ? `${g.value}.${s.value}` : g.value || s.value;
  if (!lp) return fehlschlag(meldung("naming.noName"));
  if (lp.length > 64) return fehlschlag(meldung("naming.localPartTooLong", { localPart: lp }));
  return { ok: true, localPart: lp, address: `${lp}@${domain.toLowerCase()}` };
}

/** Gleiche Adresse für mehrere Konten? Liefert je Adresse die betroffenen Schlüssel (nur echte Kollisionen). */
export function collisions<K>(entries: { key: K; address: string }[]): Map<string, K[]> {
  const by = new Map<string, K[]>();
  for (const e of entries) {
    const a = e.address.toLowerCase();
    by.set(a, [...(by.get(a) ?? []), e.key]);
  }
  for (const [a, ks] of by) if (ks.length < 2) by.delete(a);
  return by;
}

/** Lokalteil einer Rollen-Gruppe GG-FP-<lokalteil>; undefined, wenn die Gruppe keine Rolle ist. */
export function roleLocalPart(cn: string): string | undefined {
  const m = /^GG-FP-(.+)$/i.exec(cn.trim());
  return m ? m[1].toLowerCase() : undefined;
}

export const ROLE_PREFIX = "GG-FP-";

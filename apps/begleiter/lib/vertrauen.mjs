// Vertraute Browser und Prüfung ihrer Unterschriften (Ende-zu-Ende-Bestätigung, siehe signatur.mjs).
// Der Begleiter führt einen Befehl, der etwas auslöst oder erlaubt, nur aus, wenn ein Browser ihn unterschrieben hat,
// dessen öffentlichen Schlüssel der Mensch an DIESEM Rechner eingetragen hat (koppeln --schluessel, schluessel
// hinzufuegen) oder den ein schon vertrauter Browser mit seiner Unterschrift freigegeben hat. Die Graph reicht
// Unterschriften nur durch; ohne den privaten Schlüssel im Browser kann sie keinen Befehl bilden.
// Geprüft wird: Schlüssel vertraut, Zeitstempel im Fenster und nach dem Start des Begleiters, Unterschrift über die
// aus dem angekommenen Befehl abgeleiteten Felder, Zufallswert noch nicht gesehen (Wiederholungsschutz).
import { existsSync, statSync } from "node:fs";
import { befehlFelder, fingerabdruck, pruefe, schluesselKennung, signaturForm, signierText } from "./signatur.mjs";
import { ladeKonfig, speichereKonfig } from "./konfig.mjs";

export const MAX_SCHLUESSEL = 20;
/** Höchstzahl gemerkter Zufallswerte (nur gültig unterschriebene Befehle belegen einen Platz) */
const MAX_NONCES = 20_000;

const sauber = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max) : "");

/** Eintrag für "schluessel" in der Konfiguration; wirft bei einem ungültigen Schlüssel */
export async function schluesselEintrag(schluessel, name) {
  const kennung = await schluesselKennung(schluessel);
  return { kennung, schluessel, name: sauber(name, 60) || "Browser", seit: new Date().toISOString() };
}

const gueltig = (e) => e && typeof e === "object" && typeof e.kennung === "string" && typeof e.schluessel === "string";

/**
 * Schlüssel in der Konfigurationsdatei eintragen (Befehlszeile). Liefert { eintrag, neu }.
 * Ein schon eingetragener Schlüssel bleibt, nur der Name wird übernommen.
 */
export async function trageEin(pfad, schluessel, name) {
  const eintrag = await schluesselEintrag(schluessel, name);
  const k = ladeKonfig(pfad);
  const liste = (Array.isArray(k.schluessel) ? k.schluessel : []).filter(gueltig);
  const alt = liste.find((e) => e.kennung === eintrag.kennung);
  if (alt) { if (name) alt.name = eintrag.name; } else {
    if (liste.length >= MAX_SCHLUESSEL) throw new Error(`höchstens ${MAX_SCHLUESSEL} Schlüssel; erst einen entfernen (schluessel liste / schluessel entfernen)`);
    liste.push(eintrag);
  }
  speichereKonfig(pfad, { ...k, schluessel: liste });
  return { eintrag: alt ?? eintrag, neu: !alt };
}

/** Schlüssel aus der Datei nehmen: nach Kennung, Fingerabdruck oder eindeutigem Anfang davon. Liefert den Eintrag oder undefined. */
export function nimmHeraus(pfad, wer) {
  const k = ladeKonfig(pfad);
  const liste = (Array.isArray(k.schluessel) ? k.schluessel : []).filter(gueltig);
  const w = String(wer ?? "").trim();
  const treffer = liste.filter((e) => w && (e.kennung === w || fingerabdruck(e.kennung).startsWith(w.toUpperCase()) || e.kennung.startsWith(w)));
  if (treffer.length !== 1) return undefined;
  speichereKonfig(pfad, { ...k, schluessel: liste.filter((e) => e !== treffer[0]) });
  return treffer[0];
}

export class Vertrauen {
  /** k = Konfiguration des Begleiters (wird bei Änderungen der Datei aufgefrischt), pfad = ihre Datei */
  constructor(k, { pfad, jetzt = () => Date.now() } = {}) {
    this.k = k;
    this.pfad = pfad;
    this.jetzt = jetzt;
    this.start = jetzt();
    this.nonces = new Map(); // Zufallswert -> bis wann er noch gelten könnte (ms)
    this.mtime = undefined;
    /** Geräte-ID aus der Begrüssung der Graph – nur Ersatz, falls die Konfiguration keine hat */
    this.helloId = undefined;
  }

  /** Schlüssel und Schalter neu aus der Datei lesen, wenn sie sich geändert hat (z. B. `schluessel hinzufuegen` am Rechner, ohne Neustart) */
  frisch() {
    if (!this.pfad || !existsSync(this.pfad)) return;
    let m;
    try { m = statSync(this.pfad).mtimeMs; } catch { return; }
    if (m === this.mtime) return;
    try {
      const neu = ladeKonfig(this.pfad);
      this.k.schluessel = neu.schluessel;
      this.k.signaturPflicht = neu.signaturPflicht;
      this.k.signaturFensterSekunden = neu.signaturFensterSekunden;
      this.mtime = m;
    } catch { /* halb geschriebene Datei: beim nächsten Mal */ }
  }

  get pflicht() { return this.k.signaturPflicht !== false; }
  get geraet() { return typeof this.k.geraetId === "string" && this.k.geraetId ? this.k.geraetId : this.helloId ?? ""; }
  get fensterMs() { const s = Number(this.k.signaturFensterSekunden); return (Number.isFinite(s) && s >= 10 ? Math.min(s, 3600) : 300) * 1000; }
  liste() { return (Array.isArray(this.k.schluessel) ? this.k.schluessel : []).filter(gueltig); }

  /** Zufallswert merken; false = schon gesehen (oder der Speicher ist voll) */
  merke(nonce, ts) {
    const jetzt = this.jetzt();
    if (this.nonces.size >= 1000) for (const [n, bis] of this.nonces) if (bis < jetzt) this.nonces.delete(n);
    if (this.nonces.has(nonce) || this.nonces.size >= MAX_NONCES) return false;
    this.nonces.set(nonce, ts + this.fensterMs);
    return true;
  }

  /**
   * Unterschrift eines Befehls prüfen. Liefert { ok: true, kid? } oder { ok: false, code, detail }.
   * immer = true: auch bei abgeschalteter Signaturpflicht prüfen (Schlüssel hinzufügen/entfernen über den Kanal).
   */
  async pruefe(op, c, zusatz = {}, { immer = false } = {}) {
    this.frisch();
    if (!this.pflicht && !immer) return { ok: true };
    const nein = (code, detail) => ({ ok: false, code, detail });
    const keys = this.liste();
    if (!keys.length) return nein("signatureNoKeys");
    const s = c?.sig;
    if (!signaturForm(s)) return nein("signatureRequired");
    const e = keys.find((x) => x.kennung === s.kid);
    if (!e) return nein("signatureKeyUnknown", { schluessel: fingerabdruckOder(s.kid) });
    const jetzt = this.jetzt();
    const diff = Math.round((jetzt - s.ts) / 1000);
    // Fenster: Uhren von Browser und Rechner dürfen nur so weit auseinander liegen. Zusätzlich nichts, was vor dem
    // Start des Begleiters unterschrieben wurde – das Gedächtnis der Zufallswerte beginnt erst dort.
    if (Math.abs(jetzt - s.ts) > this.fensterMs) return nein("signatureExpired", { abweichungSekunden: diff, fensterSekunden: this.fensterMs / 1000 });
    if (s.ts < this.start) return nein("signatureExpired", { abweichungSekunden: diff, grund: "vor dem Start des Begleiters unterschrieben" });
    let t;
    try {
      t = signierText({ dev: this.geraet, kid: s.kid, nonce: s.nonce, op, ts: s.ts, f: await befehlFelder(op, c, zusatz) });
    } catch { return nein("signatureInvalid"); }
    if (!(await pruefe(e.schluessel, t, s.sig))) return nein("signatureInvalid", { schluessel: fingerabdruck(e.kennung) });
    if (!this.merke(s.nonce, s.ts)) return nein("signatureReplay", { schluessel: fingerabdruck(e.kennung) });
    return { ok: true, kid: e.kennung };
  }

  /** speichern: die Datei frisch lesen (andere Felder nicht überschreiben), nur "schluessel" ersetzen */
  schreibe(liste) {
    this.k.schluessel = liste;
    if (!this.pfad || !existsSync(this.pfad)) return;
    speichereKonfig(this.pfad, { ...ladeKonfig(this.pfad), schluessel: liste });
    try { this.mtime = statSync(this.pfad).mtimeMs; } catch { this.mtime = undefined; }
  }

  /** Schlüssel eintragen (nach geprüfter Unterschrift eines vertrauten Browsers). Wirft "keyInvalid" / "tooManyKeys". */
  async hinzufuegen(schluessel, name) {
    let eintrag;
    try { eintrag = await schluesselEintrag(schluessel, name); } catch { throw new Error("keyInvalid"); }
    this.frisch();
    const liste = this.liste();
    const alt = liste.find((e) => e.kennung === eintrag.kennung);
    if (alt) return alt;
    if (liste.length >= MAX_SCHLUESSEL) throw new Error("tooManyKeys");
    this.schreibe([...liste, eintrag]);
    return eintrag;
  }

  /** Schlüssel entfernen; liefert den Eintrag oder undefined */
  entfernen(kennung) {
    this.frisch();
    const liste = this.liste();
    const e = liste.find((x) => x.kennung === kennung);
    if (!e) return undefined;
    this.schreibe(liste.filter((x) => x !== e));
    return e;
  }
}

const fingerabdruckOder = (kid) => { try { return fingerabdruck(kid); } catch { return "?"; } };

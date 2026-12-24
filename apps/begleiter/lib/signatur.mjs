// Ende-zu-Ende-Bestätigung für "Meine Sitzungen": was der Browser unterschreibt und was der Begleiter prüft.
// GEMEINSAME DATEI – sie liegt wortgleich zweimal im Repo:
//   apps/begleiter/lib/signatur.mjs            (Begleiter, Node >= 20)
//   apps/web/components/sitzungen/signatur.mjs (Oberfläche, Browser)
// Änderungen immer in beiden; apps/begleiter/test/signatur.test.mjs prüft die Gleichheit und lässt dieselben
// Testvektoren (test/signatur-vektoren.json) gegen beide Kopien laufen.
// Nur WebCrypto (globalThis.crypto.subtle), keine Node- und keine Browser-APIs darüber hinaus.
//
// Unterschrieben wird ein Text: PRAEFIX + "\n" + kanonisches JSON aus
//   { dev: Geräte-ID, f: Felder des Befehls, kid: Kennung des Schlüssels, nonce, op: Befehlsart, ts: Zeit in ms, v: 1 }.
// Die Felder (befehlFelder) leitet JEDE Seite selbst aus dem Befehl ab, den sie schickt bzw. ausführen würde – der
// Begleiter also aus dem, was tatsächlich bei ihm ankam. Ändert die Graph unterwegs ein Feld, passt die Unterschrift
// nicht mehr. Grosse Inhalte (Nachricht, Bilder) gehen als SHA-256 ein.
// Schlüssel: ECDSA P-256, öffentlich im Rohformat (65 Bytes, base64url); Unterschrift im Format r||s (64 Bytes).

const enc = new TextEncoder();
const subtle = () => globalThis.crypto.subtle;

export const PRAEFIX = "idiotencloud-fern-v1";
/** Befehlsarten, die eine Unterschrift brauchen (alles, was auf dem Rechner etwas auslöst oder erlaubt) */
export const SIGNIERTE_OPS = ["start", "rename", "permission", "cancel", "keyAdd", "keyRemove"];

export function b64u(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function vonB64u(s) {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) throw new Error("kein base64url");
  const t = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(t.length);
  for (let i = 0; i < t.length; i++) out[i] = t.charCodeAt(i);
  return out;
}

/**
 * Kanonisches JSON: Schlüssel sortiert (Code-Einheiten), keine Leerzeichen, undefined entfällt (in Listen null),
 * Zahlen nur als ganze Zahlen. Gleiche Werte ergeben auf beiden Seiten dieselbe Zeichenkette.
 */
export function kanon(v) {
  if (v === null) return "null";
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error("kanon: nur ganze Zahlen");
    return String(v);
  }
  if (Array.isArray(v)) return `[${v.map((x) => kanon(x === undefined ? null : x)).join(",")}]`;
  if (typeof v === "object") {
    const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${kanon(v[k])}`).join(",")}}`;
  }
  throw new Error("kanon: Typ nicht erlaubt");
}

/** SHA-256 (base64url) über Text (UTF-8) oder Bytes */
export async function sha256(eingabe) {
  const bytes = typeof eingabe === "string" ? enc.encode(eingabe) : eingabe;
  return b64u(new Uint8Array(await subtle().digest("SHA-256", bytes)));
}

/** Öffentlicher Schlüssel im Rohformat: 65 Bytes, unkomprimierter Punkt (0x04 …) */
export function schluesselBytes(schluessel) {
  const b = vonB64u(schluessel);
  if (b.length !== 65 || b[0] !== 4) throw new Error("kein öffentlicher P-256-Schlüssel im Rohformat");
  return b;
}

/** Kennung eines Schlüssels: SHA-256 über den öffentlichen Schlüssel im Rohformat (base64url, 43 Zeichen) */
export async function schluesselKennung(schluessel) {
  return sha256(schluesselBytes(schluessel));
}

const BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Fingerabdruck für Menschen: die ersten 100 Bit der Kennung als 4×5 Zeichen (Crockford-Base32), "ABCDE-FGHJK-MNPQR-STVWX" */
export function fingerabdruck(kennung) {
  const b = vonB64u(kennung);
  let bits = "";
  for (let i = 0; i < 13; i++) bits += (b[i] ?? 0).toString(2).padStart(8, "0");
  let out = "";
  for (let i = 0; i < 20; i++) {
    out += BASE32[parseInt(bits.slice(i * 5, i * 5 + 5), 2)];
    if (i % 5 === 4 && i < 19) out += "-";
  }
  return out;
}

const FRAGE_FELDER = ["id", "tool", "input", "toolUseId", "rule", "questions", "plan"];
/**
 * Hash einer Freigabe-Frage: genau das, was der Begleiter der Oberfläche schickt und sie dem Menschen zeigt (ID,
 * Werkzeug, Eingabe, Regel für "immer erlauben", Rückfragen, Plan). Der Browser rechnet ihn aus dem ANGEZEIGTEN, der
 * Begleiter aus dem GESCHICKTEN – zeigt die Graph dem Menschen etwas anderes, passt die Antwort nicht zur Frage.
 */
export async function frageHash(daten) {
  const o = {};
  for (const k of FRAGE_FELDER) if (daten?.[k] !== undefined && daten[k] !== null) o[k] = daten[k];
  return sha256(kanon(o));
}

const text = (v) => (typeof v === "string" ? v : "");
const oderNull = (v) => (typeof v === "string" && v ? v : null);
const klein = (v) => (typeof v === "string" && v ? v.toLowerCase() : null);

/**
 * Sicherheitsrelevante Felder eines Befehls. c = der Befehl, wie er über den Kanal geht (Oberfläche: wie sie ihn
 * schickt; Begleiter: wie er ankam); zusatz.frage = Hash der Freigabe-Frage (frageHash), den jede Seite selbst rechnet.
 */
export async function befehlFelder(op, c, zusatz = {}) {
  switch (op) {
    case "start": {
      const images = [];
      for (const b of Array.isArray(c.images) ? c.images : []) images.push(await sha256(`${text(b?.mediaType)}\n${text(b?.data)}`));
      return {
        projectId: text(c.projectId), sessionId: klein(c.sessionId), text: await sha256(text(c.text)),
        permissionMode: oderNull(c.permissionMode) ?? "default", model: oderNull(c.model), effort: oderNull(c.effort), images,
      };
    }
    case "rename":
      return { projectId: text(c.projectId), sessionId: klein(c.sessionId), title: text(c.title) };
    case "permission":
      return {
        runId: text(c.runId), permissionId: text(c.permissionId), decision: text(c.decision),
        answers: c.answers && typeof c.answers === "object" && !Array.isArray(c.answers) ? c.answers : null,
        message: oderNull(c.message), frage: text(zusatz.frage),
      };
    case "cancel":
      return { runId: text(c.runId) };
    case "keyAdd":
      return { key: text(c.key), name: text(c.name) };
    case "keyRemove":
      return { kid: text(c.kid) };
    default:
      throw new Error(`unbekannte Befehlsart: ${op}`);
  }
}

/** Der Text, der unterschrieben wird */
export function signierText({ dev, kid, nonce, op, ts, f }) {
  return `${PRAEFIX}\n${kanon({ dev, f, kid, nonce, op, ts, v: 1 })}`;
}

const KID = /^[A-Za-z0-9_-]{43}$/;
const NONCE = /^[A-Za-z0-9_-]{16,64}$/;
const SIG = /^[A-Za-z0-9_-]{86}$/;
/** Hat s die Form einer Unterschrift { kid, ts, nonce, sig }? (sagt nichts über ihre Gültigkeit) */
export function signaturForm(s) {
  return !!s && typeof s === "object" && typeof s.kid === "string" && KID.test(s.kid) && Number.isSafeInteger(s.ts) && s.ts > 0
    && typeof s.nonce === "string" && NONCE.test(s.nonce) && typeof s.sig === "string" && SIG.test(s.sig);
}

const ALG = { name: "ECDSA", namedCurve: "P-256" };
const SIGN = { name: "ECDSA", hash: "SHA-256" };

/** Unterschreiben (Oberfläche, Tests): liefert { kid, ts, nonce, sig } zum Mitschicken */
export async function signiere(privaterSchluessel, { dev, kid, op, f, ts = Date.now(), nonce }) {
  const n = nonce ?? b64u(globalThis.crypto.getRandomValues(new Uint8Array(16)));
  const sig = await subtle().sign(SIGN, privaterSchluessel, enc.encode(signierText({ dev, kid, nonce: n, op, ts, f })));
  return { kid, ts, nonce: n, sig: b64u(new Uint8Array(sig)) };
}

/** Unterschrift prüfen (Begleiter): öffentlicher Schlüssel im Rohformat (base64url); false bei jedem Fehler */
export async function pruefe(schluessel, signierterText, sig) {
  try {
    const key = await subtle().importKey("raw", schluesselBytes(schluessel), ALG, false, ["verify"]);
    return await subtle().verify(SIGN, key, vonB64u(sig), enc.encode(signierterText));
  } catch {
    return false;
  }
}

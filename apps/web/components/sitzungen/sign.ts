"use client";
// Ende-zu-Ende-Bestätigung für Meine Sitzungen: der Schlüssel dieses Browsers.
// ECDSA P-256 über WebCrypto, der private Teil ist NICHT exportierbar und liegt nur in der IndexedDB dieses Browsers
// (je Browser-Profil; privater Modus oder gelöschte Website-Daten = neuer Schlüssel = neue Bestätigung am Rechner).
// Jeder Befehl, der auf dem Rechner etwas auslöst oder erlaubt, wird damit unterschrieben (signatur.mjs – dieselbe
// Datei wie im Begleiter). Die Graph reicht die Unterschrift nur durch; der Begleiter prüft sie gegen die Schlüssel,
// die der Mensch dort eingetragen hat.
// Grenze: der Schlüssel schützt gegen eine übernommene Graph, nicht gegen fremden Code in dieser Seite (XSS) – der
// könnte ihn zwar nicht auslesen, aber benutzen.
import { useEffect, useState } from "react";
import { b64u, befehlFelder, fingerabdruck, schluesselKennung, signiere, type Signatur } from "./signatur.mjs";

const DB = "ic-sitzungen";
const STORE = "schluessel";
const ID = "browser";

export interface BrowserKey {
  /** Kennung: SHA-256 über den öffentlichen Schlüssel (base64url) */
  kid: string;
  /** öffentlicher Schlüssel im Rohformat (base64url) – der geht per Zwischenablage zum Rechner */
  publicKey: string;
  /** 4×5 Zeichen zum Vergleichen */
  fingerprint: string;
  /** Befehl für einen Rechner unterschreiben; c = die Felder, wie sie über den Kanal gehen (siehe befehlFelder) */
  sign(deviceId: string, op: string, c: Record<string, unknown>, zusatz?: { frage?: string }): Promise<Signatur>;
}

function open(): Promise<IDBDatabase> {
  return new Promise((ok, fail) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore(STORE); };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });
}

const complete = (p: unknown): p is CryptoKeyPair => !!p && typeof p === "object" && "privateKey" in p && "publicKey" in p;

async function loadOrCreate(): Promise<CryptoKeyPair> {
  const db = await open();
  try {
    const alt = await new Promise<unknown>((ok, fail) => {
      const q = db.transaction(STORE, "readonly").objectStore(STORE).get(ID);
      q.onsuccess = () => ok(q.result);
      q.onerror = () => fail(q.error);
    });
    if (complete(alt)) return alt;
    const neu = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
    // zwei Tabs zugleich: wer zuerst schreibt, gewinnt – der andere übernimmt dessen Schlüssel
    return await new Promise<CryptoKeyPair>((ok, fail) => {
      const tx = db.transaction(STORE, "readwrite");
      const st = tx.objectStore(STORE);
      let out: CryptoKeyPair = neu;
      const q = st.get(ID);
      q.onsuccess = () => { if (complete(q.result)) out = q.result; else st.put(neu, ID); };
      tx.oncomplete = () => ok(out);
      tx.onerror = () => fail(tx.error);
      tx.onabort = () => fail(tx.error);
    });
  } finally { db.close(); }
}

let cached: Promise<BrowserKey> | undefined;

/** Schlüssel dieses Browsers; beim ersten Aufruf erzeugt. Wirft, wenn der Browser das nicht kann (kein https, IndexedDB gesperrt). */
export function browserKey(): Promise<BrowserKey> {
  cached ??= (async (): Promise<BrowserKey> => {
    if (typeof indexedDB === "undefined" || !globalThis.crypto?.subtle) throw new Error("unsupported");
    const pair = await loadOrCreate();
    const publicKey = b64u(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
    const kid = await schluesselKennung(publicKey);
    // der Browser soll die Daten dieser Seite nicht von sich aus verwerfen (ohne Zusage bleibt es beim Versuch)
    void navigator.storage?.persist?.().catch(() => undefined);
    return {
      kid, publicKey, fingerprint: fingerabdruck(kid),
      sign: async (deviceId, op, c, zusatz) => signiere(pair.privateKey, { dev: deviceId, kid, op, f: await befehlFelder(op, c, zusatz) }),
    };
  })().catch((e) => { cached = undefined; throw e; });
  return cached;
}

/** Kurzer Name dieses Browsers für die Liste am Rechner, ohne Leerzeichen (steht in einem Befehl zum Kopieren): "Chrome-Android" */
export function browserName(): string {
  const ua = navigator.userAgent;
  const b = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\/|FxiOS\//.test(ua) ? "Firefox" : /Chrome\/|CriOS\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "";
  let app = false;
  try { app = window.matchMedia("(display-mode: standalone)").matches; } catch { /* ohne matchMedia */ }
  return [b, os, app ? "App" : ""].filter(Boolean).join("-");
}

/** Fingerabdruck eines fremden Schlüssels – aus dem Schlüssel selbst gerechnet, nie aus einer mitgelieferten Kennung */
export async function fingerprintOf(publicKey: string): Promise<{ kid: string; fingerprint: string }> {
  const kid = await schluesselKennung(publicKey);
  return { kid, fingerprint: fingerabdruck(kid) };
}

export const fingerprintOfKid = (kid: string): string => { try { return fingerabdruck(kid); } catch { return "?"; } };

export function useBrowserKey(): { key: BrowserKey | undefined; unsupported: boolean } {
  const [key, setKey] = useState<BrowserKey | undefined>(undefined);
  const [unsupported, setUnsupported] = useState(false);
  useEffect(() => {
    let alive = true;
    browserKey().then((k) => { if (alive) setKey(k); }, () => { if (alive) setUnsupported(true); });
    return () => { alive = false; };
  }, []);
  return { key, unsupported };
}

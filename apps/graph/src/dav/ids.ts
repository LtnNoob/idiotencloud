// Stabile, umkehrbare IDs: base64url(Sammlungspfad \0 Ressourcenname [\0 RECURRENCE-ID]).
// IDs und Delta-Token kommen vom Aufrufer: Pfad und Name werden hier streng geprüft (nie eine URL, nie "..");
// die Routen prüfen zusätzlich, dass der Pfad eine Sammlung des Postfachs ist, und CalDavBackend.url() lehnt als
// letzte Schicht alles ab, was die DAV-Wurzel des Postfachs verließe.
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { config } from "../config.js";
import { GraphError, NotFound } from "../errors.js";

const enc = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const dec = (s: string) => Buffer.from(s, "base64url").toString("utf8");
const UNSAFE = /[\u0000-\u001f\u007f\\?#%]/;
const dotSegment = (s: string) => s === "." || s === "..";

/**
 * Sammlungspfad relativ zur DAV-Wurzel des Postfachs: genau zwei Segmente ("Calendar/personal", "Contacts/<id>").
 * Kein Schema, kein führendes "/", kein Backslash, keine Steuerzeichen, kein "?", "#" oder "%" (kodierte Varianten),
 * kein "." oder "..".
 */
export function isCollectionPath(p: unknown): p is string {
  if (typeof p !== "string" || !/^[\w.@+\-]+\/[^/]+$/.test(p) || UNSAFE.test(p)) return false;
  return !p.split("/").some(dotSegment);
}
/** Ressourcenname in einer Sammlung ("abc.ics"): ein Segment, kein "/", "\", Steuerzeichen, "." oder "..". */
export function isObjectName(n: unknown): n is string {
  return typeof n === "string" && n.length > 0 && !/[\u0000-\u001f\u007f\\/]/.test(n) && !dotSegment(n);
}

export const collectionId = (path: string) => enc(path);
export function parseCollectionId(id: string): string {
  const p = dec(id);
  if (!isCollectionPath(p)) throw NotFound("dav.collectionNotFound");
  return p;
}

export const objectId = (path: string, name: string, rid?: string) => enc([path, name, ...(rid ? [rid] : [])].join("\0"));
export function parseObjectId(id: string): { path: string; name: string; rid?: string } {
  const parts = dec(id).split("\0");
  if (parts.length < 2 || parts.length > 3 || !isCollectionPath(parts[0]) || !isObjectName(parts[1])) throw NotFound();
  return { path: parts[0], name: parts[1], rid: parts[2] };
}

// --- Delta-Token: base64url(JSON) "." base64url(HMAC-SHA-256). Der Inhalt (Sammlungspfad, sync-token) ist damit nicht
// frei wählbar. Der Schlüssel wird aus dem Tresor-Schlüssel (sonst dem internen Geheimnis) mit festem Zweck abgeleitet;
// fehlt beides (Entwicklung, Tests), gilt ein Zufallsschlüssel je Prozess.
let tokenKey: Buffer | undefined;
function key(): Buffer {
  if (!tokenKey) {
    const ikm = config.vaultKey || config.sessions.internalSecret;
    tokenKey = ikm
      ? Buffer.from(hkdfSync("sha256", Buffer.from(ikm, "utf8"), Buffer.alloc(0), "idiotencloud-graph/dav-delta-token/v1", 32))
      : randomBytes(32);
  }
  return tokenKey;
}
const mac = (payload: string) => createHmac("sha256", key()).update(payload).digest();

/** Ungültiges, gefälschtes oder altes (unsigniertes) Delta-Token: wie abgelaufen – der Client beginnt ohne Token neu. */
export const DeltaTokenInvalid = () => new GraphError(410, "SyncStateNotFound", "request.deltaTokenInvalid");

export function encodeToken(o: unknown): string {
  const payload = enc(JSON.stringify(o));
  return `${payload}.${mac(payload).toString("base64url")}`;
}
/** Prüft Signatur und Form ({ p: Sammlungspfad, s: sync-token, … }); die Zugehörigkeit des Pfads prüft der Aufrufer. */
export function decodeToken<T extends { p: string; s: string }>(t: string): T {
  const dot = t.indexOf(".");
  if (dot <= 0) throw DeltaTokenInvalid();
  const payload = t.slice(0, dot);
  const sig = Buffer.from(t.slice(dot + 1), "base64url");
  const want = mac(payload);
  if (sig.length !== want.length || !timingSafeEqual(sig, want)) throw DeltaTokenInvalid();
  let o: unknown;
  try {
    o = JSON.parse(dec(payload));
  } catch {
    throw DeltaTokenInvalid();
  }
  const v = o as { p?: unknown; s?: unknown } | null;
  if (!v || typeof v !== "object" || !isCollectionPath(v.p) || typeof v.s !== "string") throw DeltaTokenInvalid();
  return o as T;
}

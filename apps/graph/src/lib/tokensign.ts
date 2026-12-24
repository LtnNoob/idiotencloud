// Signatur für Zustands-Token, die der Client zurückgibt (Delta-/Skip-Token): HMAC-SHA-256 über Zweck + Inhalt.
// Ohne Signatur bestimmt der Client den Zustand selbst – z. B. eine UID-Menge "1:4294967295", die der Server dann
// ausrollt. Der Schlüssel wird aus der vorhandenen Konfiguration abgeleitet (GRAPH_VAULT_KEY, sonst
// GRAPH_INTERNAL_SECRET) – kein neuer Pflichtwert; fehlt beides, gilt ein Zufallsschlüssel je Prozess (Token überleben
// dann keinen Neustart und gelten nicht auf anderen Instanzen: der Client gleicht neu ab).
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { config } from "../config.js";

const LABEL = "idiotencloud-graph/token-signatur/v1";
const MAC_BYTES = 16;
let key: Buffer | undefined;

function signingKey(): Buffer {
  if (key) return key;
  const secret = config.vaultKey || config.sessions.internalSecret;
  return (key = secret ? createHmac("sha256", secret).update(LABEL).digest() : randomBytes(32));
}

/** Für Tests: Schlüssel neu ableiten (nach geänderter Konfiguration). */
export function resetTokenSigningKey() {
  key = undefined;
}

const mac = (purpose: string, payload: string) =>
  createHmac("sha256", signingKey()).update(purpose).update("\0").update(payload).digest().subarray(0, MAC_BYTES);

/** payload (URL-sichere Zeichenkette ohne Punkt) signieren: "payload.signatur". purpose bindet das Token an seinen Zweck/Ort. */
export function signToken(purpose: string, payload: string): string {
  return `${payload}.${mac(purpose, payload).toString("base64url")}`;
}

/** Signatur prüfen; liefert payload oder undefined (fehlend, falsch, anderer Zweck). */
export function verifyToken(purpose: string, token: string): string | undefined {
  const i = token.lastIndexOf(".");
  if (i <= 0) return undefined;
  const payload = token.slice(0, i);
  const got = Buffer.from(token.slice(i + 1), "base64url");
  const want = mac(purpose, payload);
  return got.length === want.length && timingSafeEqual(got, want) ? payload : undefined;
}

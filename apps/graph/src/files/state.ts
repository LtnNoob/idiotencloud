// Zustand der Dateien: Upload-Sitzungen und Kopier-Monitore in der gemeinsamen Ablage (KvStore, im Betrieb SQL Server),
// damit sie Neustarts und mehrere Instanzen überleben. Bearer-Tokens werden NIE abgelegt: die TUS-URL von OpenCloud
// trägt ein eigenes Transfer-Token (24 h gültig, gemessen 02.11.2026). Solange die Sitzung noch keine TUS-URL hat
// (Grösse beim Anlegen unbekannt), kommt das nötige Token aus einer laufenden Anmeldung des Benutzers (tokenUserId, auf jeder
// Instanz, solange er angemeldet ist); die anlegende Instanz hält zusätzlich das Token des Aufrufers im
// Arbeitsspeicher (bis zu dessen Ablauf) für Benutzer ohne übergebene Sitzung.
// Delta-Stände sind zustandslos (im Token kodiert).
import { randomBytes } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { BadRequest } from "../errors.js";
import { kv } from "../lib/store.js";

export interface UploadSession {
  id: string;
  /** Keycloak-ID des Anlegers */
  ownerId: string;
  /** OpenCloud-Basis (ohne Token) */
  baseUrl: string;
  driveId: string;
  /** WebDAV-Pfad des Zielordners und Dateiname */
  parentDav: string;
  name: string;
  targetDav: string;
  existed: boolean;
  /** TUS-URL inkl. Transfer-Token (braucht keinen Bearer) */
  tusUrl?: string;
  /** Keycloak-ID, deren Anmeldung fehlende Tokens liefert (der Aufrufer bzw. bei Anwendungen der Zielbenutzer) */
  tokenUserId?: string;
  /** angelegt von dieser Anwendung (client_id): fehlende Tokens als App-Token des Zielbenutzers, ohne dessen Anmeldung */
  app?: string;
  /** Anmeldung des Anlegers (sid, iat seines Tokens): endet sie, nimmt die Sitzung nichts mehr an (lib/sessions.ts) */
  sid?: string;
  iat?: number;
  offset: number;
  total?: number;
  expires: number;
}

export interface CopyMonitor {
  id: string;
  status: "inProgress" | "completed" | "failed";
  resourceId?: string;
  error?: string;
  expires: number;
}

const DAY = 24 * 3600 * 1000;
const NS_UPLOAD = "files.uploadSession";
const NS_MONITOR = "files.copyMonitor";
const newId = () => randomBytes(24).toString("base64url");
const ttl = (expires: number) => Math.max(1, Math.ceil((expires - Date.now()) / 1000));

/** Token des Aufrufers je Sitzung, nur im Arbeitsspeicher und nur bis zu seinem Ablauf. */
const tokens = new Map<string, { token: string; exp: number }>();
function sweepTokens() {
  const now = Date.now();
  for (const [k, v] of tokens) if (v.exp <= now) tokens.delete(k);
}
export function rememberToken(sid: string, token: string, expMs: number) {
  sweepTokens();
  if (expMs > Date.now()) tokens.set(sid, { token, exp: expMs });
}
/** Noch gültiges Token des Anlegers (nur auf der Instanz, die die Sitzung angelegt hat). */
export function tokenFor(sid: string): string | undefined {
  sweepTokens();
  return tokens.get(sid)?.token;
}

export async function createSession(s: Omit<UploadSession, "id" | "expires" | "offset"> & { expires?: number }): Promise<UploadSession> {
  const full: UploadSession = { ...s, id: newId(), offset: 0, expires: s.expires ?? Date.now() + DAY };
  await kv().put(NS_UPLOAD, full.id, full, ttl(full.expires));
  return full;
}
export async function getSession(id: string): Promise<UploadSession | undefined> {
  const s = await kv().get<UploadSession>(NS_UPLOAD, id);
  return s && s.expires > Date.now() ? s : undefined;
}
export async function saveSession(s: UploadSession): Promise<void> {
  await kv().put(NS_UPLOAD, s.id, s, ttl(s.expires));
}
export async function dropSession(id: string): Promise<void> {
  tokens.delete(id);
  await kv().delete(NS_UPLOAD, id);
}

export async function createMonitor(m: Omit<CopyMonitor, "id" | "expires">): Promise<CopyMonitor> {
  const full: CopyMonitor = { ...m, id: newId(), expires: Date.now() + DAY };
  await kv().put(NS_MONITOR, full.id, full, ttl(full.expires));
  return full;
}
export async function getMonitor(id: string): Promise<CopyMonitor | undefined> {
  return kv().get<CopyMonitor>(NS_MONITOR, id);
}

/** Delta-Stand: Abbild id -> eTag (bzw. mtime), komprimiert im Token. */
export type DeltaState = Record<string, string>;
export function encodeDeltaToken(state: DeltaState): string {
  return deflateRawSync(Buffer.from(JSON.stringify(state))).toString("base64url");
}
export function decodeDeltaToken(token: string): DeltaState {
  try {
    const v = JSON.parse(inflateRawSync(Buffer.from(token, "base64url")).toString("utf8")) as unknown;
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("kein Objekt");
    return v as DeltaState;
  } catch {
    throw BadRequest("request.deltaTokenInvalid");
  }
}

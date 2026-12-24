// Upload-Sitzungen für grosse Anhänge (…/attachments/createUploadSession) wie Microsoft Graph.
// Zustand im KvStore (Namensraum "mailUpload", Schlüssel = SHA-256 der Sitzungs-ID, damit die Ablage selbst
// keine gültigen Upload-URLs enthält); die Daten liegen als Datei im Temp-Verzeichnis, nie als JSON.
// Mehrere Instanzen brauchen dafür ein gemeinsames Verzeichnis (MAIL_UPLOAD_DIR, z. B. ein Volume).
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Caller } from "../auth.js";
import { GraphError, NotFound } from "../errors.js";
import { kv } from "../lib/store.js";

/** Graph: unter 3 MB direkt per POST …/attachments, darüber per Upload-Sitzung bis 150 MB. */
export const MIN_UPLOAD = 3 * 1024 * 1024;
export const MAX_UPLOAD = 150 * 1024 * 1024;
/** Graph: jede PUT-Anfrage einer Anhang-Sitzung unter 4 MB */
export const MAX_FRAGMENT = 4 * 1024 * 1024;
export const SESSION_TTL_S = 24 * 3600;
/** Höchstzahl gleichzeitig offener Upload-Sitzungen je Benutzer bzw. Anwendung */
export const MAX_OPEN_SESSIONS = 10;
const NS = "mailUpload";

export interface MailUploadSession {
  caller: Omit<Caller, "token" | "claims">;
  /** Anmeldung des Anlegers (sid, iat seines Tokens): endet sie, nimmt die Sitzung nichts mehr an (lib/sessions.ts) */
  sid?: string;
  iat?: number;
  mailbox?: string;
  owner: string;
  /** ID des weiteren E-Mail-Kontos (mail/external.ts), wenn der Entwurf dort liegt */
  external?: string;
  messageId: string;
  name: string;
  size: number;
  contentType: string;
  isInline: boolean;
  contentId?: string;
  offset: number;
  expires: number;
}

const dir = () => process.env.MAIL_UPLOAD_DIR || path.join(os.tmpdir(), "idiotencloud-graph-mail");
const keyOf = (id: string) => createHash("sha256").update(id).digest("base64url");
const fileOf = (id: string) => path.join(dir(), `${keyOf(id)}.part`);

async function sweep() {
  try {
    const now = Date.now();
    for (const f of await readdir(dir())) {
      const p = path.join(dir(), f);
      const s = await stat(p).catch(() => undefined);
      if (s && now - s.mtimeMs > SESSION_TTL_S * 1000) await rm(p, { force: true });
    }
  } catch {
    /* Verzeichnis fehlt noch */
  }
}

export async function createUploadSession(s: Omit<MailUploadSession, "offset" | "expires">): Promise<{ id: string; session: MailUploadSession }> {
  // jede Sitzung darf bis zu 150 MB auf der Platte belegen: je Benutzer bzw. Anwendung nur wenige gleichzeitig
  const now = Date.now();
  const open = (await kv().list<MailUploadSession>(NS)).filter((e) => e.value.caller?.id === s.caller.id && e.value.expires > now).length;
  if (open >= MAX_OPEN_SESSIONS) throw new GraphError(429, "TooManyRequests", "request.tooMany", { max: MAX_OPEN_SESSIONS, name: "upload sessions" });
  await mkdir(dir(), { recursive: true, mode: 0o700 });
  void sweep();
  const id = randomBytes(32).toString("base64url");
  const session: MailUploadSession = { ...s, offset: 0, expires: Date.now() + SESSION_TTL_S * 1000 };
  await kv().put(NS, keyOf(id), session, SESSION_TTL_S);
  return { id, session };
}

export async function getUploadSession(id: string): Promise<MailUploadSession> {
  const s = id ? await kv().get<MailUploadSession>(NS, keyOf(id)) : undefined;
  if (!s || s.expires <= Date.now()) throw NotFound("upload.sessionUnknown");
  return s;
}

// je Sitzung nur ein Fragment gleichzeitig (innerhalb einer Instanz)
const locks = new Map<string, Promise<unknown>>();
export async function withSessionLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(id) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => undefined);
  locks.set(id, tail);
  try {
    return await run;
  } finally {
    if (locks.get(id) === tail) locks.delete(id);
  }
}

/** Fragment an Position start schreiben und den Stand sichern. */
export async function writeFragment(id: string, s: MailUploadSession, start: number, data: Buffer): Promise<MailUploadSession> {
  let fh;
  try {
    fh = await open(fileOf(id), start === 0 ? "w" : "r+", 0o600);
  } catch {
    throw new GraphError(404, "itemNotFound", "upload.partsMissing");
  }
  try {
    await fh.write(data, 0, data.length, start);
  } finally {
    await fh.close();
  }
  const next = { ...s, offset: start + data.length };
  await kv().put(NS, keyOf(id), next, Math.max(1, Math.ceil((s.expires - Date.now()) / 1000)));
  return next;
}

export async function readUpload(id: string): Promise<Buffer> {
  return readFile(fileOf(id));
}

export async function dropUploadSession(id: string): Promise<void> {
  await kv().delete(NS, keyOf(id));
  await rm(fileOf(id), { force: true });
}

/** Sitzungen wegräumen, auf die pred passt (z. B. alle eines entfernten weiteren E-Mail-Kontos); liefert die Anzahl. */
export async function dropUploadSessionsWhere(pred: (s: MailUploadSession) => boolean): Promise<number> {
  let n = 0;
  for (const e of await kv().list<MailUploadSession>(NS)) {
    if (!pred(e.value)) continue;
    // Schlüssel = Hash der Sitzungs-ID, Datei heisst genauso
    await kv().delete(NS, e.key);
    await rm(path.join(dir(), `${e.key}.part`), { force: true });
    n++;
  }
  return n;
}

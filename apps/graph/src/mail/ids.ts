// Stabile, umkehrbare Kennungen: base64url(ordnerpfad \0 UIDVALIDITY \0 UID) für Nachrichten,
// base64url("F" \0 ordnerpfad) für Ordner, base64url("A" \0 index) für Anhänge.
import { NotFound } from "../errors.js";

const enc = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const dec = (s: string) => Buffer.from(s, "base64url").toString("utf8");

export function encodeMessageId(path: string, uidValidity: number, uid: number): string {
  return enc(`${path}\0${uidValidity}\0${uid}`);
}

export function decodeMessageId(id: string): { path: string; uidValidity: number; uid: number } {
  const parts = dec(id).split("\0");
  if (parts.length !== 3) throw NotFound("mail.messageNotFound");
  const uidValidity = Number(parts[1]);
  const uid = Number(parts[2]);
  if (!Number.isInteger(uidValidity) || !Number.isInteger(uid) || uid <= 0) throw NotFound("mail.messageNotFound");
  return { path: parts[0], uidValidity, uid };
}

export const ROOT_FOLDER_ID = enc("F\0");

export function encodeFolderId(path: string): string {
  return enc(`F\0${path}`);
}

/** Pfad aus einer Ordner-ID, undefined wenn es keine Ordner-ID ist. "" = Wurzel. */
export function decodeFolderId(id: string): string | undefined {
  const s = dec(id);
  if (!s.startsWith("F\0") || enc(s) !== id) return undefined;
  return s.slice(2);
}

export function encodeAttachmentId(index: number): string {
  return enc(`A\0${index}`);
}

export function decodeAttachmentId(id: string): number {
  const s = dec(id);
  const n = Number(s.slice(2));
  if (!s.startsWith("A\0") || !Number.isInteger(n) || n < 0) throw NotFound("mail.attachmentNotFound");
  return n;
}

export function encodeConversationId(rootMessageId: string): string {
  return enc(`C\0${rootMessageId}`);
}

/** UID-Menge als IMAP-Sequenz "1:5,7,9:12" */
export function encodeUidSet(uids: number[]): string {
  const s = [...new Set(uids)].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < s.length; ) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++;
    out.push(i === j ? String(s[i]) : `${s[i]}:${s[j]}`);
    i = j + 1;
  }
  return out.join(",");
}

/** So viele UIDs rollt decodeUidSet höchstens aus (ein Ordner mit mehr Nachrichten ist nicht zu erwarten). */
export const MAX_UID_SET = 2_000_000;

/**
 * UID-Menge ausrollen. Nur gültige Mengen (UIDs 1 … 2^32-1, Bereiche aufsteigend) und höchstens max UIDs – sonst
 * RangeError: "1:4294967295" liefe sonst synchron bis zum Speicherüberlauf.
 */
export function decodeUidSet(set: string, max = MAX_UID_SET): number[] {
  const out: number[] = [];
  if (!set) return out;
  for (const part of set.split(",")) {
    const m = /^(\d{1,10})(?::(\d{1,10}))?$/.exec(part);
    if (!m) throw new RangeError("UID-Menge ungültig");
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    if (a < 1 || b > 0xffffffff || b < a) throw new RangeError("UID-Menge ungültig");
    if (out.length + (b - a + 1) > max) throw new RangeError("UID-Menge zu gross");
    for (let x = a; x <= b; x++) out.push(x);
  }
  return out;
}

export function encodeToken(o: unknown): string {
  return enc(JSON.stringify(o));
}

export function decodeToken<T>(t: string): T | undefined {
  try {
    return JSON.parse(dec(t)) as T;
  } catch {
    return undefined;
  }
}

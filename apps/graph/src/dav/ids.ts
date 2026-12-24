// Stabile, umkehrbare IDs: base64url(Sammlungspfad \0 Ressourcenname [\0 RECURRENCE-ID]).
import { NotFound } from "../errors.js";

const enc = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const dec = (s: string) => Buffer.from(s, "base64url").toString("utf8");

export const collectionId = (path: string) => enc(path);
export function parseCollectionId(id: string): string {
  const p = dec(id);
  if (!p || p.includes("\0") || !/^[\w.@%+\-]+\/[^/]+$/.test(p)) throw NotFound("dav.collectionNotFound");
  return p;
}

export const objectId = (path: string, name: string, rid?: string) => enc([path, name, ...(rid ? [rid] : [])].join("\0"));
export function parseObjectId(id: string): { path: string; name: string; rid?: string } {
  const parts = dec(id).split("\0");
  if (parts.length < 2 || parts.length > 3 || !parts[0] || !parts[1]) throw NotFound();
  return { path: parts[0], name: parts[1], rid: parts[2] };
}

/** Delta-Token: base64url(JSON) */
export const encodeToken = (o: unknown) => enc(JSON.stringify(o));
export function decodeToken<T>(t: string): T {
  try {
    return JSON.parse(dec(t)) as T;
  } catch {
    throw NotFound("request.deltaTokenInvalid");
  }
}

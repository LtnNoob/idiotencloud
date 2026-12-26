// Adapter zu OpenCloud: LibreGraph (/graph/v1.0, /graph/v1beta1), WebDAV (/remote.php/dav/…) und TUS.
// Jeder Aufruf läuft mit dem Token des Aufrufers; HTTP geht ausschliesslich über runtime.http (injizierbar).
import type { OpenCloudAccess } from "../lib/services.js";
import { BadRequest } from "../errors.js";
import { http, upstreamError } from "./runtime.js";

export interface DavEntry {
  href: string;
  /** Pfad relativ zur Wurzel des Space, beginnend mit "/" (nur bei Pfad-Adressierung über die Space-ID bekannt) */
  relPath?: string;
  name: string;
  id?: string;
  parentId?: string;
  etag?: string;
  size?: number;
  mimeType?: string;
  lastModified?: string;
  isFolder: boolean;
  ownerId?: string;
  ownerName?: string;
  privateLink?: string;
  spaceId?: string;
  /** Papierkorb: ursprünglicher Ort und Löschzeitpunkt */
  trashOriginalLocation?: string;
  trashDeletedAt?: string;
}

export const DAV_SPACES = "/remote.php/dav/spaces";
/** WebDAV-Bäume, die diese Anbindung anspricht: Spaces (samt Papierkorb) und Versionen */
const DAV_TREES = [`${DAV_SPACES}/`, "/remote.php/dav/meta/"];
const TOO_EARLY_RETRIES = 8;

/**
 * Segment eines Pfades kodieren; "$" und "!" (OpenCloud-IDs) bleiben lesbar.
 * "." und ".." (auch hinter einem Backslash) sind als Segment verboten: encodeURIComponent lässt sie stehen und
 * fetch löst sie auf – "root:/../../../graph/v1.0/users" verliesse sonst den Space und erreichte beliebige Pfade
 * des OpenCloud-Hosts mit dem Token des Aufrufers.
 */
export function encSeg(s: string) {
  if (s.split(/[\\/]/).some((p) => p === "." || p === "..")) throw BadRequest("request.invalidValue", { name: "path" });
  return encodeURIComponent(s).replace(/%24/g, "$");
}
export function encPath(rel: string) {
  return rel.split("/").filter(Boolean).map(encSeg).join("/");
}
/** WebDAV-Pfad zu einer Space- oder Element-ID plus relativem Pfad. */
export function spacePath(baseId: string, rel = "") {
  const r = encPath(rel);
  return `${DAV_SPACES}/${encSeg(baseId)}${r ? "/" + r : ""}`;
}

const PROPFIND_BODY = `<?xml version="1.0" encoding="UTF-8"?>
<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
  <d:prop>
    <d:getetag/><d:getlastmodified/><d:getcontentlength/><d:getcontenttype/><d:resourcetype/>
    <oc:fileid/><oc:file-parent/><oc:size/><oc:name/><oc:owner-id/><oc:owner-display-name/><oc:privatelink/><oc:spaceid/>
    <oc:trashbin-original-location/><oc:trashbin-delete-datetime/><oc:trashbin-original-filename/>
  </d:prop>
</d:propfind>`;

function xmlDecode(s: string) {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&");
}
function prop(xml: string, name: string): string | undefined {
  const re = new RegExp(`<(?:[\\w-]+:)?${name}\\b[^>]*?(?:/>|>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>)`);
  const m = re.exec(xml);
  if (!m || m[1] === undefined) return undefined;
  const v = xmlDecode(m[1].trim());
  return v === "" ? undefined : v;
}

/** Multistatus-Antwort (PROPFIND/REPORT) in Einträge zerlegen. */
export function parseMultistatus(xml: string): DavEntry[] {
  const out: DavEntry[] = [];
  const re = /<(?:[\w-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?response>/g;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const r = m[1];
    const href = prop(r, "href") ?? "";
    const rt = /<(?:[\w-]+:)?resourcetype\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?resourcetype>/.exec(r)?.[1] ?? "";
    const isFolder = /collection/.test(rt);
    const decodedHref = decodeURIComponent(href.replace(/\/$/, ""));
    const segs = decodedHref.split("/");
    const name = prop(r, "name") ?? prop(r, "trashbin-original-filename") ?? segs[segs.length - 1] ?? "";
    const len = prop(r, "getcontentlength");
    const ocSize = prop(r, "size");
    const lm = prop(r, "getlastmodified");
    const spaceIdx = decodedHref.indexOf(DAV_SPACES + "/");
    let relPath: string | undefined;
    if (spaceIdx >= 0) {
      const after = decodedHref.slice(spaceIdx + DAV_SPACES.length + 1);
      const slash = after.indexOf("/");
      relPath = slash < 0 ? "/" : after.slice(slash);
    }
    out.push({
      href,
      relPath,
      name,
      id: prop(r, "fileid"),
      parentId: prop(r, "file-parent"),
      etag: prop(r, "getetag"),
      size: ocSize !== undefined ? Number(ocSize) : len !== undefined ? Number(len) : undefined,
      mimeType: prop(r, "getcontenttype"),
      lastModified: lm ? new Date(lm).toISOString() : undefined,
      isFolder,
      ownerId: prop(r, "owner-id"),
      ownerName: prop(r, "owner-display-name"),
      privateLink: prop(r, "privatelink"),
      spaceId: prop(r, "spaceid"),
      trashOriginalLocation: prop(r, "trashbin-original-location"),
      trashDeletedAt: prop(r, "trashbin-delete-datetime"),
    });
  }
  return out;
}

export interface DavOptions {
  headers?: Record<string, string>;
  body?: BodyInit;
  /** Statuscodes, die nicht als Fehler gelten (z. B. 404 bei Existenzprüfung) */
  allow?: number[];
}

export class OpenCloud {
  constructor(readonly access: OpenCloudAccess) {}

  url(path: string) {
    return this.access.baseUrl.replace(/\/$/, "") + path;
  }

  /**
   * Zweite Schranke hinter encSeg: die fertige Adresse (so normalisiert, wie fetch sie verwendet) muss auf dem
   * OpenCloud-Host unter einem der erwarteten Bäume liegen – sonst geht das Token des Aufrufers nicht mit.
   */
  private checked(target: string, trees: string[]): string {
    const base = new URL(this.access.baseUrl.replace(/\/$/, "") + "/");
    let u: URL;
    try {
      u = new URL(target);
    } catch {
      throw BadRequest("request.invalidValue", { name: "path" });
    }
    const root = base.pathname.replace(/\/$/, "");
    if (u.origin !== base.origin || !trees.some((t) => u.pathname.startsWith(root + t))) throw BadRequest("request.invalidValue", { name: "path" });
    return target;
  }

  private headers(extra?: Record<string, string>) {
    const a = this.access;
    const authorization = a.basicUser ? `Basic ${Buffer.from(`${a.basicUser}:${a.token}`).toString("base64")}` : `Bearer ${a.token}`;
    return { authorization, ...extra };
  }

  /** LibreGraph-Aufruf; liefert JSON (oder undefined bei 204). */
  async graph<T = Record<string, unknown>>(method: string, path: string, body?: unknown, version: "v1.0" | "v1beta1" = "v1.0"): Promise<T> {
    const res = await http(this.checked(this.url(`/graph/${version}${path}`), [`/graph/${version}/`]), {
      method,
      redirect: "manual", // Umleitungen nie mit Zugangsdaten folgen
      headers: this.headers(body !== undefined ? { "content-type": "application/json" } : { accept: "application/json" }),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw await upstreamError("OpenCloud", res);
    if (res.status === 204) return undefined as T;
    const t = await res.text();
    return (t ? JSON.parse(t) : undefined) as T;
  }

  /**
   * Roher WebDAV-/TUS-Aufruf (Pfad ab Basis-URL).
   * 425 (Too Early): OpenCloud verarbeitet eine eben hochgeladene Datei noch nach (gemessen: DELETE direkt nach
   * dem Upload). Graph-Clients kennen 425 nicht, daher hier kurz abwarten und wiederholen (bis ca. 20 s).
   */
  async dav(method: string, path: string, opts: DavOptions = {}): Promise<Response> {
    const target = this.checked(/^https?:/.test(path) ? path : this.url(path), DAV_TREES);
    // Datenstrom als Körper (Upload ohne Puffern): fetch verlangt dafür duplex "half"; wiederholbar ist er nicht
    const strom = opts.body instanceof ReadableStream ? { duplex: "half" } : {};
    let res = await http(target, { method, headers: this.headers(opts.headers), body: opts.body, redirect: "manual", ...strom } as RequestInit);
    const replayable = opts.body === undefined || typeof opts.body === "string" || Buffer.isBuffer(opts.body);
    for (let i = 0; res.status === 425 && replayable && i < TOO_EARLY_RETRIES; i++) {
      await res.body?.cancel().catch(() => {});
      await new Promise((r) => setTimeout(r, Math.min(500 * 2 ** i, 4000)));
      res = await http(target, { method, headers: this.headers(opts.headers), body: opts.body, redirect: "manual" });
    }
    if (!res.ok && !(opts.allow ?? []).includes(res.status)) throw await upstreamError("OpenCloud", res);
    return res;
  }

  async propfind(path: string, depth: 0 | 1 = 0): Promise<DavEntry[]> {
    const res = await this.dav("PROPFIND", path, {
      headers: { depth: String(depth), "content-type": "application/xml; charset=utf-8" },
      body: PROPFIND_BODY,
    });
    return parseMultistatus(await res.text());
  }

  /** Eintrag selbst (Depth 0); 404 -> undefined */
  async stat(path: string): Promise<DavEntry | undefined> {
    const res = await this.dav("PROPFIND", path, {
      headers: { depth: "0", "content-type": "application/xml; charset=utf-8" },
      body: PROPFIND_BODY,
      allow: [404],
    });
    if (res.status === 404) return undefined;
    return parseMultistatus(await res.text())[0];
  }

  /** Inhalt eines Ordners ohne den Ordner selbst. */
  async list(path: string): Promise<{ self: DavEntry | undefined; children: DavEntry[] }> {
    const all = await this.propfind(path, 1);
    return { self: all[0], children: all.slice(1) };
  }

  async search(path: string, pattern: string, limit = 200): Promise<DavEntry[]> {
    const body = `<?xml version="1.0" encoding="UTF-8"?>
<oc:search-files xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
  ${PROPFIND_BODY.replace(/^[\s\S]*?<d:prop>/, "<d:prop>").replace(/<\/d:propfind>\s*$/, "")}
  <oc:search><oc:pattern>${pattern.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</oc:pattern><oc:limit>${limit}</oc:limit></oc:search>
</oc:search-files>`;
    const res = await this.dav("REPORT", path, { headers: { "content-type": "application/xml; charset=utf-8" }, body });
    return parseMultistatus(await res.text());
  }
}

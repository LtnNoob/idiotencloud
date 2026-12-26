// Laufwerke und Elemente: Abbildung der Graph-Pfade auf LibreGraph (durchreichen) und WebDAV (selbst gebaut).
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Caller } from "../auth.js";
import { config } from "../config.js";
import { BadRequest, GraphError, NotFound, Unauthorized, Upstream } from "../errors.js";
import { meldung, type Meldung } from "../i18n/index.js";
import { page, parseOData } from "../lib/odata.js";
import { sessionEnded } from "../lib/sessions.js";
import { services, type OpenCloudAccess } from "../lib/services.js";
import { itemFromDav, normalizeDrive, normalizeLgItem } from "./model.js";
import { DAV_SPACES, OpenCloud, encSeg, spacePath, type DavEntry } from "./opencloud.js";
import { auth, http, upstreamError } from "./runtime.js";
import { preview } from "./preview.js";
import {
  createMonitor, createSession, decodeDeltaToken, dropSession, encodeDeltaToken, getMonitor, getSession, rememberToken, saveSession, tokenFor,
  type DeltaState, type UploadSession,
} from "./state.js";

type Obj = Record<string, unknown>;
const MAX_SIMPLE_UPLOAD = 250 * 1024 * 1024;
const pub = () => config.publicUrl.replace(/\/$/, "");

// ---------------------------------------------------------------- Körper

// Uploads (PUT …/content, PUT /uploadSessions/…) kommen als Datenstrom (routes/files.ts) und werden nie ganz in den
// Arbeitsspeicher gelesen; alle anderen Körper sind klein (JSON) und liegen als Buffer vor.
export function bodyBuffer(req: FastifyRequest): Buffer {
  const b = req.body as unknown;
  if (b === undefined || b === null) return Buffer.alloc(0);
  if (b instanceof Readable) throw BadRequest("request.invalidJson"); // Datenstrom, wo JSON erwartet wird
  if (Buffer.isBuffer(b)) return b;
  if (typeof b === "string") return Buffer.from(b);
  return Buffer.from(JSON.stringify(b));
}
export function bodyJson<T = Obj>(req: FastifyRequest): T {
  const b = req.body as unknown;
  if (b !== undefined && b !== null && !Buffer.isBuffer(b) && typeof b === "object") return b as T;
  const buf = bodyBuffer(req);
  if (buf.length === 0) return {} as T;
  try {
    return JSON.parse(buf.toString("utf8")) as T;
  } catch {
    throw BadRequest("request.invalidJson");
  }
}
const asBody = (b: Buffer) => b as unknown as BodyInit;

/** Datenstrom mit Obergrenze: mehr als max Bytes → der Strom bricht mit `zuGross` ab (kein Puffern). */
function begrenzt(src: Readable, max: number, zuGross: () => Error): Readable {
  return Readable.from((async function* () {
    let n = 0;
    for await (const c of src as AsyncIterable<Buffer>) {
      n += c.length;
      if (n > max) throw zuGross();
      yield c;
    }
  })());
}

/**
 * Datenstrom in Stücke fester Grösse (das letzte kleiner). Kommen mehr oder weniger als `erwartet` Bytes, endet die Folge
 * mit einem Fehler – nie mehr als ein Stück liegt im Arbeitsspeicher.
 */
async function* stuecke(src: Readable, groesse: number, erwartet: number): AsyncGenerator<Buffer> {
  let teile: Buffer[] = [];
  let n = 0;
  let gesamt = 0;
  for await (const c of src as AsyncIterable<Buffer | string>) {
    let b = typeof c === "string" ? Buffer.from(c) : c;
    gesamt += b.length;
    if (gesamt > erwartet) throw BadRequest("upload.fragmentLengthMismatch");
    while (n + b.length >= groesse) {
      const k = groesse - n;
      teile.push(b.subarray(0, k));
      yield Buffer.concat(teile, groesse);
      teile = [];
      n = 0;
      b = b.subarray(k);
    }
    if (b.length) {
      teile.push(b);
      n += b.length;
    }
  }
  if (gesamt !== erwartet) throw BadRequest("upload.fragmentLengthMismatch");
  if (n) yield Buffer.concat(teile, n);
}

/** Content-Length der Anfrage, falls angegeben und brauchbar. */
function contentLength(req: FastifyRequest): number | undefined {
  const v = req.headers["content-length"];
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : NaN;
  return Number.isSafeInteger(n) ? n : undefined;
}

// ---------------------------------------------------------------- Kontext

export type DriveSelector = { kind: "me" } | { kind: "drive"; id: string } | { kind: "user"; id: string } | { kind: "group"; id: string };

export interface Ctx {
  caller: Caller;
  oc: OpenCloud;
  driveId: () => Promise<string>;
}

function lazy<T>(f: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | undefined;
  return () => (p ??= f());
}

/** Laufwerks-ID zum Selektor, gesehen mit dem Token in oc (auch vom Datei-Abgleich der Webhooks genutzt). */
export async function resolveDriveId(caller: Caller, oc: OpenCloud, sel: DriveSelector): Promise<string> {
  const myDrive = async () => String((await oc.graph<Obj>("GET", "/me/drive")).id);
  if (sel.kind === "drive") return sel.id;
  if (sel.kind === "me") return myDrive();
  if (sel.kind === "user" && [caller.id, caller.username, caller.email].includes(sel.id)) return myDrive();
  const drives = ((await oc.graph<{ value?: Obj[] }>("GET", "/me/drives")).value ?? []) as Obj[];
  const ownerId = (d: Obj) => ((d.owner as Obj | undefined)?.user as Obj | undefined)?.id ?? ((d.owner as Obj | undefined)?.group as Obj | undefined)?.id;
  const want = sel.kind === "user" ? "personal" : "project";
  const d = drives.find((x) => x.driveType === want && (ownerId(x) === sel.id || x.id === sel.id));
  if (!d) throw NotFound(sel.kind === "user" ? "files.noUserDrive" : "files.noGroupDrive");
  return String(d.id);
}

export async function makeCtx(req: FastifyRequest, sel: DriveSelector): Promise<Ctx> {
  const caller = await auth(req);
  const access = await services().opencloud(caller, sel.kind === "user" ? sel.id : undefined);
  const oc = new OpenCloud(access);
  // Anwendung mit dem Token aus der Anmeldung des Benutzers: dessen Laufwerk ist für OpenCloud "me"
  const target: DriveSelector = access.userId && sel.kind === "user" ? { kind: "me" } : sel;
  return { caller, oc, driveId: lazy(() => resolveDriveId(caller, oc, target)) };
}

// ---------------------------------------------------------------- Adressierung

export type ItemRef = { kind: "root" } | { kind: "id"; id: string } | { kind: "path"; baseId?: string; rel: string };
export interface Parsed {
  ref?: ItemRef;
  action: string;
  driveAction?: string;
}

const SPECIAL: Record<string, string> = { documents: "Dokumente", photos: "Bilder", cameraroll: "Bilder/Kamera", music: "Musik" };

/** Rest hinter dem Laufwerk (z. B. "root:/Ordner/Datei.txt:/content") zerlegen. */
export function parseRest(rest: string, appName = "graph"): Parsed {
  const s = rest.replace(/^\/+/, "");
  let ref: ItemRef;
  let tail: string;
  let m: RegExpExecArray | null;
  if (s === "root" || s.startsWith("root/") || s.startsWith("root:")) {
    ref = { kind: "root" };
    tail = s.slice(4);
  } else if ((m = /^items\/([^/:]+)/.exec(s))) {
    ref = { kind: "id", id: m[1] };
    tail = s.slice(m[0].length);
  } else if ((m = /^special\/([^/:]+)/.exec(s))) {
    const n = m[1].toLowerCase();
    const rel = n === "approot" ? `Apps/${appName}` : SPECIAL[n];
    if (!rel) throw NotFound("files.unknownSpecialFolder", { name: m[1] });
    ref = { kind: "path", rel };
    tail = s.slice(m[0].length);
  } else {
    return { driveAction: s, action: "" };
  }
  if (tail.startsWith(":")) {
    const body = tail.slice(1);
    const i = body.indexOf(":");
    const rel = (i < 0 ? body : body.slice(0, i)).replace(/^\/+|\/+$/g, "");
    tail = i < 0 ? "" : body.slice(i + 1);
    if (rel) {
      if (ref.kind === "root") ref = { kind: "path", rel };
      else if (ref.kind === "id") ref = { kind: "path", baseId: ref.id, rel };
      else ref = { kind: "path", baseId: ref.baseId, rel: `${ref.rel}/${rel}` };
    }
  }
  return { ref, action: tail.replace(/^\/+/, "") };
}

export async function davOf(ctx: Ctx, ref: ItemRef): Promise<string> {
  if (ref.kind === "root") return spacePath(await ctx.driveId());
  if (ref.kind === "id") return spacePath(ref.id);
  return spacePath(ref.baseId ?? (await ctx.driveId()), ref.rel);
}

function splitDav(dav: string): { parent: string; name: string } {
  const i = dav.lastIndexOf("/");
  return { parent: dav.slice(0, i), name: decodeURIComponent(dav.slice(i + 1)) };
}
const lastSeg = (href: string) => decodeURIComponent(href.replace(/\/$/, "").split("/").pop() ?? "");

/** Laufwerks-ID aus einer OpenCloud-Element-ID ("storage$space!opaque" -> "storage$space"). */
function driveOfItemId(id: string): string | undefined {
  const i = id.indexOf("!");
  return i > 0 ? id.slice(0, i) : undefined;
}

async function statOr404(ctx: Ctx, dav: string): Promise<DavEntry> {
  const e = await ctx.oc.stat(dav);
  if (!e) throw NotFound();
  return e;
}

async function itemIdOf(ctx: Ctx, ref: ItemRef): Promise<string> {
  if (ref.kind === "id") return ref.id;
  const e = await statOr404(ctx, await davOf(ctx, ref));
  if (!e.id) throw Upstream("OpenCloud", meldung("upstream.itemWithoutFileId"));
  return e.id;
}

async function toItem(ctx: Ctx, e: DavEntry, extra: { withDownloadUrl?: boolean; childCount?: number } = {}) {
  const driveId = e.spaceId ?? driveOfItemId(e.id ?? "") ?? (await ctx.driveId());
  return itemFromDav(e, { driveId, publicUrl: pub(), baseUrl: ctx.oc.access.baseUrl, ...extra });
}

/** Freien Namen im Ordner finden: "Bericht.txt" -> "Bericht 1.txt" … */
async function freeName(ctx: Ctx, parentDav: string, name: string): Promise<string> {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 0; ; n++) {
    const cand = n === 0 ? name : `${stem} ${n}${ext}`;
    if (!(await ctx.oc.stat(`${parentDav}/${encSeg(cand)}`))) return cand;
  }
}

/** "/drive/root:/A/B" oder "/drives/{id}/root:/A/B" -> WebDAV-Pfad */
async function davFromGraphPath(ctx: Ctx, p: string): Promise<string> {
  const m = /^\/drives?(?:\/([^/]+))?\/root:?(.*)$/.exec(p);
  if (!m) throw BadRequest("files.parentPathInvalid", { path: p });
  return spacePath(m[1] ?? (await ctx.driveId()), decodeURIComponent(m[2] ?? ""));
}

const condHeaders = (req: FastifyRequest) => {
  const h: Record<string, string> = {};
  if (typeof req.headers["if-match"] === "string") h["if-match"] = req.headers["if-match"];
  if (typeof req.headers["if-none-match"] === "string") h["if-none-match"] = req.headers["if-none-match"];
  return h;
};

function sortItems(items: Obj[], orderby?: { field: string; desc: boolean }[]) {
  if (!orderby?.length) return items;
  return [...items].sort((a, b) => {
    for (const o of orderby) {
      const x = a[o.field] as string | number | undefined;
      const y = b[o.field] as string | number | undefined;
      if (x === y) continue;
      const c = x === undefined ? -1 : y === undefined ? 1 : x < y ? -1 : 1;
      return o.desc ? -c : c;
    }
    return 0;
  });
}

function pageLocal(req: FastifyRequest, items: Obj[], context?: string) {
  const q = parseOData(req.query as Record<string, unknown>);
  const sorted = sortItems(items, q.orderby);
  const slice = sorted.slice(q.skip, q.top !== undefined ? q.skip + q.top : undefined);
  const next = q.top !== undefined && q.skip + q.top < sorted.length ? q.skip + q.top : null;
  return page({ baseUrl: pub() + "/", path: req.url.split("?")[0].replace(/^\/+/, ""), items: slice, query: q, total: sorted.length, context, nextSkip: next });
}

/** Ordnerbaum vollständig ablaufen (Breitensuche, je Ordner ein PROPFIND Depth 1). */
async function walk(ctx: Ctx, rootDav: string): Promise<{ entries: DavEntry[]; childCount: Map<string, number> }> {
  const entries: DavEntry[] = [];
  const childCount = new Map<string, number>();
  const queue = [rootDav];
  let first = true;
  while (queue.length) {
    const dav = queue.shift()!;
    const { self, children } = await ctx.oc.list(dav);
    if (first && self) entries.push(self);
    first = false;
    if (self) childCount.set(self.href, children.length);
    for (const c of children) {
      entries.push(c);
      if (c.isFolder) queue.push(c.href);
    }
  }
  return { entries, childCount };
}

// ---------------------------------------------------------------- Laufwerke (durchgereicht)

export async function getMyDrive(req: FastifyRequest) {
  const ctx = await makeCtx(req, { kind: "me" });
  return { "@odata.context": "$metadata#drives/$entity", ...normalizeDrive(await ctx.oc.graph<Obj>("GET", "/me/drive")) };
}
export async function listDrives(req: FastifyRequest, path: "/me/drives" | "/drives") {
  const ctx = await makeCtx(req, { kind: "me" });
  const r = await ctx.oc.graph<{ value?: Obj[] }>("GET", path);
  return pageLocal(req, (r.value ?? []).map(normalizeDrive), "$metadata#drives");
}
export async function getDrive(req: FastifyRequest, sel: DriveSelector) {
  const ctx = await makeCtx(req, sel);
  const id = await ctx.driveId();
  return { "@odata.context": "$metadata#drives/$entity", ...normalizeDrive(await ctx.oc.graph<Obj>("GET", `/drives/${encSeg(id)}`)) };
}

// ---------------------------------------------------------------- Verteiler

/**
 * Element über seine ID ansprechbar? Fremde, unbekannte oder kaputte IDs einheitlich als 404, bevor OpenCloud
 * etwas damit tut (Pentest F-19: sonst 400 mit OpenCloud-Text oder 502 bei invite).
 */
async function sichtbarOder404(ctx: Ctx, id: string): Promise<void> {
  let e: DavEntry | undefined;
  try {
    e = await ctx.oc.stat(spacePath(id));
  } catch (err) {
    if (err instanceof GraphError && (err.status === 400 || err.status === 403)) throw NotFound();
    throw err;
  }
  if (!e) throw NotFound();
}

export async function dispatch(req: FastifyRequest, reply: FastifyReply, sel: DriveSelector, rest: string) {
  const ctx = await makeCtx(req, sel);
  const appName = String((ctx.caller.claims as Obj).azp ?? "graph");
  const p = parseRest(decodeURIComponent(rest), appName);
  if (p.driveAction !== undefined) return driveAction(req, reply, ctx, p.driveAction);
  const ref = p.ref!;
  const baseId = ref.kind === "id" ? ref.id : ref.kind === "path" ? ref.baseId : undefined;
  // restore: die ID gehört dem Papierkorb, nicht dem Laufwerk
  if (!baseId || p.action === "restore") return route(req, reply, ctx, ref, p.action);
  if (req.method !== "GET") await sichtbarOder404(ctx, baseId);
  try {
    return await route(req, reply, ctx, ref, p.action);
  } catch (err) {
    // Lesen: Ablehnung der Gegenstelle zu einer ID wie „nicht gefunden“ (wie Microsoft Graph)
    if (req.method === "GET" && err instanceof GraphError && err.intern && (err.status === 400 || err.status === 403)) throw NotFound();
    throw err;
  }
}

async function route(req: FastifyRequest, reply: FastifyReply, ctx: Ctx, ref: ItemRef, a: string) {
  const m = req.method;
  let mm: RegExpExecArray | null;

  if ((mm = /^search\(q='((?:[^']|'')*)'\)$/.exec(a)) && m === "GET") return search(req, ctx, ref, mm[1].replace(/''/g, "'"));
  if (a === "") {
    if (m === "GET") return getItem(req, ctx, ref);
    if (m === "PATCH") return updateItem(req, ctx, ref);
    if (m === "DELETE") {
      await ctx.oc.dav("DELETE", await davOf(ctx, ref), { headers: condHeaders(req) });
      return reply.code(204).send();
    }
  }
  if (a === "children" && m === "GET") return children(req, ctx, ref);
  if (a === "children" && m === "POST") return createFolder(req, reply, ctx, ref);
  if (a === "content" && m === "GET") return download(reply, ctx, await davOf(ctx, ref), req.headers.range);
  if (a === "content" && m === "PUT") return upload(req, reply, ctx, ref);
  if (a === "copy" && m === "POST") return copy(req, reply, ctx, ref);
  if (a === "createUploadSession" && m === "POST") return createUploadSession(req, ctx, ref);
  if (a === "versions" && m === "GET") return versions(req, ctx, ref);
  if ((mm = /^versions\/([^/]+)\/restoreVersion$/.exec(a)) && m === "POST") {
    const id = await itemIdOf(ctx, ref);
    await ctx.oc.dav("COPY", `/remote.php/dav/meta/${encSeg(id)}/v/${encSeg(mm[1])}`, {
      headers: { destination: ctx.oc.url(spacePath(id)), overwrite: "T" },
    });
    return reply.code(204).send();
  }
  if ((mm = /^versions\/([^/]+)\/content$/.exec(a)) && m === "GET") {
    const id = await itemIdOf(ctx, ref);
    return download(reply, ctx, `/remote.php/dav/meta/${encSeg(id)}/v/${encSeg(mm[1])}`, req.headers.range);
  }
  if (a === "thumbnails" && m === "GET") return thumbnails(ctx, ref);
  if (a === "preview" && m === "POST") return preview(req, ctx, ref);
  if (a === "delta" && m === "GET") return delta(req, ctx, ref);
  if (a === "restore" && m === "POST") return restoreFromTrash(req, ctx, ref);
  if (a === "invite" || a === "createLink" || a === "permissions" || a.startsWith("permissions/")) return sharing(req, reply, ctx, ref, a);
  throw new GraphError(m === "GET" ? 404 : 405, m === "GET" ? "itemNotFound" : "invalidRequest", "request.notSupported", { method: m, path: `…/${a}` });
}

async function driveAction(req: FastifyRequest, reply: FastifyReply, ctx: Ctx, a: string) {
  const m = req.method;
  let mm: RegExpExecArray | null;
  if (a === "" && m === "GET") return { "@odata.context": "$metadata#drives/$entity", ...normalizeDrive(await ctx.oc.graph<Obj>("GET", `/drives/${encSeg(await ctx.driveId())}`)) };
  if (a === "recent" && m === "GET") {
    const { entries } = await walk(ctx, spacePath(await ctx.driveId()));
    const files = entries.filter((e) => !e.isFolder).sort((x, y) => String(y.lastModified ?? "").localeCompare(String(x.lastModified ?? "")));
    const q = parseOData(req.query as Record<string, unknown>);
    const items = await Promise.all(files.slice(0, q.top ?? 25).map((e) => toItem(ctx, e)));
    return { "@odata.context": "$metadata#Collection(driveItem)", value: items };
  }
  if (a === "sharedWithMe" && m === "GET") {
    const r = await ctx.oc.graph<{ value?: Obj[] }>("GET", "/me/drive/sharedWithMe", undefined, "v1beta1");
    const driveId = await ctx.driveId();
    return { "@odata.context": "$metadata#Collection(driveItem)", value: (r.value ?? []).map((i) => normalizeLgItem(i, driveId, pub())) };
  }
  if ((mm = /^search\(q='((?:[^']|'')*)'\)$/.exec(a)) && m === "GET") return search(req, ctx, { kind: "root" }, mm[1].replace(/''/g, "'"));
  if (a === "recycleBin/items" && m === "GET") {
    const all = await ctx.oc.propfind(trashPath(await ctx.driveId()), 1);
    return {
      "@odata.context": "$metadata#Collection(recycleBinItem)",
      value: all.slice(1).map((e) => ({
        id: lastSeg(e.href),
        name: e.name,
        title: e.name,
        size: e.size ?? 0,
        deletedDateTime: e.trashDeletedAt ? new Date(e.trashDeletedAt).toISOString() : null,
        deletedFromLocation: e.trashOriginalLocation ?? null,
        folder: e.isFolder ? {} : undefined,
      })),
    };
  }
  if ((mm = /^recycleBin\/items\/([^/]+)$/.exec(a)) && m === "DELETE") {
    await ctx.oc.dav("DELETE", `${trashPath(await ctx.driveId())}/${encSeg(mm[1])}`);
    return reply.code(204).send();
  }
  throw NotFound("request.notSupported", { method: m, path: `…/${a}` });
}

const trashPath = (driveId: string) => `${DAV_SPACES}/trash-bin/${encSeg(driveId)}`;

// ---------------------------------------------------------------- Elemente

async function getItem(req: FastifyRequest, ctx: Ctx, ref: ItemRef) {
  const { self, children: kids } = await ctx.oc.list(await davOf(ctx, ref));
  if (!self) throw NotFound();
  const item = await toItem(ctx, self, { withDownloadUrl: true, childCount: kids.length });
  const q = parseOData(req.query as Record<string, unknown>);
  if (q.expand?.includes("children")) item.children = await Promise.all(kids.map((k) => toItem(ctx, k)));
  return { "@odata.context": "$metadata#driveItem/$entity", ...item };
}

/** OpenCloud 9 kennt /drives/{id}/root/children nicht (404, gemessen 02.11.2026); dann dauerhaft WebDAV. */
let lgRootChildren = true;

async function children(req: FastifyRequest, ctx: Ctx, ref: ItemRef) {
  if (ref.kind === "root" && lgRootChildren) {
    // Durchreichen an LibreGraph, sofern vorhanden
    const driveId = await ctx.driveId();
    try {
      const r = await ctx.oc.graph<{ value?: Obj[] }>("GET", `/drives/${encSeg(driveId)}/root/children`);
      return pageLocal(req, (r.value ?? []).map((i) => normalizeLgItem(i, driveId, pub())), "$metadata#Collection(driveItem)");
    } catch (e) {
      if (!(e instanceof GraphError) || (e.status !== 404 && e.status !== 405)) throw e;
      lgRootChildren = false;
    }
  }
  const { self, children: kids } = await ctx.oc.list(await davOf(ctx, ref));
  if (!self) throw NotFound();
  if (!self.isFolder) throw BadRequest("files.notAFolder");
  return pageLocal(req, await Promise.all(kids.map((k) => toItem(ctx, k))), "$metadata#Collection(driveItem)");
}

async function createFolder(req: FastifyRequest, reply: FastifyReply, ctx: Ctx, ref: ItemRef) {
  const b = bodyJson<{ name?: string; folder?: unknown; "@microsoft.graph.conflictBehavior"?: string }>(req);
  if (!b.name) throw BadRequest("request.missing", { name: "name" });
  if (b.folder === undefined) throw BadRequest("files.childrenOnlyFolders");
  const parent = await davOf(ctx, ref);
  const cb = b["@microsoft.graph.conflictBehavior"] ?? String((req.query as Obj)["@microsoft.graph.conflictBehavior"] ?? "fail");
  let name = b.name;
  if (await ctx.oc.stat(`${parent}/${encSeg(name)}`)) {
    if (cb === "fail") throw new GraphError(409, "nameAlreadyExists", "files.nameExists", { name });
    if (cb === "replace") await ctx.oc.dav("DELETE", `${parent}/${encSeg(name)}`);
    else if (cb === "rename") name = await freeName(ctx, parent, name);
  }
  const target = `${parent}/${encSeg(name)}`;
  await ctx.oc.dav("MKCOL", target);
  reply.code(201);
  return { "@odata.context": "$metadata#driveItem/$entity", ...(await toItem(ctx, await statOr404(ctx, target))) };
}

async function updateItem(req: FastifyRequest, ctx: Ctx, ref: ItemRef) {
  const b = bodyJson<{ name?: string; parentReference?: { id?: string; path?: string; driveId?: string } }>(req);
  const src = await davOf(ctx, ref);
  if (!b.name && !b.parentReference) return getItem(req, ctx, ref);
  let cur: DavEntry | undefined;
  const current = async () => (cur ??= await statOr404(ctx, src));
  let destParent: string;
  if (b.parentReference?.id) destParent = spacePath(b.parentReference.id);
  else if (b.parentReference?.path) destParent = await davFromGraphPath(ctx, b.parentReference.path);
  else if (ref.kind === "path") destParent = splitDav(src).parent;
  else {
    const e = await current();
    if (!e.parentId) throw BadRequest("files.parentUnknown");
    destParent = spacePath(e.parentId);
  }
  const name = b.name ?? (ref.kind === "path" ? splitDav(src).name : (await current()).name);
  const dest = `${destParent}/${encSeg(name)}`;
  const cb = String((req.query as Obj)["@microsoft.graph.conflictBehavior"] ?? "fail");
  await ctx.oc.dav("MOVE", src, { headers: { destination: ctx.oc.url(dest), overwrite: cb === "replace" ? "T" : "F", ...condHeaders(req) } });
  return { "@odata.context": "$metadata#driveItem/$entity", ...(await toItem(ctx, await statOr404(ctx, dest))) };
}

async function download(reply: FastifyReply, ctx: Ctx, dav: string, range?: string) {
  const res = await ctx.oc.dav("GET", dav, { headers: range ? { range } : {} });
  reply.code(res.status === 206 ? 206 : 200);
  for (const h of ["content-type", "content-length", "content-range", "etag", "last-modified", "content-disposition"]) {
    const v = res.headers.get(h);
    if (v) reply.header(h, v);
  }
  if (!res.body) return reply.send(Buffer.alloc(0));
  return reply.send(Readable.fromWeb(res.body as unknown as NodeReadableStream));
}

async function upload(req: FastifyRequest, reply: FastifyReply, ctx: Ctx, ref: ItemRef) {
  const zuGross = () => new GraphError(413, "requestTooLarge", "files.simpleUploadTooLarge");
  const len = contentLength(req);
  if (len !== undefined && len > MAX_SIMPLE_UPLOAD) throw zuGross();
  let target = await davOf(ctx, ref);
  const cb = String((req.query as Obj)["@microsoft.graph.conflictBehavior"] ?? "replace");
  const headers: Record<string, string> = { "content-type": String(req.headers["content-type"] ?? "application/octet-stream"), ...condHeaders(req) };
  if (ref.kind === "path") {
    if (cb === "fail") headers["if-none-match"] = "*";
    else if (cb === "rename") {
      const { parent, name } = splitDav(target);
      target = `${parent}/${encSeg(await freeName(ctx, parent, name))}`;
    }
  }
  let res: Response;
  if (req.body instanceof Readable) {
    // Datenstrom durchreichen; mit bekannter Länge bekommt OpenCloud ein Content-Length, sonst kommt er gestückelt an
    let ueber = false;
    const src = begrenzt(req.body, MAX_SIMPLE_UPLOAD, () => { ueber = true; return zuGross(); });
    if (len !== undefined) headers["content-length"] = String(len);
    try {
      res = await ctx.oc.dav("PUT", target, { headers, body: Readable.toWeb(src) as unknown as BodyInit });
    } catch (e) {
      if (ueber) throw zuGross(); // fetch meldet den Abbruch des Stroms nur als Netzfehler
      throw e;
    }
  } else {
    res = await ctx.oc.dav("PUT", target, { headers, body: asBody(bodyBuffer(req)) });
  }
  reply.code(res.status === 201 ? 201 : 200);
  return { "@odata.context": "$metadata#driveItem/$entity", ...(await toItem(ctx, await statOr404(ctx, target))) };
}

async function copy(req: FastifyRequest, reply: FastifyReply, ctx: Ctx, ref: ItemRef) {
  const b = bodyJson<{ name?: string; parentReference?: { id?: string; path?: string; driveId?: string } }>(req);
  const src = await davOf(ctx, ref);
  const cb = String((req.query as Obj)["@microsoft.graph.conflictBehavior"] ?? "fail");
  let entry: DavEntry | undefined;
  const cur = async () => (entry ??= await statOr404(ctx, src));
  let destParent: string;
  if (b.parentReference?.id) destParent = spacePath(b.parentReference.id);
  else if (b.parentReference?.path) destParent = await davFromGraphPath(ctx, b.parentReference.path);
  else if (ref.kind === "path") destParent = splitDav(src).parent;
  else {
    const e = await cur();
    if (!e.parentId) throw BadRequest("request.missing", { name: "parentReference" });
    destParent = spacePath(e.parentId);
  }
  let name = b.name ?? (ref.kind === "path" ? splitDav(src).name : (await cur()).name);
  if (cb === "rename") name = await freeName(ctx, destParent, name);
  const dest = `${destParent}/${encSeg(name)}`;
  // WebDAV COPY ist synchron; der Monitor meldet sofort das Ergebnis (Graph-Verhalten: 202 + Location).
  let mon;
  try {
    await ctx.oc.dav("COPY", src, { headers: { destination: ctx.oc.url(dest), overwrite: cb === "replace" ? "T" : "F" } });
    const e = await ctx.oc.stat(dest);
    mon = await createMonitor({ status: "completed", resourceId: e?.id });
  } catch (err) {
    if (!(err instanceof GraphError)) throw err;
    if (err.status === 404) throw err;
    mon = await createMonitor({ status: "failed", error: err.message });
  }
  return reply.code(202).header("location", `${pub()}/v1.0/monitor/${mon.id}`).send();
}

export async function monitorStatus(id: string) {
  const m = await getMonitor(id);
  if (!m) throw NotFound("files.monitorUnknown");
  return {
    "@odata.context": "$metadata#asyncJobStatus",
    operation: "ItemCopy",
    status: m.status,
    percentageComplete: m.status === "completed" ? 100 : 0,
    resourceId: m.resourceId ?? null,
    ...(m.error ? { error: { code: "copyFailed", message: m.error } } : {}),
  };
}

// ---------------------------------------------------------------- Upload-Sitzungen (TUS)

async function createUploadSession(req: FastifyRequest, ctx: Ctx, ref: ItemRef) {
  const b = bodyJson<{ item?: { "@microsoft.graph.conflictBehavior"?: string; name?: string; fileSize?: number } }>(req);
  const cb = b.item?.["@microsoft.graph.conflictBehavior"] ?? "replace";
  const dav = await davOf(ctx, ref);
  let parentDav: string;
  let name: string;
  if (ref.kind === "path") ({ parent: parentDav, name } = splitDav(dav));
  else {
    const e = await statOr404(ctx, dav);
    if (e.isFolder || !e.parentId) throw BadRequest("files.uploadSessionById");
    parentDav = spacePath(e.parentId);
    name = e.name;
  }
  let existed = !!(await ctx.oc.stat(`${parentDav}/${encSeg(name)}`));
  if (existed && cb === "fail") throw new GraphError(409, "nameAlreadyExists", "files.nameExists", { name });
  if (existed && cb === "rename") {
    name = await freeName(ctx, parentDav, name);
    existed = false;
  }
  const total = typeof b.item?.fileSize === "number" && b.item.fileSize > 0 ? b.item.fileSize : undefined;
  const base = {
    ownerId: ctx.caller.id, baseUrl: ctx.oc.access.baseUrl, driveId: await ctx.driveId(), parentDav, name, targetDav: `${parentDav}/${encSeg(name)}`, existed, total,
    tokenUserId: ctx.oc.access.userId ?? ctx.caller.id,
    ...(ctx.caller.app ? { app: ctx.caller.app.clientId } : {}),
    // Anmeldung des Anlegers: endet sie, nimmt die Sitzung nichts mehr an (wie bei den Anhang-Sitzungen der Mail)
    ...(typeof ctx.caller.claims.sid === "string" && ctx.caller.claims.sid ? { sid: ctx.caller.claims.sid } : {}),
    ...(typeof ctx.caller.claims.iat === "number" ? { iat: ctx.caller.claims.iat } : {}),
  };
  // Grösse bekannt: TUS-Upload sofort mit dem Token des Aufrufers anlegen. Die TUS-URL trägt ein eigenes Transfer-Token,
  // die Fragmente brauchen danach keinen Bearer mehr (Graph: uploadUrl funktioniert ohne Anmeldung, bis zu 1 Tag).
  const s = await createSession({ ...base, tusUrl: total !== undefined ? await tusCreate(ctx.oc, parentDav, name, total) : undefined });
  // Grösse unbekannt: TUS entsteht erst beim ersten Fragment, mit dem Token aus einer laufenden Anmeldung des Benutzers (tokenUserId).
  // Für Benutzer ohne übergebene Sitzung hält diese Instanz zusätzlich das Token des Aufrufers im Arbeitsspeicher.
  if (total === undefined && !ctx.oc.access.userId) {
    rememberToken(s.id, ctx.oc.access.token, Number(ctx.caller.claims.exp ?? 0) * 1000 || Date.now() + 5 * 60_000);
  }
  return {
    "@odata.context": "$metadata#microsoft.graph.uploadSession",
    uploadUrl: `${pub()}/v1.0/uploadSessions/${s.id}`,
    expirationDateTime: new Date(s.expires).toISOString(),
    nextExpectedRanges: ["0-"],
  };
}

/** TUS-Upload in OpenCloud anlegen; liefert die absolute TUS-URL (mit Transfer-Token). */
async function tusCreate(oc: OpenCloud, parentDav: string, name: string, total: number): Promise<string> {
  const res = await oc.dav("POST", parentDav, {
    headers: { "tus-resumable": "1.0.0", "upload-length": String(total), "upload-metadata": `filename ${Buffer.from(name).toString("base64")}` },
  });
  const loc = res.headers.get("location");
  if (!loc) throw Upstream("OpenCloud", meldung("upstream.tusNoLocation"));
  return new URL(loc, oc.url(parentDav)).toString();
}

/** Höchstgrösse eines TUS-PATCH (OpenCloud-Capability files.tus_support.max_chunk_size). */
const TUS_MAX_CHUNK = Number(process.env.OPENCLOUD_TUS_MAX_CHUNK ?? 10_000_000);

/** Fragment ohne Bearer an die TUS-URL; liefert die Antwort des letzten Teil-PATCH. */
async function tusPatch(s: UploadSession, start: number, buf: Buffer): Promise<Response> {
  let res: Response | undefined;
  for (let off = 0; off < buf.length || !res; off += TUS_MAX_CHUNK) {
    const part = buf.subarray(off, off + TUS_MAX_CHUNK);
    res = await http(s.tusUrl!, {
      method: "PATCH",
      headers: { "tus-resumable": "1.0.0", "upload-offset": String(start + off), "content-type": "application/offset+octet-stream" },
      body: asBody(part),
    });
    if (res.status === 404 || res.status === 410) throw NotFound("files.uploadSessionExpiredUpstream");
    if (res.status === 409) throw new GraphError(416, "invalidRange", "files.offsetMismatch", { offset: res.headers.get("upload-offset") ?? "?" });
    if (!res.ok) throw await upstreamError("OpenCloud", res);
  }
  return res;
}

/**
 * OpenCloud-Zugang für eine Upload-Sitzung ohne Anmeldung im Fragment: Token des Anlegers auf dieser Instanz (solange
 * gültig), sonst aus einer laufenden Anmeldung des Benutzers (jede Instanz, solange er angemeldet ist).
 */
async function sessionOpenCloud(s: UploadSession): Promise<{ access?: OpenCloudAccess; reason: string | Meldung }> {
  const token = tokenFor(s.id);
  if (token) return { access: { baseUrl: s.baseUrl, token }, reason: "" };
  try {
    // ältere Sitzungen ohne tokenUserId: der Anleger
    const a = await services().opencloudFor(s.tokenUserId ?? s.ownerId, s.app ? { app: s.app } : undefined);
    return { access: { ...a, baseUrl: s.baseUrl }, reason: "" };
  } catch (e) {
    // nicht (mehr) angemeldet: verständlicher Grund für den Graph-Fehler
    if (e instanceof GraphError && e.status === 403) return { reason: e.alsMeldung() };
    throw e;
  }
}

/** Grund, aus dem die Sitzung nichts mehr annehmen darf (sonst undefined). */
async function sitzungBeendet(s: UploadSession): Promise<string | undefined> {
  if (!s.app) return (await sessionEnded({ sub: s.ownerId, sid: s.sid, iat: s.iat })) ? "anmeldung beendet" : undefined;
  // Anwendung: es gibt keine Anmeldung des Benutzers. Der Zugang der Anwendung zum Zielbenutzer wird neu geprüft
  // (backend/opencloud-apptoken.ts fragt "enabled" höchstens alle paar Minuten nach); nur eine klare Absage beendet.
  try {
    await services().opencloudFor(s.tokenUserId ?? s.ownerId, { app: s.app });
    return undefined;
  } catch (e) {
    return e instanceof GraphError && e.status === 403 ? "konto gesperrt oder anwendung ohne zugriff" : undefined;
  }
}

export async function uploadFragment(req: FastifyRequest, reply: FastifyReply, sid: string) {
  const s = await getSession(sid);
  if (!s) throw NotFound("upload.sessionUnknown");
  // Die vorab berechtigte URL gilt bis zu 24 h – aber nicht über das Ende der Anmeldung hinaus, mit der sie entstand
  // (abgemeldet, Back-Channel-Logout, überall abgemeldet), und bei Anwendungen nicht für ein inzwischen gesperrtes Konto.
  const grund = await sitzungBeendet(s);
  if (grund) {
    if (s.tusUrl) await http(s.tusUrl, { method: "DELETE", headers: { "tus-resumable": "1.0.0" } }).catch(() => undefined);
    await dropSession(sid);
    req.log.info({ benutzer: s.ownerId, grund }, "Datei-Upload-Sitzung verworfen");
    throw Unauthorized("auth.sessionEnded");
  }
  if (req.method === "GET") return { expirationDateTime: new Date(s.expires).toISOString(), nextExpectedRanges: [`${s.offset}-`] };
  if (req.method === "DELETE") {
    if (s.tusUrl) await http(s.tusUrl, { method: "DELETE", headers: { "tus-resumable": "1.0.0" } }).catch(() => undefined);
    await dropSession(sid);
    return reply.code(204).send();
  }
  const cr = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(req.headers["content-range"] ?? ""));
  if (!cr) throw BadRequest("upload.contentRangeInvalid");
  const [start, end, total] = [Number(cr[1]), Number(cr[2]), Number(cr[3])];
  const len = end - start + 1;
  const cl = contentLength(req);
  if (end < start || end >= total || (cl !== undefined && cl !== len)) throw BadRequest("upload.fragmentLengthMismatch");
  if (s.total !== undefined && s.total !== total) throw BadRequest("upload.totalMismatch", { total, expected: s.total });
  if (start !== s.offset) throw new GraphError(416, "invalidRange", "upload.expectedOffset", { offset: s.offset });
  if (!s.tusUrl) {
    const oc = await sessionOpenCloud(s);
    if (!oc.access) {
      throw new GraphError(409, "uploadSessionIncomplete",
        "files.uploadSessionNoToken", { reason: oc.reason });
    }
    s.tusUrl = await tusCreate(new OpenCloud(oc.access), s.parentDav, s.name, total);
    s.total = total;
    await saveSession(s); // sofort merken: bricht das Fragment ab, entsteht beim nächsten Versuch kein zweiter TUS-Upload
  }
  // Das Fragment geht in Stücken von höchstens TUS_MAX_CHUNK weiter; nach jedem Stück wird der Stand gesichert, damit
  // ein abgebrochenes Fragment dort fortgesetzt werden kann, wo OpenCloud wirklich steht.
  const src = req.body instanceof Readable ? req.body : Readable.from([bodyBuffer(req)]);
  let res: Response | undefined;
  for await (const teil of stuecke(src, TUS_MAX_CHUNK, len)) {
    res = await tusPatch(s, s.offset, teil);
    s.offset += teil.length;
    const tusExp = Number(res.headers.get("upload-expires") ?? 0) * 1000;
    if (tusExp > 0 && tusExp < s.expires) s.expires = tusExp;
    if (s.offset < total) await saveSession(s);
  }
  if (!res) throw BadRequest("upload.fragmentLengthMismatch");
  if (s.offset >= total) {
    await dropSession(sid);
    reply.code(s.existed ? 200 : 201);
    // Mit einem Token des Benutzers das vollständige Element lesen, sonst aus den TUS-Antwortköpfen bilden
    const oc = await sessionOpenCloud(s).catch(() => ({ access: undefined }));
    const e = oc.access ? await new OpenCloud(oc.access).stat(s.targetDav).catch(() => undefined) : undefined;
    const entry: DavEntry = e ?? {
      href: s.targetDav,
      name: s.name,
      id: res.headers.get("oc-fileid") ?? undefined,
      etag: res.headers.get("oc-etag") ?? res.headers.get("etag") ?? undefined,
      size: total,
      lastModified: new Date().toISOString(),
      isFolder: false,
      spaceId: s.driveId,
    };
    return itemFromDav(entry, { driveId: entry.spaceId ?? s.driveId, publicUrl: pub(), baseUrl: s.baseUrl });
  }
  reply.code(202);
  return { expirationDateTime: new Date(s.expires).toISOString(), nextExpectedRanges: [`${s.offset}-`] };
}

// ---------------------------------------------------------------- Versionen, Vorschau, Delta, Suche, Papierkorb

async function versions(req: FastifyRequest, ctx: Ctx, ref: ItemRef) {
  const dav = await davOf(ctx, ref);
  const cur = await statOr404(ctx, dav);
  const id = cur.id ?? (await itemIdOf(ctx, ref));
  const all = await ctx.oc.propfind(`/remote.php/dav/meta/${encSeg(id)}/v`, 1);
  const user = cur.ownerName || cur.ownerId ? { user: { id: cur.ownerId ?? null, displayName: cur.ownerName ?? null } } : null;
  const older = all
    .filter((e) => !e.isFolder)
    .map((e) => ({ id: lastSeg(e.href), lastModifiedDateTime: e.lastModified ?? null, size: e.size ?? 0, lastModifiedBy: user }))
    .sort((x, y) => String(y.lastModifiedDateTime).localeCompare(String(x.lastModifiedDateTime)));
  const value = [{ id: "current", lastModifiedDateTime: cur.lastModified ?? null, size: cur.size ?? 0, lastModifiedBy: user }, ...older];
  return { "@odata.context": "$metadata#Collection(driveItemVersion)", value };
}

async function thumbnails(ctx: Ctx, ref: ItemRef) {
  const dav = await davOf(ctx, ref);
  const e = await statOr404(ctx, dav);
  if (e.isFolder) return { "@odata.context": "$metadata#Collection(thumbnailSet)", value: [] };
  const c = (e.etag ?? "").replace(/"/g, "");
  const t = (w: number) => ({ width: w, height: w, url: `${ctx.oc.url(dav)}?preview=1&x=${w}&y=${w}&a=1${c ? `&c=${encodeURIComponent(c)}` : ""}` });
  return { "@odata.context": "$metadata#Collection(thumbnailSet)", value: [{ id: "0", small: t(96), medium: t(176), large: t(800) }] };
}

async function delta(req: FastifyRequest, ctx: Ctx, ref: ItemRef) {
  const q = req.query as Obj;
  const { entries, childCount } = await walk(ctx, await davOf(ctx, ref));
  const cur: DeltaState = {};
  for (const e of entries) if (e.id) cur[e.id] = e.etag ?? e.lastModified ?? "";
  const token = typeof q.token === "string" ? q.token : undefined;
  let changed: DavEntry[] = entries;
  let deleted: string[] = [];
  if (token === "latest") changed = [];
  else if (token) {
    const old = decodeDeltaToken(token);
    changed = entries.filter((e) => e.id && old[e.id] !== cur[e.id]);
    deleted = Object.keys(old).filter((id) => !(id in cur));
  }
  const driveId = await ctx.driveId();
  const value: Obj[] = await Promise.all(changed.map((e) => toItem(ctx, e, { childCount: childCount.get(e.href) })));
  for (const id of deleted) value.push({ id, deleted: {}, parentReference: { driveId } });
  const link = new URL(`${pub()}${req.url.split("?")[0]}`);
  link.searchParams.set("token", encodeDeltaToken(cur));
  return { "@odata.context": "$metadata#Collection(driveItem)", value, "@odata.deltaLink": link.toString() };
}

async function search(req: FastifyRequest, ctx: Ctx, ref: ItemRef, qs: string) {
  const hits = await ctx.oc.search(await davOf(ctx, ref), qs);
  return pageLocal(req, await Promise.all(hits.map((h) => toItem(ctx, h))), "$metadata#Collection(driveItem)");
}

/** Suchanbieter für entityType "driveItem" (persönliches Laufwerk des Aufrufers), genutzt von POST /v1.0/search/query. */
export async function searchDrive(req: FastifyRequest, qs: string, from: number, size: number) {
  const ctx = await makeCtx(req, { kind: "me" });
  const hits = await ctx.oc.search(spacePath(await ctx.driveId()), qs);
  const items = await Promise.all(hits.slice(from, from + size).map((h) => toItem(ctx, h)));
  return {
    total: hits.length,
    moreResultsAvailable: from + size < hits.length,
    hits: items.map((it, i) => ({ hitId: String(it.id), rank: from + i + 1, summary: "", resource: { "@odata.type": "#microsoft.graph.driveItem", ...it } })),
  };
}

/** Frühere eigene Route für POST /search/query (driveItem); die gemeinsame Suche nutzt searchDrive(). */
export async function searchQuery(req: FastifyRequest) {
  const ctx = await makeCtx(req, { kind: "me" });
  const b = bodyJson<{ requests?: { entityTypes?: string[]; query?: { queryString?: string }; from?: number; size?: number }[] }>(req);
  if (!b.requests?.length) throw BadRequest("request.missing", { name: "requests" });
  const value = [];
  for (const r of b.requests) {
    if (!r.entityTypes?.length || r.entityTypes.some((t) => t !== "driveItem")) throw BadRequest("files.searchOnlyDriveItem");
    const qs = r.query?.queryString ?? "";
    const hits = await ctx.oc.search(spacePath(await ctx.driveId()), qs);
    const from = r.from ?? 0;
    const size = r.size ?? 25;
    const items = await Promise.all(hits.slice(from, from + size).map((h) => toItem(ctx, h)));
    value.push({
      searchTerms: qs.split(/\s+/).filter(Boolean),
      hitsContainers: [
        {
          total: hits.length,
          moreResultsAvailable: from + size < hits.length,
          hits: items.map((it, i) => ({ hitId: it.id, rank: from + i + 1, summary: "", resource: { "@odata.type": "#microsoft.graph.driveItem", ...it } })),
        },
      ],
    });
  }
  return { value };
}

async function restoreFromTrash(req: FastifyRequest, ctx: Ctx, ref: ItemRef) {
  if (ref.kind !== "id") throw BadRequest("files.restoreById");
  const b = bodyJson<{ name?: string; parentReference?: { id?: string } }>(req);
  const driveId = await ctx.driveId();
  const trash = await ctx.oc.propfind(trashPath(driveId), 1);
  const e = trash.slice(1).find((x) => lastSeg(x.href) === ref.id || x.id === ref.id);
  if (!e) throw NotFound("files.notInRecycleBin");
  const dest = b.parentReference?.id
    ? spacePath(b.parentReference.id, b.name ?? e.name)
    : spacePath(driveId, b.name && e.trashOriginalLocation ? e.trashOriginalLocation.replace(/[^/]*$/, b.name) : (e.trashOriginalLocation ?? e.name));
  await ctx.oc.dav("MOVE", `${trashPath(driveId)}/${encSeg(lastSeg(e.href))}`, { headers: { destination: ctx.oc.url(dest), overwrite: "F" } });
  return { "@odata.context": "$metadata#driveItem/$entity", ...(await toItem(ctx, await statOr404(ctx, dest))) };
}

// ---------------------------------------------------------------- Freigaben (LibreGraph v1beta1, durchgereicht)

async function sharing(req: FastifyRequest, reply: FastifyReply, ctx: Ctx, ref: ItemRef, a: string) {
  const id = await itemIdOf(ctx, ref);
  const driveId = driveOfItemId(id) ?? (await ctx.driveId());
  const base = `/drives/${encSeg(driveId)}/items/${encSeg(id)}`;
  const m = req.method;
  if (a === "invite" && m === "POST") return ctx.oc.graph("POST", `${base}/invite`, bodyJson(req), "v1beta1");
  if (a === "createLink" && m === "POST") {
    reply.code(201);
    return ctx.oc.graph("POST", `${base}/createLink`, bodyJson(req), "v1beta1");
  }
  if (a === "permissions" && m === "GET") {
    const r = await ctx.oc.graph<{ value?: Obj[] }>("GET", `${base}/permissions`, undefined, "v1beta1");
    return { "@odata.context": "$metadata#Collection(permission)", value: r.value ?? [] };
  }
  const pm = /^permissions\/([^/]+)$/.exec(a);
  if (pm) {
    const path = `${base}/permissions/${encSeg(pm[1])}`;
    if (m === "GET") return ctx.oc.graph("GET", path, undefined, "v1beta1");
    if (m === "PATCH") return ctx.oc.graph("PATCH", path, bodyJson(req), "v1beta1");
    if (m === "DELETE") {
      await ctx.oc.graph("DELETE", path, undefined, "v1beta1");
      return reply.code(204).send();
    }
  }
  throw new GraphError(405, "invalidRequest", "request.notSupported", { method: m, path: `…/${a}` });
}

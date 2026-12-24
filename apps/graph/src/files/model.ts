// Abbildung OpenCloud -> Microsoft-Graph-Ressourcen (drive, driveItem, permission, driveItemVersion).
import type { DavEntry } from "./opencloud.js";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** LibreGraph kennt personal/project/virtual/mountpoint; Graph kennt personal/business/documentLibrary. */
export function mapDriveType(t: unknown): string {
  switch (t) {
    case "personal": return "business";
    case "project": return "documentLibrary";
    default: return typeof t === "string" ? t : "business";
  }
}

export function normalizeDrive(d: Obj): Obj {
  const quota = isObj(d.quota) ? d.quota : {};
  const out: Obj = {
    id: d.id,
    name: d.name ?? null,
    description: d.description ?? null,
    driveType: mapDriveType(d.driveType),
    createdDateTime: d.createdDateTime ?? null,
    lastModifiedDateTime: d.lastModifiedDateTime ?? null,
    webUrl: d.webUrl ?? null,
    owner: d.owner ?? null,
    quota: {
      total: quota.total ?? null,
      used: quota.used ?? null,
      remaining: quota.remaining ?? null,
      deleted: quota.deleted ?? 0,
      state: quota.state ?? "normal",
    },
    "@idiotencloud.driveType": d.driveType ?? null,
  };
  if (isObj(d.root)) out.root = { id: d.root.id, eTag: d.root.eTag ?? null };
  return out;
}

/** driveItem aus LibreGraph auf Graph-Felder bringen. */
export function normalizeLgItem(i: Obj, driveId: string, publicUrl: string): Obj {
  const pr = isObj(i.parentReference) ? i.parentReference : {};
  const folder = isObj(i.folder) ? { childCount: (i.folder.childCount as number | undefined) ?? 0 } : undefined;
  const file = isObj(i.file) ? { mimeType: i.file.mimeType ?? "application/octet-stream", hashes: i.file.hashes ?? {} } : undefined;
  const eTag = (i.eTag as string | undefined) ?? null;
  const out: Obj = {
    id: i.id,
    name: i.name,
    size: i.size ?? 0,
    createdDateTime: i.createdDateTime ?? i.lastModifiedDateTime ?? null,
    lastModifiedDateTime: i.lastModifiedDateTime ?? null,
    eTag,
    cTag: i.cTag ?? eTag,
    webUrl: i.webUrl ?? null,
    parentReference: { driveId: pr.driveId ?? driveId, id: pr.id ?? null, path: pr.path ?? null },
    createdBy: i.createdBy ?? null,
    lastModifiedBy: i.lastModifiedBy ?? null,
  };
  if (folder) out.folder = folder;
  if (file) {
    out.file = file;
    out["@microsoft.graph.downloadUrl"] = downloadUrl(publicUrl, driveId, String(i.id));
  }
  if (isObj(i.remoteItem)) out.remoteItem = i.remoteItem;
  return out;
}

export function downloadUrl(publicUrl: string, driveId: string, itemId: string) {
  return `${publicUrl.replace(/\/$/, "")}/v1.0/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/content`;
}

function parentPath(driveId: string, relPath: string | undefined): string | null {
  if (relPath === undefined || relPath === "/") return null;
  const parts = relPath.split("/").filter(Boolean);
  parts.pop();
  return `/drives/${driveId}/root:${parts.length ? "/" + parts.join("/") : ""}`;
}

/** driveItem aus einem WebDAV-Eintrag. */
export function itemFromDav(e: DavEntry, opts: { driveId: string; publicUrl: string; baseUrl: string; withDownloadUrl?: boolean; childCount?: number }): Obj {
  const driveId = e.spaceId ?? opts.driveId;
  const user = e.ownerId || e.ownerName ? { user: { id: e.ownerId ?? null, displayName: e.ownerName ?? null } } : null;
  // Wurzel nur, wenn der Space selbst adressiert ist; ein Element über seine ID ("space!opaque") ist keine Wurzel
  const lastSeg = decodeURIComponent(e.href.replace(/\/$/, "").split("/").pop() ?? "");
  const isRoot = e.relPath === "/" && !lastSeg.includes("!");
  const out: Obj = {
    id: e.id ?? null,
    name: isRoot ? "root" : e.name,
    size: e.size ?? 0,
    createdDateTime: e.lastModified ?? null,
    lastModifiedDateTime: e.lastModified ?? null,
    eTag: e.etag ?? null,
    cTag: e.etag ? `c:${e.etag}` : null,
    webUrl: e.privateLink ?? (e.id ? `${opts.baseUrl.replace(/\/$/, "")}/f/${encodeURIComponent(e.id)}` : null),
    parentReference: { driveId, id: e.parentId ?? null, path: parentPath(driveId, e.relPath) },
    createdBy: user,
    lastModifiedBy: user,
  };
  if (isRoot) out.root = {};
  if (e.isFolder) out.folder = { childCount: opts.childCount ?? 0 };
  else {
    out.file = { mimeType: e.mimeType ?? "application/octet-stream", hashes: {} };
    if (opts.withDownloadUrl && e.id) out["@microsoft.graph.downloadUrl"] = downloadUrl(opts.publicUrl, driveId, e.id);
  }
  return out;
}

"use client";
// Adressen und Aktionen der Dateien-App gegen die Graph (über die Durchreiche).
import { graph, revalidate, toProxy } from "@/lib/graph";
import type { DriveItem, Permission } from "@/lib/types";

export const enc = encodeURIComponent;

/** Laufwerksbasis: eigenes Laufwerk oder /drives/{id}. */
export function driveBase(driveId?: string | null) {
  return driveId ? `/drives/${enc(driveId)}` : "/me/drive";
}

export function itemPath(driveId: string | null | undefined, itemId: string) {
  return `${driveBase(driveId)}/items/${enc(itemId)}`;
}

/** Pfad-Adressierung "/a/b" relativ zur Wurzel. */
export function pathRef(driveId: string | null | undefined, path: string) {
  const p = path.split("/").filter(Boolean).map(enc).join("/");
  return p ? `${driveBase(driveId)}/root:/${p}:` : `${driveBase(driveId)}/root`;
}

/** Laufwerk eines Elements (bei Freigaben im remoteItem). */
export function driveOf(it: DriveItem, fallback?: string | null): string | null {
  return it.remoteItem?.parentReference?.driveId ?? it.parentReference?.driveId ?? fallback ?? null;
}

export function contentUrl(it: DriveItem, driveId?: string | null) {
  const d = it.remoteItem?.parentReference?.driveId ?? it.parentReference?.driveId ?? driveId;
  const id = it.remoteItem?.id ?? it.id;
  if (it["@microsoft.graph.downloadUrl"]) return toProxy(it["@microsoft.graph.downloadUrl"]);
  return `/api/graph/v1.0${d ? `/drives/${enc(d)}` : "/me/drive"}/items/${enc(id)}/content`;
}

/** Relativer Pfad eines Elements aus parentReference.path ("/drives/x/root:/a/b" -> "/a/b"). */
export function relPath(p?: string | null): string {
  if (!p) return "";
  const i = p.indexOf("root:");
  return i < 0 ? "" : decodeURIComponent(p.slice(i + 5));
}

export async function createFolder(parentRef: string, name: string) {
  return graph<DriveItem>(`${parentRef}/children`, { method: "POST", body: { name, folder: {}, "@microsoft.graph.conflictBehavior": "rename" } });
}

export async function renameItem(driveId: string | null, id: string, name: string) {
  return graph<DriveItem>(itemPath(driveId, id), { method: "PATCH", body: { name } });
}

export async function moveItem(driveId: string | null, id: string, destId: string) {
  return graph<DriveItem>(itemPath(driveId, id), { method: "PATCH", body: { parentReference: { id: destId } } });
}

export async function deleteItem(driveId: string | null, id: string) {
  return graph(itemPath(driveId, id), { method: "DELETE" });
}

export async function restoreTrash(driveId: string | null, id: string) {
  return graph<DriveItem>(`${driveBase(driveId)}/items/${enc(id)}/restore`, { method: "POST", body: {} });
}

export async function purgeTrash(driveId: string | null, id: string) {
  return graph(`${driveBase(driveId)}/recycleBin/items/${enc(id)}`, { method: "DELETE" });
}

export async function createLink(driveId: string | null, id: string, type: "view" | "edit") {
  return graph<Permission>(`${itemPath(driveId, id)}/createLink`, { method: "POST", body: { type } });
}

export async function deletePermission(driveId: string | null, id: string, permId: string) {
  return graph(`${itemPath(driveId, id)}/permissions/${enc(permId)}`, { method: "DELETE" });
}

// Rollen der OpenCloud-Freigaben (LibreGraph unifiedRoles)
export const ROLE_VIEWER = "b1e2218d-eef8-4d4c-b82d-0f1a1b48f3b5";
export const ROLE_EDITOR_FILE = "2d00ce52-1fc2-4dbc-8b95-a73b73395f5a";
export const ROLE_EDITOR_FOLDER = "fb6c3e19-e378-47e5-b277-9732f9de6e21";

export async function invite(driveId: string | null, id: string, userIds: string[], role: string) {
  return graph(`${itemPath(driveId, id)}/invite`, {
    method: "POST",
    body: { recipients: userIds.map((objectId) => ({ objectId, "@libre.graph.recipient.type": "user" })), roles: [role] },
  });
}

export function refreshFiles() {
  return Promise.all([revalidate("/me/drive"), revalidate("/drives/")]);
}

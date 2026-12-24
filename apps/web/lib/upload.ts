"use client";
// Hochladen ins Laufwerk: kleine Dateien direkt (PUT …/content), grosse per Upload-Sitzung in Stücken
// mit Fortschritt (Graph: createUploadSession + PUT uploadUrl mit Content-Range).
import { graph, toProxy } from "./graph";
import type { DriveItem } from "./types";

const SIMPLE_MAX = 4 * 1024 * 1024;
const CHUNK = 5 * 320 * 1024 * 10; // 16 MiB, Vielfaches von 320 KiB wie bei Graph

export interface UploadOptions {
  /** Laufwerk ("me" = eigenes) */
  driveId?: string;
  /** Zielordner-ID; leer = Wurzel */
  parentId?: string;
  conflict?: "rename" | "replace" | "fail";
  onProgress?: (sent: number, total: number) => void;
  signal?: AbortSignal;
  /** abweichender Dateiname */
  name?: string;
}

const encName = (n: string) => encodeURIComponent(n).replace(/'/g, "%27");

function base(o: UploadOptions) {
  const d = !o.driveId || o.driveId === "me" ? "/me/drive" : `/drives/${encodeURIComponent(o.driveId)}`;
  return o.parentId ? `${d}/items/${encodeURIComponent(o.parentId)}` : `${d}/root`;
}

export async function uploadFile(file: Blob & { name?: string }, o: UploadOptions = {}): Promise<DriveItem> {
  const name = o.name ?? file.name ?? "Datei";
  const conflict = o.conflict ?? "rename";
  const b = base(o);
  if (file.size <= SIMPLE_MAX) {
    o.onProgress?.(0, file.size);
    const it = await graph<DriveItem>(`${b}:/${encName(name)}:/content?@microsoft.graph.conflictBehavior=${conflict}`, {
      method: "PUT",
      raw: file,
      headers: { "content-type": file.type || "application/octet-stream" },
      signal: o.signal,
    });
    o.onProgress?.(file.size, file.size);
    return it;
  }
  const s = await graph<{ uploadUrl: string }>(`${b}:/${encName(name)}:/createUploadSession`, {
    method: "POST",
    body: { item: { "@microsoft.graph.conflictBehavior": conflict, name, fileSize: file.size } },
    signal: o.signal,
  });
  const url = toProxy(s.uploadUrl);
  let offset = 0;
  let last: unknown;
  try {
    while (offset < file.size) {
      const end = Math.min(offset + CHUNK, file.size);
      last = await graph(url, {
        method: "PUT",
        raw: file.slice(offset, end),
        headers: { "content-range": `bytes ${offset}-${end - 1}/${file.size}`, "content-type": "application/octet-stream" },
        signal: o.signal,
        utc: false,
      });
      offset = end;
      o.onProgress?.(offset, file.size);
    }
  } catch (e) {
    await graph(url, { method: "DELETE", utc: false }).catch(() => undefined);
    throw e;
  }
  return last as DriveItem;
}

/** Leere Office-Datei anlegen (Euro-Office erzeugt beim ersten Öffnen das Dokument). */
export async function createEmptyFile(name: string, o: UploadOptions = {}): Promise<DriveItem> {
  return uploadFile(new Blob([], { type: "application/octet-stream" }), { ...o, name, conflict: "rename" });
}

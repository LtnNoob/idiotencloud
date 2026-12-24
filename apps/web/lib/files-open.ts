// Wohin ein Klick auf ein Dateielement führt (gemeinsame Adressen der Suite).
//  Ordner          -> /files?drive={driveId}&folder={itemId}
//  Office-Datei    -> /office/{driveId}/{itemId}          (Euro-Office eingebettet, preview-Weg der Graph)
//  Markdown (.md)  -> /notes?drive={driveId}&item={itemId}
//  sonst           -> /files?drive={driveId}&folder={parentId}&preview={itemId}
import type { DriveItem } from "./types";
import { extOf, isOfficeFile } from "./visual";

export function driveIdOf(it: DriveItem): string {
  return it.remoteItem?.parentReference?.driveId ?? it.parentReference?.driveId ?? "";
}

export function openItemHref(it: DriveItem): string {
  const target = it.remoteItem ?? it;
  const drive = encodeURIComponent(driveIdOf(it));
  const id = encodeURIComponent(target.id);
  if (target.folder) return `/files?drive=${drive}&folder=${id}`;
  if (isOfficeFile(target.name)) return `/office/${drive}/${id}`;
  if (extOf(target.name) === "md") return `/notes?drive=${drive}&item=${id}`;
  const parent = target.parentReference?.id ?? it.parentReference?.id;
  return `/files?drive=${drive}${parent ? `&folder=${encodeURIComponent(parent)}` : ""}&preview=${id}`;
}

// Ordner: Symbole (Pfade aus dem Entwurf), Reihenfolge der Standardordner, Baum.
import type { MailFolder } from "@/lib/types";

export const MAIL_ICONS = {
  inbox: "M22 12h-6l-2 3h-4l-2-3H2M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z",
  sentitems: "m22 2-7 20-4-9-9-4zM22 2 11 13",
  drafts: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z",
  archive: "M2 4a1 1 0 0 1 1-1h18a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1zM4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8M10 12h4",
  junkemail: "M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z",
  deleteditems: "M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6",
  folder: "M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z",
  flag: "M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1zM4 22v-7",
  reply: "m9 17-5-5 5-5M20 18v-2a4 4 0 0 0-4-4H4",
  replyAll: "m7 17-5-5 5-5M12 17l-5-5 5-5M22 18v-2a4 4 0 0 0-4-4H7",
  forward: "m15 17 5-5-5-5M4 18v-2a4 4 0 0 1 4-4h12",
  mail: "M2 6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2zm20 1-10 6L2 7",
  newMail: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z",
  filter: "M22 3H2l8 9.5V19l4 2v-8.5z",
} as const;

const ORDER = ["inbox", "drafts", "sentitems", "deleteditems", "junkemail", "archive", "outbox"];
export const FAVORITES = ["inbox", "sentitems", "drafts"];

export interface FolderNode extends MailFolder {
  children: FolderNode[];
  depth: number;
}

export function iconFor(f: MailFolder): string {
  return (f.wellKnownName && (MAIL_ICONS as Record<string, string>)[f.wellKnownName]) || MAIL_ICONS.folder;
}

export function sortFolders(list: MailFolder[]): MailFolder[] {
  return [...list].sort((a, b) => {
    const ia = a.wellKnownName ? ORDER.indexOf(a.wellKnownName) : -1;
    const ib = b.wellKnownName ? ORDER.indexOf(b.wellKnownName) : -1;
    if (ia >= 0 || ib >= 0) return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    return a.displayName.localeCompare(b.displayName);
  });
}

/**
 * Anzeigename: displayName aus der Graph. Die Graph benennt Standardordner nach mailboxSettings.language
 * (Exchange-Verhalten); der Katalog (folders.*) ist nur der Rückfall, wenn kein Name geliefert wird.
 */
export function folderName(f: MailFolder | undefined, t: (k: string) => string, has: (k: string) => boolean): string {
  if (!f) return "";
  if (f.displayName) return f.displayName;
  return f.wellKnownName && has(f.wellKnownName) ? t(f.wellKnownName) : "";
}

/** Zähler wie Outlook: Entwürfe = Anzahl, sonst ungelesene. */
export function countOf(f: MailFolder): { n: number; unread: boolean } {
  if (f.wellKnownName === "drafts") return { n: f.totalItemCount ?? 0, unread: false };
  if (f.wellKnownName === "sentitems" || f.wellKnownName === "deleteditems") return { n: 0, unread: false };
  return { n: f.unreadItemCount ?? 0, unread: f.wellKnownName === "inbox" };
}

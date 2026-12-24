// IMAP/MIME -> Graph-Schema (message, mailFolder, fileAttachment).
import { MailParser, simpleParser } from "mailparser";
import type { Readable } from "node:stream";
import type { FolderInfo, FolderStatus, RawMessage } from "./types.js";
import { text, type Schluessel } from "../i18n/index.js";
import {
  ROOT_FOLDER_ID,
  encodeAttachmentId,
  encodeConversationId,
  encodeFolderId,
  encodeMessageId,
} from "./ids.js";

// --- schmale Sicht auf mailparser (unabhängig von dessen Typversion)
export interface PAddr {
  address?: string;
  name: string;
  group?: PAddr[];
}
export interface PAddrObj {
  value: PAddr[];
  text?: string;
}
export interface PAttachment {
  content: Buffer;
  contentType: string;
  filename?: string;
  size: number;
  contentId?: string;
  cid?: string;
  contentDisposition?: string;
  related?: boolean;
}
export interface Parsed {
  subject?: string;
  from?: PAddrObj;
  to?: PAddrObj | PAddrObj[];
  cc?: PAddrObj | PAddrObj[];
  bcc?: PAddrObj | PAddrObj[];
  replyTo?: PAddrObj;
  date?: Date;
  messageId?: string;
  inReplyTo?: string;
  references?: string | string[];
  html: string | false;
  text?: string;
  textAsHtml?: string;
  attachments: PAttachment[];
  headers: Map<string, unknown>;
  headerLines: { key: string; line: string }[];
  priority?: string;
}

/**
 * Vollständig zerlegen (inkl. Anhangsinhalten). keepCidLinks: cid:-Verweise bleiben im HTML stehen (wie Graph);
 * sonst bettet mailparser Inline-Bilder als data:-URIs ein und ein umgeschriebener Entwurf trüge sie doppelt.
 */
export async function parseMime(source: Buffer): Promise<Parsed> {
  return (await simpleParser(source, { keepCidLinks: true })) as unknown as Parsed;
}

/**
 * Leicht zerlegen als Datenstrom: Kopf, Text und Anhangs-Metadaten, Anhangsinhalte werden nur gezählt.
 * Für grosse Nachrichten, die nur angezeigt werden (Speicher bleibt klein, egal wie gross die Anhänge sind).
 */
export function parseMimeLight(src: Readable): Promise<Parsed> {
  return new Promise((resolve, reject) => {
    const parser = new MailParser({ keepCidLinks: true } as never) as unknown as NodeJS.EventEmitter & NodeJS.WritableStream & { destroy(e?: Error): void };
    const out = { html: false, attachments: [], headers: new Map(), headerLines: [] } as unknown as Parsed;
    const pending: Promise<void>[] = [];
    parser.on("headers", (h: Map<string, unknown>) => { out.headers = h; });
    parser.on("headerLines", (l: Parsed["headerLines"]) => { out.headerLines = l; });
    parser.on("data", (d: Record<string, unknown> & { type: string; content?: Readable; release?: () => void }) => {
      if (d.type === "text") {
        out.html = (d.html as string | false | undefined) ?? false;
        out.text = d.text as string | undefined;
        out.textAsHtml = d.textAsHtml as string | undefined;
        return;
      }
      if (d.type !== "attachment" || !d.content) return;
      const meta = d;
      const att: PAttachment = {
        content: Buffer.alloc(0),
        contentType: String(meta.contentType ?? "application/octet-stream"),
        filename: meta.filename as string | undefined,
        size: 0,
        contentId: meta.contentId as string | undefined,
        cid: meta.cid as string | undefined,
        contentDisposition: meta.contentDisposition as string | undefined,
        related: meta.related as boolean | undefined,
      };
      out.attachments.push(att);
      pending.push(new Promise<void>((done) => {
        d.content!.on("data", (c: Buffer) => { att.size += c.length; });
        d.content!.once("end", () => { d.release?.(); done(); });
        d.content!.once("error", () => { d.release?.(); done(); });
      }));
    });
    parser.once("end", async () => {
      await Promise.all(pending);
      const h = out.headers;
      const set = (k: string, f: keyof Parsed) => { if (h.has(k)) (out as unknown as Record<string, unknown>)[f] = h.get(k); };
      set("subject", "subject"); set("from", "from"); set("to", "to"); set("cc", "cc"); set("bcc", "bcc");
      set("reply-to", "replyTo"); set("date", "date"); set("message-id", "messageId"); set("in-reply-to", "inReplyTo");
      set("references", "references"); set("priority", "priority");
      resolve(out);
    });
    parser.once("error", reject);
    src.once("error", (e: Error) => parser.destroy(e));
    src.pipe(parser);
  });
}

// --- Ordner
export const WELL_KNOWN: Record<string, string> = {
  "\\Inbox": "inbox",
  "\\Drafts": "drafts",
  "\\Sent": "sentitems",
  "\\Trash": "deleteditems",
  "\\Junk": "junkemail",
  "\\Archive": "archive",
};

export function wellKnownName(f: FolderInfo): string | null {
  if (f.path.toUpperCase() === "INBOX") return "inbox";
  // Postausgang gibt es nur, wenn der Server einen meldet (Mailcow legt keinen an); oberste Ebene wie bei Exchange
  if (f.path.toUpperCase() === "OUTBOX" && !f.specialUse) return "outbox";
  return (f.specialUse && WELL_KNOWN[f.specialUse]) || null;
}

export function parentPath(f: FolderInfo): string {
  const i = f.delimiter ? f.path.lastIndexOf(f.delimiter) : -1;
  return i < 0 ? "" : f.path.slice(0, i);
}

/** Anzeigenamen der Standardordner wie Exchange in der Sprache des Postfachs (IMAP-Namen in Mailcow sind englisch). */
const FOLDER_NAMES: Record<string, Schluessel> = {
  inbox: "folder.inbox",
  sentitems: "folder.sentitems",
  drafts: "folder.drafts",
  deleteditems: "folder.deleteditems",
  junkemail: "folder.junkemail",
  archive: "folder.archive",
  outbox: "folder.outbox",
};

export function folderDisplayName(f: FolderInfo, locale: string): string {
  const wk = wellKnownName(f);
  return wk && FOLDER_NAMES[wk] ? text(locale, FOLDER_NAMES[wk]) : f.name;
}

/** Sichtbarer Elternordner je Pfad und Zahl der Unterordner; einmal je Ordnerliste gebaut (linear statt quadratisch). */
export interface FolderIndex { parent: Map<string, string>; children: Map<string, number> }

/**
 * Nächster vorhandener Elternordner (""= oberste Ebene). Nicht wählbare Zwischenordner (\Noselect, z. B. "[Gmail]" bei
 * Google) fehlen in der Liste; ihre Unterordner hängen dann am nächsten vorhandenen Vorfahren statt unsichtbar zu
 * bleiben – nur im eigenen Namensraum. Ordner fremder/geteilter Namensräume (Freigaben, "Shared/…") behalten ihren
 * echten Elternpfad und erscheinen damit nicht im eigenen Baum.
 */
export function folderIndex(all: FolderInfo[]): FolderIndex {
  const paths = new Set(all.map((x) => x.path));
  const parent = new Map<string, string>();
  const children = new Map<string, number>();
  for (const f of all) {
    let p = parentPath(f);
    if (!f.foreign) while (p && !paths.has(p)) p = parentPath({ ...f, path: p });
    parent.set(f.path, p);
    if (paths.has(p)) children.set(p, (children.get(p) ?? 0) + 1);
  }
  return { parent, children };
}

export function graphFolder(f: FolderInfo, st: FolderStatus, idx: FolderIndex, locale = "de-DE") {
  const parent = idx.parent.get(f.path) ?? parentPath(f);
  return {
    id: encodeFolderId(f.path),
    displayName: folderDisplayName(f, locale),
    parentFolderId: parent ? encodeFolderId(parent) : ROOT_FOLDER_ID,
    childFolderCount: idx.children.get(f.path) ?? 0,
    unreadItemCount: st.unseen,
    totalItemCount: st.messages,
    isHidden: false,
    wellKnownName: wellKnownName(f),
  };
}

// --- Adressen
export type GraphRecipient = { emailAddress: { name: string; address: string } };

function flatAddrs(o: PAddrObj | PAddrObj[] | undefined): PAddr[] {
  if (!o) return [];
  const list = Array.isArray(o) ? o : [o];
  return list.flatMap((x) => x.value.flatMap((a) => (a.group ? a.group : [a])));
}

export function recipients(o: PAddrObj | PAddrObj[] | undefined): GraphRecipient[] {
  return flatAddrs(o)
    .filter((a) => a.address)
    .map((a) => ({ emailAddress: { name: a.name || a.address!, address: a.address! } }));
}

// --- Nachricht
const SYSTEM_KEYWORDS = /^(\\|\$)|^(NonJunk|Junk|NotJunk)$/i;

export function categoriesFromFlags(flags: string[]): string[] {
  return flags.filter((f) => !SYSTEM_KEYWORDS.test(f));
}

function stripHtml(h: string): string {
  return h.replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

/** Wichtigkeit aus Importance / X-Priority / Priority (mailparser liefert sie nicht zuverlässig). */
export function importanceOf(p: Parsed): "low" | "normal" | "high" {
  // mailparser fasst Importance/X-Priority zu "priority" (high|normal|low) zusammen; Rohzeilen als Rückfall
  const raw = (k: string) => p.headerLines.find((l) => l.key === k)?.line.replace(/^[^:]*:/, "") ?? "";
  const h = (k: string) => String(p.headers.get(k) ?? raw(k)).trim().toLowerCase();
  const imp = h("importance");
  if (imp === "high" || imp === "low") return imp;
  const xp = parseInt(h("x-priority"), 10);
  if (xp === 1 || xp === 2) return "high";
  if (xp === 4 || xp === 5) return "low";
  const pr = h("priority");
  if (pr === "urgent" || pr === "high") return "high";
  if (pr === "non-urgent" || pr === "low") return "low";
  return "normal";
}

export function referencesOf(p: Parsed): string[] {
  return p.references ? (Array.isArray(p.references) ? p.references : p.references.split(/\s+/).filter(Boolean)) : [];
}

export interface ConvertOpts {
  path: string;
  uidValidity: number;
  preferText?: boolean;
  withHeaders?: boolean;
}

export function graphMessage(raw: RawMessage, p: Parsed, o: ConvertOpts): Record<string, unknown> {
  const html = p.html || undefined;
  const text = p.text ?? (html ? stripHtml(html) : "");
  const body = o.preferText
    ? { contentType: "text", content: text }
    : { contentType: "html", content: html ?? p.textAsHtml ?? "" };
  const from = recipients(p.from)[0] ?? null;
  const senderHdr = p.headers.get("sender") as PAddrObj | undefined;
  const sender = (senderHdr && recipients(senderHdr)[0]) ?? from;
  const refs = referencesOf(p);
  const root = refs[0] ?? p.inReplyTo ?? p.messageId ?? `${o.path}/${raw.uid}`;
  const iso = raw.internalDate.toISOString();
  const msg: Record<string, unknown> = {
    "@odata.etag": `W/"${raw.modseq ?? raw.uid}"`,
    id: encodeMessageId(o.path, o.uidValidity, raw.uid),
    createdDateTime: iso,
    lastModifiedDateTime: iso,
    changeKey: String(raw.modseq ?? raw.uid),
    categories: categoriesFromFlags(raw.flags),
    receivedDateTime: iso,
    sentDateTime: (p.date ?? raw.internalDate).toISOString(),
    hasAttachments: p.attachments.some((a) => a.contentDisposition !== "inline" && !a.related),
    internetMessageId: p.messageId ?? null,
    subject: p.subject ?? "",
    bodyPreview: text.replace(/\s+/g, " ").trim().slice(0, 255),
    importance: importanceOf(p),
    parentFolderId: encodeFolderId(o.path),
    conversationId: encodeConversationId(root),
    isDeliveryReceiptRequested: false,
    isReadReceiptRequested: p.headers.has("disposition-notification-to"),
    isRead: raw.flags.includes("\\Seen"),
    isDraft: raw.flags.includes("\\Draft"),
    webLink: "",
    inferenceClassification: "focused",
    body,
    sender,
    from,
    toRecipients: recipients(p.to),
    ccRecipients: recipients(p.cc),
    bccRecipients: recipients(p.bcc),
    replyTo: recipients(p.replyTo),
    flag: { flagStatus: raw.flags.includes("\\Flagged") ? "flagged" : raw.flags.includes("$Completed") ? "complete" : "notFlagged" },
  };
  if (o.withHeaders) {
    msg.internetMessageHeaders = p.headerLines.map((h) => {
      const i = h.line.indexOf(":");
      return { name: i < 0 ? h.key : h.line.slice(0, i), value: i < 0 ? "" : h.line.slice(i + 1).replace(/\r?\n[ \t]+/g, " ").trim() };
    });
  }
  return msg;
}

export function graphAttachment(p: Parsed, index: number, date: Date, withContent: boolean) {
  const a = p.attachments[index];
  const out: Record<string, unknown> = {
    "@odata.type": "#microsoft.graph.fileAttachment",
    id: encodeAttachmentId(index),
    lastModifiedDateTime: date.toISOString(),
    name: a.filename ?? `anhang-${index + 1}`,
    contentType: a.contentType,
    size: a.size,
    isInline: a.contentDisposition === "inline" || !!a.related,
    contentId: a.cid ?? null,
    contentLocation: null,
  };
  if (withContent) out.contentBytes = a.content.toString("base64");
  return out;
}

"use client";
// Daten und Aktionen der Mail-App (nur über /api/graph). Jedes Postfach hat eine Basis: "/me" für das eigene,
// "/me/externalMailAccounts/{id}" für ein weiteres E-Mail-Konto, "/users/{postfach}" für ein freigegebenes Postfach
// (Graph-Weg für Freigaben) – dieselben Pfade darunter, Caches je Basis getrennt. In der Oberfläche hat jedes Postfach
// einen Schlüssel (null = eigenes, Konto-ID = weiteres Konto, "shared:<adresse>" = freigegeben), siehe baseOf().
import useSWR, { mutate as globalMutate } from "swr";
import useSWRInfinite from "swr/infinite";
import { graph, graphAll, toProxy, useGraph, type GraphError, type Page } from "@/lib/graph";
import type { Attachment, ExternalMailAccount, MailFolder, Message, SharedMailbox } from "@/lib/types";
import { sortFolders, type FolderNode } from "./folders";

export const LIST_SELECT = "id,subject,bodyPreview,from,toRecipients,receivedDateTime,isRead,isDraft,hasAttachments,flag,importance,conversationId,parentFolderId,inferenceClassification";
const PAGE = 25;

/** Basis des eigenen Postfachs */
export const OWN = "/me";
/** Basis eines weiteren E-Mail-Kontos */
export const externalBase = (accountId: string) => `/me/externalMailAccounts/${encodeURIComponent(accountId)}`;
/** Schlüssel-Präfix eines freigegebenen Postfachs ("shared:info@wolke.example") */
export const SHARED = "shared:";
export const sharedKey = (address: string) => `${SHARED}${address.toLowerCase()}`;
export const isSharedKey = (key?: string | null): key is string => !!key && key.startsWith(SHARED);
/** Adresse aus einem Schlüssel eines freigegebenen Postfachs */
export const sharedAddress = (key: string) => key.slice(SHARED.length);
/** Basis eines freigegebenen Postfachs (Graph: /users/{postfach}/…, bedient über die eigene Anmeldung und die Dovecot-ACL) */
export const sharedBase = (address: string) => `/users/${encodeURIComponent(address)}`;
const isSharedBase = (base: string) => base.startsWith("/users/");
/** Basis zu einem Postfach-Schlüssel (null/leer = eigenes Postfach) */
export const baseOf = (key?: string | null) => (!key ? OWN : isSharedKey(key) ? sharedBase(sharedAddress(key)) : externalBase(key));

async function loadTree(base: string): Promise<{ tree: FolderNode[]; flat: FolderNode[] }> {
  const flat: FolderNode[] = [];
  async function level(path: string, depth: number): Promise<FolderNode[]> {
    const list = sortFolders(await graphAll<MailFolder>(`${path}?$top=100`));
    const out: FolderNode[] = [];
    for (const f of list) {
      const node: FolderNode = { ...f, depth, children: [] };
      flat.push(node);
      if ((f.childFolderCount ?? 0) > 0) node.children = await level(`${base}/mailFolders/${encodeURIComponent(f.id)}/childFolders`, depth + 1);
      out.push(node);
    }
    return out;
  }
  const tree = await level(`${base}/mailFolders`, 0);
  return { tree, flat };
}

const foldersKey = (base: string) => (base === OWN ? "mail:folders" : `mail:folders:${base}`);

/**
 * Abfrage-Verhalten je Postfach: das eigene und freigegebene (beide Mailcow) regelmässig; ein weiteres Konto ohne
 * automatische Wiederholung (sonst sperrt der Anbieter nach Fehlanmeldungen das Konto bzw. die IP des RZ) und bei
 * Fehlerstatus gar nicht von selbst – neu nur per Knopf.
 */
export function pollingFor(base: string, quiet = false, interval = 60_000) {
  if (base === OWN || isSharedBase(base)) return { revalidateOnFocus: true, refreshInterval: interval };
  return quiet
    ? { revalidateOnFocus: false, refreshInterval: 0, shouldRetryOnError: false, revalidateOnReconnect: false }
    : { revalidateOnFocus: true, refreshInterval: interval, shouldRetryOnError: false };
}

export function useFolders(base: string = OWN, enabled = true, quiet = false) {
  return useSWR<{ tree: FolderNode[]; flat: FolderNode[] }, GraphError>(enabled ? foldersKey(base) : null, () => loadTree(base), pollingFor(base, quiet));
}

/** Weitere E-Mail-Konten des Benutzers (Einstellungen › Mail). */
export function useExternalAccounts() {
  return useGraph<Page<ExternalMailAccount>>("/me/externalMailAccounts", { refreshInterval: 120_000 });
}

/** Freigegebene Postfächer (Dovecot-ACL); die Graph leitet sie aus dem geteilten IMAP-Namensraum ab. */
export function useSharedMailboxes() {
  return useGraph<Page<SharedMailbox>>("/me/sharedMailboxes", { refreshInterval: 300_000 });
}

export type ListFilter = "all" | "unread" | "flagged" | "attachments";
const FILTERS: Record<ListFilter, string | undefined> = {
  all: undefined,
  unread: "isRead eq false",
  flagged: "flag/flagStatus eq 'flagged'",
  attachments: "hasAttachments eq true",
};

/** inference: Relevant/Sonstige im Posteingang – die Graph ordnet ein ($filter=inferenceClassification eq …). */
export function listPath(base: string, folderId: string, search: string, filter: ListFilter = "all", inference?: "focused" | "other") {
  const s = search.trim();
  const q = new URLSearchParams({ $top: String(PAGE), $select: LIST_SELECT });
  if (s) q.set("$search", `"${s.replace(/"/g, "")}"`);
  else q.set("$orderby", "receivedDateTime desc");
  const f = [FILTERS[filter], inference && !s ? `inferenceClassification eq '${inference}'` : undefined].filter(Boolean);
  if (f.length) q.set("$filter", f.join(" and "));
  return `${base}/mailFolders/${encodeURIComponent(folderId)}/messages?${q.toString()}`;
}

export function useMessageList(base: string, folderId: string | null, search: string, filter: ListFilter = "all", inference?: "focused" | "other", quiet = false) {
  return useSWRInfinite<Page<Message>, GraphError>(
    (i, prev) => {
      if (!folderId) return null;
      if (i === 0) return listPath(base, folderId, search, filter, inference);
      return prev?.["@odata.nextLink"] ? toProxy(prev["@odata.nextLink"]) : null;
    },
    (p: string) => graph<Page<Message>>(p),
    { revalidateFirstPage: true, persistSize: false, ...pollingFor(base, quiet, 30_000) },
  );
}

/** Verbindung eines weiteren Kontos neu prüfen (der einzige Weg, ein Konto mit Anmeldefehler wieder anzumelden). */
export async function retestAccount(accountId: string): Promise<ExternalMailAccount> {
  const a = await graph<ExternalMailAccount>(`/me/externalMailAccounts/${encodeURIComponent(accountId)}/test`, { method: "POST" });
  await globalMutate("/me/externalMailAccounts");
  return a;
}

export function useMessage(id: string | null, base: string = OWN) {
  return useSWR<Message, GraphError>(id ? `${base}/messages/${encodeURIComponent(id)}` : null, (p: string) => graph<Message>(p), { shouldRetryOnError: base === OWN });
}

export function useAttachments(id: string | null, enabled: boolean, base: string = OWN) {
  return useSWR<Page<Attachment>, GraphError>(
    id && enabled ? `${base}/messages/${encodeURIComponent(id)}/attachments?$select=id,name,contentType,size,isInline,contentId` : null,
    (p: string) => graph<Page<Attachment>>(p),
    { shouldRetryOnError: base === OWN },
  );
}

/** Alle Mail-Caches neu laden (Listen, Ordner, einzelne Nachrichten) – aller Postfächer. */
export function refreshMail() {
  return globalMutate((k) => typeof k === "string" && (k.startsWith("mail:folders") || k.startsWith("/me/mailFolders") || k.startsWith("/me/messages") || /^\/(me\/externalMailAccounts|users)\/[^/]+\/(mailFolders|messages)/.test(k)));
}

/** Listen-Caches lokal ändern (optimistisch), z. B. gelesen markieren oder entfernen. */
export function patchLists(fn: (m: Message) => Message | null) {
  return globalMutate(
    (k) => typeof k === "string" && k.includes("/mailFolders/") && k.includes("/messages"),
    (data: unknown) => {
      if (!data) return data;
      const pages = Array.isArray(data) ? (data as Page<Message>[]) : [data as Page<Message>];
      const next = pages.map((p) => (p && Array.isArray(p.value) ? { ...p, value: p.value.map(fn).filter(Boolean) as Message[] } : p));
      return Array.isArray(data) ? next : next[0];
    },
    { revalidate: false },
  );
}

/** Aktionen eines Postfachs (Basis "/me", "/me/externalMailAccounts/{id}" oder "/users/{postfach}"). */
export function mailApiFor(base: string) {
  const mid = (id: string) => `${base}/messages/${encodeURIComponent(id)}`;
  return {
    patch: (id: string, body: Partial<Message>) => graph<Message>(mid(id), { method: "PATCH", body }),
    /** Kennzeichen setzen (gelesen, Fähnchen, Relevant) ohne Antwortkörper: die Graph liest dann keinen Quelltext */
    mark: (id: string, body: Partial<Message>) => graph(mid(id), { method: "PATCH", body, headers: { prefer: "return=minimal" } }),
    move: (id: string, destinationId: string) => graph<Message>(`${mid(id)}/move`, { method: "POST", body: { destinationId } }),
    remove: (id: string) => graph(mid(id), { method: "DELETE" }),
    permanentDelete: (id: string) => graph(`${mid(id)}/permanentDelete`, { method: "POST" }),
    createReply: (id: string, kind: "reply" | "replyAll" | "forward") =>
      graph<Message>(`${mid(id)}/${kind === "reply" ? "createReply" : kind === "replyAll" ? "createReplyAll" : "createForward"}`, { method: "POST", body: {} }),
    createDraft: (m: Partial<Message>) => graph<Message>(`${base}/messages`, { method: "POST", body: m }),
    getMessage: (id: string) => graph<Message>(mid(id)),
    send: (id: string) => graph(`${mid(id)}/send`, { method: "POST" }),
    sendMail: (m: Partial<Message>) => graph(`${base}/sendMail`, { method: "POST", body: { message: m, saveToSentItems: true } }),
    attachments: (id: string) => graph<Page<Attachment>>(`${mid(id)}/attachments?$select=id,name,contentType,size,isInline,contentId`),
    addAttachment: (id: string, a: { name: string; contentType: string; contentBytes: string }) =>
      graph<Attachment>(`${mid(id)}/attachments`, { method: "POST", body: { "@odata.type": "#microsoft.graph.fileAttachment", ...a } }),
    removeAttachment: (id: string, attId: string) => graph(`${mid(id)}/attachments/${encodeURIComponent(attId)}`, { method: "DELETE" }),
    uploadSession: (id: string, name: string, size: number, contentType: string) =>
      graph<{ uploadUrl: string }>(`${mid(id)}/attachments/createUploadSession`, { method: "POST", body: { AttachmentItem: { attachmentType: "file", name, size, contentType } } }),
    /** Aktuelle ID eines (umgeschriebenen) Entwurfs über den Alias */
    currentId: async (id: string) => (await graph<Message>(`${mid(id)}?$select=id`)).id,
    createFolder: (parentId: string | null, displayName: string) =>
      graph<MailFolder>(parentId ? `${base}/mailFolders/${encodeURIComponent(parentId)}/childFolders` : `${base}/mailFolders`, { method: "POST", body: { displayName } }),
    renameFolder: (id: string, displayName: string) => graph<MailFolder>(`${base}/mailFolders/${encodeURIComponent(id)}`, { method: "PATCH", body: { displayName } }),
    deleteFolder: (id: string) => graph(`${base}/mailFolders/${encodeURIComponent(id)}`, { method: "DELETE" }),
    /** Relevant/Sonstige: diese Nachricht umstellen */
    classify: (id: string, v: "focused" | "other") => graph(mid(id), { method: "PATCH", body: { inferenceClassification: v }, headers: { prefer: "return=minimal" } }),
    /** Relevant/Sonstige: Absender-Regel für künftige Nachrichten (legt an oder ändert), je Postfach */
    alwaysClassify: (sender: { name?: string; address: string }, v: "focused" | "other") =>
      graph(`${base}/inferenceClassification/overrides`, { method: "POST", body: { classifyAs: v, senderEmailAddress: { name: sender.name ?? sender.address, address: sender.address } } }),
  };
}
export type MailApi = ReturnType<typeof mailApiFor>;

/** Aktionen des eigenen Postfachs */
export const mailApi = mailApiFor(OWN);

export const attachmentUrl = (messageId: string, attId: string, base: string = OWN) => `/api/graph/v1.0${base}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attId)}/$value`;

/** Datei als Base64 (für Anhänge bis 3 MB). */
export function fileToBase64(f: Blob): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(",")[1] ?? "");
    r.onerror = () => rej(r.error);
    r.readAsDataURL(f);
  });
}

export const SMALL_ATTACHMENT = 3 * 1024 * 1024;
const FRAGMENT = 3 * 1024 * 1024; // < 4 MB je Stück

/** Anhang an einen Entwurf hängen; liefert die neue Entwurfs-ID (Nachricht wird umgeschrieben). */
export async function attachFile(draftId: string, file: File, onProgress?: (sent: number, total: number) => void, api: MailApi = mailApi): Promise<string> {
  const type = file.type || "application/octet-stream";
  if (file.size < SMALL_ATTACHMENT) {
    await api.addAttachment(draftId, { name: file.name, contentType: type, contentBytes: await fileToBase64(file) });
    onProgress?.(file.size, file.size);
  } else {
    const s = await api.uploadSession(draftId, file.name, file.size, type);
    const url = toProxy(s.uploadUrl);
    for (let off = 0; off < file.size; off += FRAGMENT) {
      const end = Math.min(off + FRAGMENT, file.size);
      await graph(url, { method: "PUT", raw: file.slice(off, end), headers: { "content-range": `bytes ${off}-${end - 1}/${file.size}`, "content-type": "application/octet-stream" }, utc: false });
      onProgress?.(end, file.size);
    }
  }
  return api.currentId(draftId);
}

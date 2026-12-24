// Graph-message -> MIME (nodemailer MailComposer), Antworten/Weiterleiten wie Outlook in der Sprache des Postfachs.
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { BadRequest } from "../errors.js";
import { alleTexte, text } from "../i18n/index.js";
import { type GraphRecipient, type Parsed, importanceOf, recipients, referencesOf } from "./convert.js";
import { looksLikeHtml } from "./html.js";

export interface GraphAttachmentInput {
  "@odata.type"?: string;
  name?: string;
  contentType?: string;
  contentBytes?: string;
  isInline?: boolean;
  contentId?: string;
}

export interface GraphMessageInput {
  subject?: string;
  body?: { contentType?: string; content?: string };
  toRecipients?: GraphRecipient[];
  ccRecipients?: GraphRecipient[];
  bccRecipients?: GraphRecipient[];
  replyTo?: GraphRecipient[];
  importance?: string;
  categories?: string[];
  internetMessageHeaders?: { name: string; value: string }[];
  attachments?: GraphAttachmentInput[];
  isRead?: boolean;
  isReadReceiptRequested?: boolean;
  flag?: { flagStatus?: string };
  /** Absender (Senden als): nur das Postfach selbst oder ein freigegebenes Postfach des Aufrufers (routes/mail.ts fromOf) */
  from?: GraphRecipient;
}

/** Anhang in der Form für den Neubau (aus Graph-Eingabe oder einer bestehenden Mail). */
export interface ComposeAttachment {
  filename: string;
  content: Buffer;
  contentType?: string;
  cid?: string;
  inline?: boolean;
}

export interface ComposeOpts {
  from: { name?: string; address: string };
  keepBcc: boolean;
  messageId?: string;
  date?: Date;
  inReplyTo?: string;
  references?: string[];
  extraAttachments?: ComposeAttachment[];
}

type NmAddr = { name: string; address: string };
const addrs = (r?: GraphRecipient[]): NmAddr[] | undefined => {
  if (!r || r.length === 0) return undefined;
  return r.map((x) => {
    if (!x?.emailAddress?.address) throw BadRequest("mail.recipientNoAddress");
    return { name: x.emailAddress.name ?? "", address: x.emailAddress.address };
  });
};

export function attachmentsFromInput(list: GraphAttachmentInput[] | undefined): ComposeAttachment[] {
  return (list ?? []).map((a) => {
    if (a["@odata.type"] && a["@odata.type"] !== "#microsoft.graph.fileAttachment")
      throw BadRequest("mail.onlyFileAttachment");
    if (!a.name || typeof a.contentBytes !== "string") throw BadRequest("mail.attachmentFields");
    return {
      filename: a.name,
      content: Buffer.from(a.contentBytes, "base64"),
      contentType: a.contentType,
      cid: a.contentId,
      inline: a.isInline,
    };
  });
}

export async function compose(m: GraphMessageInput, o: ComposeOpts): Promise<Buffer> {
  const html = (m.body?.contentType ?? "text").toLowerCase() === "html";
  const atts = [...attachmentsFromInput(m.attachments), ...(o.extraAttachments ?? [])];
  const headers: Record<string, string> = {};
  for (const h of m.internetMessageHeaders ?? []) {
    if (!/^x-/i.test(h.name)) throw BadRequest("mail.onlyXHeaders", { name: h.name });
    headers[h.name] = h.value;
  }
  if (m.isReadReceiptRequested) headers["Disposition-Notification-To"] = o.from.address;
  const imp = (m.importance ?? "normal").toLowerCase();
  // MailComposer setzt "priority" nicht selbst (das macht nur der Mailer) – daher die Kopfzeilen direkt
  if (imp === "high") Object.assign(headers, { "X-Priority": "1 (Highest)", "X-MSMail-Priority": "High", Importance: "High" });
  if (imp === "low") Object.assign(headers, { "X-Priority": "5 (Lowest)", "X-MSMail-Priority": "Low", Importance: "Low" });
  const mail = {
    from: { name: o.from.name ?? "", address: o.from.address },
    to: addrs(m.toRecipients),
    cc: addrs(m.ccRecipients),
    bcc: addrs(m.bccRecipients),
    replyTo: addrs(m.replyTo),
    subject: m.subject ?? "",
    ...(html ? { html: m.body?.content ?? "" } : { text: m.body?.content ?? "" }),
    attachments: atts.map((a) => ({
      filename: a.filename,
      content: a.content,
      contentType: a.contentType,
      cid: a.cid,
      contentDisposition: a.inline ? ("inline" as const) : ("attachment" as const),
    })),
    messageId: o.messageId,
    date: o.date ?? new Date(),
    inReplyTo: o.inReplyTo,
    references: o.references && o.references.length ? o.references : undefined,
    headers,
    keepBcc: o.keepBcc,
  };
  const composer = new MailComposer(mail as unknown as ConstructorParameters<typeof MailComposer>[0]);
  const node = composer.compile() as unknown as { keepBcc?: boolean; build(cb: (err: Error | null, buf: Buffer) => void): void };
  node.keepBcc = o.keepBcc;
  return new Promise<Buffer>((res, rej) => node.build((err, buf) => (err ? rej(err) : res(buf))));
}

/** Bestehende (geparste) Mail als Graph-Eingabe, z. B. um einen Entwurf zu ändern oder zu senden. */
export function inputFromParsed(p: Parsed): { input: GraphMessageInput; attachments: ComposeAttachment[] } {
  return {
    input: {
      subject: p.subject ?? "",
      body: p.html ? { contentType: "html", content: p.html } : { contentType: "text", content: p.text ?? "" },
      toRecipients: recipients(p.to),
      ccRecipients: recipients(p.cc),
      bccRecipients: recipients(p.bcc),
      replyTo: recipients(p.replyTo),
      importance: importanceOf(p),
    },
    attachments: p.attachments.map((a) => ({
      filename: a.filename ?? "anhang",
      content: a.content,
      contentType: a.contentType,
      cid: a.cid,
      inline: a.contentDisposition === "inline" || !!a.related,
    })),
  };
}

// --- Antworten / Weiterleiten (Outlook: "AW:"/"WG:" deutsch, "RE:"/"FW:" englisch, je nach Sprache des Postfachs)
export type ReplyKind = "reply" | "replyAll" | "forward";

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Präfix-Muster: alle Übersetzungen aus den Katalogen plus die üblichen Kürzel */
const prefixRe = (k: "mail.replyPrefix" | "mail.forwardPrefix", extra: string[]) => {
  const alle = [...new Set([...alleTexte(k).map((p) => p.replace(/:\s*$/, "")), ...extra])];
  return new RegExp(`^(${alle.map(escRe).join("|")}):\\s*`, "i");
};

export function replySubject(subject: string, kind: ReplyKind, locale = "de-DE"): string {
  const s = subject.trim();
  const fwd = kind === "forward";
  const prefix = text(locale, fwd ? "mail.forwardPrefix" : "mail.replyPrefix");
  const re = fwd ? prefixRe("mail.forwardPrefix", ["WG", "FW", "FWD"]) : prefixRe("mail.replyPrefix", ["AW", "RE"]);
  return re.test(s) ? s.replace(re, `${prefix} `) : `${prefix} ${s}`;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const fmtList = (r: GraphRecipient[]) => r.map((x) => (x.emailAddress.name && x.emailAddress.name !== x.emailAddress.address ? `${x.emailAddress.name} <${x.emailAddress.address}>` : x.emailAddress.address)).join("; ");

/**
 * Datum im Zitatkopf wie Outlook: langes Datum + kurze Uhrzeit in Sprache und Zeitzone des Postfachs
 * ("Montag, 2. November 2026 11:05" / "Monday, November 2, 2026 11:05 AM"). Unbekannte Zone → Europe/Berlin.
 */
export function quoteDate(d: Date, locale: string, timeZone = "Europe/Berlin"): string {
  const fmt = (tz: string) => {
    const tag = new Intl.DateTimeFormat(locale, { dateStyle: "full", timeZone: tz }).format(d);
    const zeit = new Intl.DateTimeFormat(locale, { timeStyle: "short", timeZone: tz }).format(d);
    return `${tag} ${zeit}`;
  };
  try {
    return fmt(timeZone);
  } catch {
    return fmt("Europe/Berlin");
  }
}

export interface ReplyPlan {
  input: GraphMessageInput;
  inReplyTo?: string;
  references?: string[];
  attachments: ComposeAttachment[];
}

/**
 * Baut Antwort/Weiterleitung: Empfänger, Betreff, Bezüge (In-Reply-To/References), Zitat im Outlook-Stil.
 * `comment` und `message` wie bei Graph (/reply, /replyAll, /forward, /createReply …).
 */
export function buildReply(orig: Parsed, kind: ReplyKind, self: string, comment = "", message: GraphMessageInput = {}, locale = "de-DE", timeZone = "Europe/Berlin"): ReplyPlan {
  const lower = self.toLowerCase();
  const notSelf = (r: GraphRecipient) => r.emailAddress.address.toLowerCase() !== lower;
  const dedupe = (list: GraphRecipient[]) => {
    const seen = new Set<string>();
    return list.filter((r) => { const k = r.emailAddress.address.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  };
  const from = recipients(orig.from);
  const replyTo = recipients(orig.replyTo);
  const origTo = recipients(orig.to);
  const origCc = recipients(orig.cc);
  let to: GraphRecipient[] = [];
  let cc: GraphRecipient[] = [];
  if (kind === "reply") to = replyTo.length ? replyTo : from;
  if (kind === "replyAll") {
    to = dedupe([...(replyTo.length ? replyTo : from), ...origTo.filter(notSelf)]);
    cc = dedupe(origCc.filter(notSelf)).filter((c) => !to.some((t) => t.emailAddress.address.toLowerCase() === c.emailAddress.address.toLowerCase()));
  }
  if (message.toRecipients) to = message.toRecipients;
  if (message.ccRecipients) cc = message.ccRecipients;

  const header = [
    `<b>${esc(text(locale, "quote.from"))}</b> ${esc(fmtList(from))}`,
    `<b>${esc(text(locale, "quote.sent"))}</b> ${esc(quoteDate(orig.date ?? new Date(), locale, timeZone))}`,
    `<b>${esc(text(locale, "quote.to"))}</b> ${esc(fmtList(origTo))}`,
    ...(origCc.length ? [`<b>${esc(text(locale, "quote.cc"))}</b> ${esc(fmtList(origCc))}`] : []),
    `<b>${esc(text(locale, "quote.subject"))}</b> ${esc(orig.subject ?? "")}`,
  ].join("<br>\r\n");
  const commentHtml = looksLikeHtml(comment) ? comment : esc(comment).replace(/\r?\n/g, "<br>\r\n");
  const ownBody = message.body?.content
    ? (message.body.contentType ?? "text").toLowerCase() === "html" ? message.body.content : esc(message.body.content).replace(/\r?\n/g, "<br>\r\n")
    : commentHtml;
  const quoted = orig.html || orig.textAsHtml || esc(orig.text ?? "").replace(/\r?\n/g, "<br>\r\n");
  const html =
    `<html><body><div>${ownBody}</div>\r\n<hr style="display:inline-block;width:98%" tabindex="-1">\r\n` +
    `<div id="divRplyFwdMsg" dir="ltr">${header}</div>\r\n<br>\r\n<div>${quoted}</div></body></html>`;

  const refs = referencesOf(orig);
  const isFwd = kind === "forward";
  return {
    input: {
      ...message,
      subject: message.subject ?? replySubject(orig.subject ?? "", kind, locale),
      toRecipients: to,
      ccRecipients: cc,
      body: { contentType: "html", content: html },
    },
    inReplyTo: isFwd ? undefined : orig.messageId,
    references: orig.messageId ? [...refs, orig.messageId] : refs,
    attachments: isFwd ? inputFromParsed(orig).attachments : [],
  };
}

export function allRecipientAddresses(m: GraphMessageInput): string[] {
  return [...(m.toRecipients ?? []), ...(m.ccRecipients ?? []), ...(m.bccRecipients ?? [])].map((r) => r.emailAddress.address);
}

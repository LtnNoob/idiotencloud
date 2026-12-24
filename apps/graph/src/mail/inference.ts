// Relevant/Sonstige (inferenceClassification) wie Microsoft, aber nachvollziehbar und ohne Fremddienst:
// jede Nachricht bekommt "focused" oder "other" plus einen Grund (@idiotencloud.inferenceReason).
//
// Reihenfolge (erste passende Regel gewinnt):
//   1. message        – Nachricht selbst umgestellt (PATCH inferenceClassification, IMAP-Schlüsselwort $IcFocused/$IcOther)
//   2. override       – Regel für den Absender (/inferenceClassification/overrides), gilt für Mails ab ihrer Anlage
//   3. self/contact/replied – eigener Absender, Absender in den Kontakten, an ihn schon geschrieben (Gesendete Elemente)
//   4. header:<Name>  – Massenmail-Kopfzeilen (List-Unsubscribe, List-Id, Precedence bulk/list/junk, Auto-Submitted …)
//   5. automatedSender – Absender noreply@/no-reply@/donotreply@ …
//   6. organization   – gleiche Domain wie das Postfach
//   7. default        – alles andere ist relevant (wie Outlook bei Einzelmails)
// Persönliche Beziehung (3) schlägt Massenmail-Kopfzeilen (4), Massenmail schlägt Organisation (6): Benachrichtigungen
// der eigenen Dienste (Auto-Submitted) landen in Sonstige, ein Kollege über eine Liste bleibt relevant, wenn man ihm
// schon geschrieben hat.
//
// Kopfzeilen werden je UID einmal gelesen (BODY.PEEK[HEADER.FIELDS], im Speicher gemerkt, Kopfzeilen ändern sich nie);
// Kontakte und Empfänger aus "Gesendete Elemente" je Postfach für einige Minuten.
import addressparser from "nodemailer/lib/addressparser/index.js";
import { kv } from "../lib/store.js";
import type { MailBackend } from "./types.js";

export type Inference = "focused" | "other";
export interface Override {
  id: string;
  classifyAs: Inference;
  senderEmailAddress: { name: string; address: string };
  /** ab wann die Regel gilt (Anlage oder letzte Änderung), ISO */
  since: string;
}
export interface Verdict { value: Inference; reason: string }

export const KW_FOCUSED = "$IcFocused";
export const KW_OTHER = "$IcOther";
export const OVERRIDES_NS = "mail.inferenceOverrides";

/** Kopfzeilen, die für Einordnung und Personenliste gebraucht werden */
export const INFERENCE_FIELDS = [
  "from", "sender", "to", "cc", "list-unsubscribe", "list-id", "list-post", "list-help", "precedence", "auto-submitted",
  "x-auto-response-suppress", "feedback-id", "x-campaign", "x-campaign-id", "x-mailchimp-campaign", "x-mc-user",
  "x-newsletter", "x-autoreply", "x-autorespond",
];

const BULK_PRESENT = ["list-unsubscribe", "list-id", "list-post", "list-help", "feedback-id", "x-campaign", "x-campaign-id", "x-mailchimp-campaign", "x-mc-user", "x-newsletter", "x-autoreply", "x-autorespond"];
const AUTOMATED = /^(no-?reply|do-?not-?reply|donotreply|noreply-[\w.-]+|bounces?(\+[^@]*)?|newsletters?|mailer)$/i;

/** Aus den Kopfzeilen einer Nachricht abgeleitet (unveränderlich je UID). */
export interface Features {
  from?: string;
  fromName?: string;
  /** Massenmail-Kopfzeile, die gegriffen hat (z. B. "List-Unsubscribe") */
  bulk?: string;
  rcpt: { name: string; address: string }[];
}

/** Rohkopf (gefaltet) → Name (klein) → Werte */
export function parseHeaderBlock(raw: Buffer | string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const text = (Buffer.isBuffer(raw) ? raw.toString("utf8") : raw).split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, " ");
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    const v = line.slice(i + 1).trim();
    out.set(k, [...(out.get(k) ?? []), v]);
  }
  return out;
}

const NAMES: Record<string, string> = { "list-unsubscribe": "List-Unsubscribe", "list-id": "List-Id", "list-post": "List-Post", "list-help": "List-Help", "feedback-id": "Feedback-ID", precedence: "Precedence", "auto-submitted": "Auto-Submitted", "x-auto-response-suppress": "X-Auto-Response-Suppress" };
const headerName = (k: string) => NAMES[k] ?? k.replace(/(^|-)([a-z])/g, (_m, a: string, b: string) => a + b.toUpperCase()).replace(/^X-/i, "X-");

function addrs(v: string | undefined): { name: string; address: string }[] {
  if (!v) return [];
  try {
    const flat = (list: { name?: string; address?: string; group?: unknown[] }[]): { name: string; address: string }[] =>
      list.flatMap((a) => (a.group ? flat(a.group as never) : a.address ? [{ name: a.name ?? "", address: a.address.toLowerCase() }] : []));
    return flat(addressparser(v) as never);
  } catch {
    return [];
  }
}

export function featuresOf(h: Map<string, string[]>): Features {
  const first = (k: string) => h.get(k)?.[0];
  const from = addrs(first("from"))[0] ?? addrs(first("sender"))[0];
  let bulk: string | undefined;
  for (const k of BULK_PRESENT) if (h.has(k)) { bulk = headerName(k); break; }
  const prec = (first("precedence") ?? "").toLowerCase();
  if (!bulk && /^(bulk|list|junk)\b/.test(prec)) bulk = `Precedence: ${prec.split(/\s/)[0]}`;
  const auto = (first("auto-submitted") ?? "").toLowerCase();
  if (!bulk && auto && !/^no\b/.test(auto)) bulk = `Auto-Submitted: ${auto.split(/[\s;]/)[0]}`;
  const sup = (first("x-auto-response-suppress") ?? "").toLowerCase();
  if (!bulk && /\b(all|oof|autoreply)\b/.test(sup)) bulk = "X-Auto-Response-Suppress";
  return { from: from?.address, fromName: from?.name, bulk, rcpt: [...addrs(h.get("to")?.join(", ")), ...addrs(h.get("cc")?.join(", "))] };
}

export interface Known { reason: "self" | "contact" | "replied"; name?: string }

export interface InferenceCtx {
  owner: string;
  overrides: Override[];
  known: Map<string, Known>;
}

const domain = (a: string) => a.slice(a.lastIndexOf("@") + 1).toLowerCase();

/**
 * Einordnung einer Nachricht. flags: IMAP-Flags (für die Umstellung der Nachricht selbst), received: Eingang.
 */
export function classify(f: Features, flags: Iterable<string>, received: Date, c: InferenceCtx): Verdict {
  const fl = new Set(flags);
  if (fl.has(KW_OTHER)) return { value: "other", reason: "message" };
  if (fl.has(KW_FOCUSED)) return { value: "focused", reason: "message" };
  const from = f.from?.toLowerCase();
  if (from) {
    const o = c.overrides.find((x) => x.senderEmailAddress.address.toLowerCase() === from);
    if (o && received.getTime() >= Date.parse(o.since)) return { value: o.classifyAs, reason: "override" };
    const k = c.known.get(from);
    if (k) return { value: "focused", reason: k.reason };
  }
  if (f.bulk) return { value: "other", reason: `header:${f.bulk}` };
  if (from && AUTOMATED.test(from.slice(0, from.lastIndexOf("@")))) return { value: "other", reason: "automatedSender" };
  if (from && domain(from) === domain(c.owner)) return { value: "focused", reason: "organization" };
  return { value: "focused", reason: "default" };
}

// ---------------------------------------------------------------- Speicher
/** Merkmale je Nachricht (Schlüssel Postfach|Ordner|UIDVALIDITY|UID); begrenzt, älteste fliegen zuerst. */
const featureCache = new Map<string, Features>();
const FEATURE_MAX = Number(process.env.MAIL_INFERENCE_CACHE ?? 200_000);

function remember(k: string, f: Features) {
  featureCache.set(k, f);
  if (featureCache.size > FEATURE_MAX) featureCache.delete(featureCache.keys().next().value as string);
}

/** Merkmale vieler Nachrichten; nur unbekannte UIDs werden vom Server geholt. */
export async function featuresFor(mb: MailBackend, path: string, uidValidity: number, uids: number[], scope = mb.address): Promise<Map<number, Features>> {
  const key = (uid: number) => `${scope.toLowerCase()}|${path}|${uidValidity}|${uid}`;
  const out = new Map<number, Features>();
  const missing: number[] = [];
  for (const u of uids) {
    const f = featureCache.get(key(u));
    if (f) out.set(u, f);
    else missing.push(u);
  }
  if (missing.length) {
    for (const r of await mb.headerFields(path, missing, INFERENCE_FIELDS)) {
      const f = featuresOf(parseHeaderBlock(r.headers));
      remember(key(r.uid), f);
      out.set(r.uid, f);
    }
  }
  return out;
}

/** Merkmale aus einer schon geladenen Nachricht (Kopfzeilen aus mailparser) – ohne weiteren Abruf. */
export function featuresFromLines(lines: { key: string; line: string }[]): Features {
  return featuresOf(parseHeaderBlock(lines.map((l) => l.line).join("\r\n")));
}

// ---------------------------------------------------------------- Absender-Regeln (KvStore je Postfach)
export async function loadOverrides(mailbox: string): Promise<Override[]> {
  return (await kv().get<Override[]>(OVERRIDES_NS, mailbox.toLowerCase())) ?? [];
}
export async function saveOverrides(mailbox: string, list: Override[]): Promise<void> {
  await kv().put(OVERRIDES_NS, mailbox.toLowerCase(), list);
}

// ---------------------------------------------------------------- bekannte Personen (Kontakte, Gesendet)
interface KnownEntry { at: number; ttl: number; known: Map<string, Known> }
const knownCache = new Map<string, KnownEntry>();
const KNOWN_TTL = 5 * 60_000;
/** so viele der neuesten gesendeten Nachrichten zählen für "schon geschrieben" */
export const SENT_WINDOW = Number(process.env.MAIL_INFERENCE_SENT_WINDOW ?? 2000);

export function cachedKnown(mailbox: string): Map<string, Known> | undefined {
  const e = knownCache.get(mailbox.toLowerCase());
  return e && Date.now() - e.at < e.ttl ? e.known : undefined;
}
export function storeKnown(mailbox: string, known: Map<string, Known>, ok: boolean) {
  knownCache.set(mailbox.toLowerCase(), { at: Date.now(), ttl: ok ? KNOWN_TTL : 60_000, known });
}
/** Nach dem Senden: Empfänger gelten sofort als "schon geschrieben". */
export function noteRecipients(mailbox: string, rcpt: string[]) {
  const k = cachedKnown(mailbox);
  if (!k) return;
  for (const a of rcpt) if (!k.has(a.toLowerCase())) k.set(a.toLowerCase(), { reason: "replied" });
}
/** Für Tests und nach Änderungen an Kontakten. */
export function forgetKnown(mailbox?: string) {
  if (mailbox) knownCache.delete(mailbox.toLowerCase());
  else knownCache.clear();
}

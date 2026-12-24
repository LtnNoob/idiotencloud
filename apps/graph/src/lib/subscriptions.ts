// Änderungsbenachrichtigungen wie Microsoft Graph (/subscriptions):
// - Anlegen prüft notificationUrl (und lifecycleNotificationUrl) mit validationToken (200 + Token als text/plain, binnen 10 s)
// - Änderungen kommen aus zwei Quellen: notifyChange() der Bereiche und der Hintergrund-Abgleich
//   (subscription-watcher.ts), der auch Änderungen von außen (SOGo, Thunderbird, Handy, IMAP) erkennt
// - Zustellung über eine dauerhafte Warteschlange im KvStore mit Wiederholung (exponentielles Backoff, bis 4 h);
//   wer dann noch nicht angenommen hat, bekommt die Lebenszyklus-Meldung "missed"
// - Lebenszyklus-Meldungen an lifecycleNotificationUrl: reauthorizationRequired, subscriptionRemoved, missed
// - Abos liegen dauerhaft im KvStore (Namensraum "subscriptions"); MemoryStore bleibt für Tests
import { randomUUID } from "node:crypto";
import { webhookFetch } from "./netguard.js";
import { kv } from "./store.js";

export interface Subscription {
  id: string;
  ownerId: string;
  resource: string;
  changeType: string; // "created,updated,deleted"
  notificationUrl: string;
  lifecycleNotificationUrl?: string;
  clientState?: string;
  expirationDateTime: string;
  applicationId?: string;
  creatorId: string;
  latestSupportedTlsVersion: string;
  /** Intern: Angaben für den synthetischen Aufrufer des Hintergrund-Abgleichs (beim Anlegen gespeichert). */
  owner?: { username: string; email?: string; name?: string; mailbox?: string; app?: { clientId: string; roles: string[] } };
  /** Intern: reauthorizationRequired wurde gemeldet; Abgleich ruht bis POST /subscriptions/{id}/reauthorize. */
  needsReauth?: boolean;
}

export interface SubscriptionStore {
  create(s: Subscription): Promise<void>;
  get(id: string): Promise<Subscription | undefined>;
  list(ownerId: string): Promise<Subscription[]>;
  update(s: Subscription): Promise<void>;
  delete(id: string): Promise<void>;
  all(): Promise<Subscription[]>;
}

export class MemoryStore implements SubscriptionStore {
  private m = new Map<string, Subscription>();
  async create(s: Subscription) { this.m.set(s.id, s); }
  async get(id: string) { return this.m.get(id); }
  async list(ownerId: string) { return [...this.m.values()].filter((s) => s.ownerId === ownerId); }
  async update(s: Subscription) { this.m.set(s.id, s); }
  async delete(id: string) { this.m.delete(id); }
  async all() { return [...this.m.values()]; }
}

/** Abos im gemeinsamen KvStore (überlebt Neustarts, gilt für alle Instanzen). kv() wird je Aufruf gelesen. */
export class KvSubscriptionStore implements SubscriptionStore {
  static readonly NS = "subscriptions";
  /** Einträge verfallen einen Tag nach Ablauf von selbst (Aufräumen übernimmt sonst der Abgleich). */
  private ttl(s: Subscription) {
    return Math.max(60, Math.ceil((Date.parse(s.expirationDateTime) - Date.now()) / 1000) + 86400);
  }
  async create(s: Subscription) { await kv().put(KvSubscriptionStore.NS, s.id, s, this.ttl(s)); }
  async get(id: string) { return kv().get<Subscription>(KvSubscriptionStore.NS, id); }
  async list(ownerId: string) { return (await this.all()).filter((s) => s.ownerId === ownerId); }
  async update(s: Subscription) { await kv().put(KvSubscriptionStore.NS, s.id, s, this.ttl(s)); }
  async delete(id: string) { await kv().delete(KvSubscriptionStore.NS, id); }
  async all() { return (await kv().list<Subscription>(KvSubscriptionStore.NS)).map((e) => e.value); }
}

let store: SubscriptionStore = new KvSubscriptionStore();
export const setSubscriptionStore = (s: SubscriptionStore) => { store = s; };
export const subscriptionStore = () => store;

/** Höchstlaufzeit ohne genauere Zuordnung (Graph: To Do und Standard 4230 Minuten). */
export const MAX_MINUTES = 4230;

/** Höchstlaufzeit je Ressource wie Graph (Outlook-Nachrichten/Termine/Kontakte 10080, Dateien 42300, Verzeichnis 41760). */
export function maxMinutesFor(resource: string): number {
  const r = normResource(resource);
  if (/\/todo\//.test(r)) return 4230;
  if (/(^|\/)(messages|events|contacts)$/.test(r)) return 10080;
  if (/(^|\/)(drive|drives)(\/|$)/.test(r)) return 42300;
  if (/^(users|groups)$/.test(r)) return 41760;
  return MAX_MINUTES;
}

export type Fetch = typeof fetch;
/** Standard: webhookFetch (Netzschutz beim Verbinden, siehe netguard.ts); Tests ersetzen ihn mit setFetch. */
let doFetch: Fetch = webhookFetch as Fetch;
export const setFetch = (f: Fetch) => { doFetch = f; };

const envNum = (name: string, def: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : def;
};

export async function validateEndpoint(url: string): Promise<boolean> {
  const token = randomUUID();
  const u = new URL(url);
  u.searchParams.set("validationToken", token);
  try {
    const r = await doFetch(u, { method: "POST", headers: { "content-type": "text/plain" }, signal: AbortSignal.timeout(10_000) });
    return r.status === 200 && (await r.text()).trim() === token;
  } catch {
    return false;
  }
}

/** Ressourcenpfad vereinheitlichen: ohne führenden Schrägstrich, ohne v1.0/, ohne Abfrage, users('x') -> users/x. */
export function normResource(p: string) {
  return p
    .split("?")[0]
    .replace(/^\/+/, "")
    .replace(/^v1\.0\//i, "")
    .replace(/\(\s*'([^']*)'\s*\)/g, "/$1")
    .replace(/\/+$/, "");
}

/** Ressourcenpfad eines Abos passt auf eine geänderte Ressource (z. B. "me/messages" auf "users/<id>/messages/<mid>"). */
export function matches(sub: Subscription, ownerId: string, resourcePath: string) {
  const norm = (p: string) => normResource(p).replace(/^me\//i, `users/${sub.ownerId}/`).toLowerCase();
  const want = norm(sub.resource);
  return ownerId === sub.ownerId && norm(resourcePath).startsWith(want);
}

export interface ChangeNotification {
  subscriptionId: string;
  subscriptionExpirationDateTime: string;
  changeType: "created" | "updated" | "deleted";
  resource: string;
  resourceData: Record<string, unknown> & { "@odata.type": string; "@odata.id": string; id: string };
  clientState: string | null;
  tenantId: string;
}

export const TENANT_ID = "idiotencloud";

export function changeNotification(s: Subscription, changeType: ChangeNotification["changeType"], resource: string, odataType: string, id: string, etag?: string): ChangeNotification {
  const res = resource.replace(/^\/+/, "");
  return {
    subscriptionId: s.id,
    subscriptionExpirationDateTime: s.expirationDateTime,
    changeType,
    resource: res,
    resourceData: { "@odata.type": odataType, "@odata.id": res, ...(etag ? { "@odata.etag": etag } : {}), id },
    clientState: s.clientState ?? null,
    tenantId: TENANT_ID,
  };
}

// ---------------------------------------------------------------- Zustellung mit Wiederholung
interface Pending {
  id: string;
  subId: string;
  url: string;
  body: unknown;
  attempts: number;
  /** frühester nächster Versuch (ms) */
  next: number;
  /** erster Versuch (ms) – nach SUBSCRIPTION_RETRY_HOURS wird aufgegeben */
  first: number;
  lifecycle?: boolean;
}
export const OUTBOX_NS = "subscription-outbox";

/** Wartezeit vor Versuch n+1: 30 s, 1 min, 2 min … höchstens 1 h (Graph: exponentielles Backoff bis 4 h). */
export const backoffMs = (attempts: number) => Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 3_600_000);

async function attempt(p: Pending, now: number): Promise<boolean> {
  try {
    const r = await doFetch(p.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(p.body),
      signal: AbortSignal.timeout(envNum("SUBSCRIPTION_DELIVERY_TIMEOUT_MS", 10_000)),
    });
    await r.body?.cancel().catch(() => undefined);
    if (r.status >= 200 && r.status < 300) {
      await kv().delete(OUTBOX_NS, p.id);
      return true;
    }
  } catch { /* gilt als Fehlschlag */ }
  p.attempts++;
  if (now - p.first >= envNum("SUBSCRIPTION_RETRY_HOURS", 4) * 3_600_000) {
    await kv().delete(OUTBOX_NS, p.id);
    if (!p.lifecycle) {
      const s = await store.get(p.subId);
      if (s) await sendLifecycle(s, "missed");
    }
    return false;
  }
  p.next = now + backoffMs(p.attempts);
  await kv().put(OUTBOX_NS, p.id, p, 6 * 3600 + envNum("SUBSCRIPTION_RETRY_HOURS", 4) * 3600);
  return false;
}

/** Meldung in die Warteschlange legen und sofort zustellen; misslingt es, übernimmt retryPending(). */
export async function deliver(s: Subscription, url: string, value: unknown[], lifecycle = false): Promise<boolean> {
  const now = Date.now();
  const p: Pending = { id: `${s.id}:${now}:${randomUUID()}`, subId: s.id, url, body: { value }, attempts: 0, next: now, first: now, lifecycle };
  await kv().put(OUTBOX_NS, p.id, p, 6 * 3600 + envNum("SUBSCRIPTION_RETRY_HOURS", 4) * 3600);
  return attempt(p, now);
}

/** Fällige Wiederholungen zustellen (vom Hintergrund-Abgleich aufgerufen). */
export async function retryPending(now = Date.now()) {
  let sent = 0;
  for (const { value: p } of await kv().list<Pending>(OUTBOX_NS)) {
    if (p.next > now) continue;
    if (await attempt(p, now)) sent++;
  }
  return sent;
}

export type LifecycleEvent = "reauthorizationRequired" | "subscriptionRemoved" | "missed";

/** Lebenszyklus-Meldung wie Graph an lifecycleNotificationUrl (ohne URL: nichts). */
export async function sendLifecycle(s: Subscription, event: LifecycleEvent) {
  if (!s.lifecycleNotificationUrl) return false;
  return deliver(s, s.lifecycleNotificationUrl, [{
    subscriptionId: s.id,
    subscriptionExpirationDateTime: s.expirationDateTime,
    tenantId: TENANT_ID,
    clientState: s.clientState ?? null,
    lifecycleEvent: event,
  }], true);
}

/** Abo samt Abgleich-Zustand und offenen Zustellungen entfernen. */
export async function removeSubscription(id: string) {
  await store.delete(id);
  await kv().delete("subscription-state", id);
  for (const e of await kv().list<Pending>(OUTBOX_NS, `${id}:`)) await kv().delete(OUTBOX_NS, e.key);
}

/** Aktive (nicht abgelaufene) Abos, die eine Änderungsart melden wollen. */
export const wants = (s: Subscription, changeType: string, now = Date.now()) =>
  Date.parse(s.expirationDateTime) > now && s.changeType.split(",").includes(changeType);

/** Von den Bereichen aufzurufen, wenn sich etwas geändert hat. */
export async function notifyChange(ownerId: string, resourcePath: string, changeType: "created" | "updated" | "deleted", resourceId: string, odataType: string) {
  const subs = (await store.all()).filter((s) => wants(s, changeType) && matches(s, ownerId, resourcePath));
  await Promise.all(subs.map((s) => deliver(s, s.notificationUrl, [changeNotification(s, changeType, resourcePath, odataType, resourceId)])));
  return subs.length;
}

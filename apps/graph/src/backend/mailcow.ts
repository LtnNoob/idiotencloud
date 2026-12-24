// Mailcow-REST-API (X-API-Key): Postfächer lesen, App-Passwörter der Graph anlegen/lesen/löschen.
// Mailcow antwortet auch bei Fehlern oft mit HTTP 200 und [{ type: "danger", msg: … }] – das wird hier ausgewertet.
import { Upstream } from "../errors.js";
import { meldung } from "../i18n/index.js";

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface McMailbox {
  username: string;
  active: number | string;
  name?: string;
  authsource?: string;
}

export interface McAppPassword {
  id: number;
  name: string;
  mailbox: string;
  active: number;
  imap_access: number;
  smtp_access: number;
  dav_access: number;
  sieve_access: number;
  eas_access?: number;
  pop3_access?: number;
}

/** Kontingent und Belegung eines Postfachs (Mailcow get/mailbox/all). */
export interface McMailboxUsage {
  username: string;
  name: string;
  active: boolean;
  /** Bytes, 0 = unbegrenzt */
  quota: number | null;
  quotaUsed: number | null;
  messages: number | null;
  created: string | null;
  lastLogin: string | null;
}

/** Letzte Anmeldung aus last_imap_login/last_smtp_login/last_sogo_login (Sekunden seit 1970). */
function lastLogin(m: Record<string, unknown>): string | null {
  const ts = ["last_imap_login", "last_smtp_login", "last_sogo_login", "last_pop3_login"].map((k) => Number(m[k] ?? 0)).filter((x) => x > 0);
  return ts.length ? new Date(Math.max(...ts) * 1000).toISOString() : null;
}

/** Rechte des Graph-App-Passworts (keine EAS/POP3). */
export const GRAPH_PROTOCOLS = ["imap_access", "smtp_access", "dav_access", "sieve_access"] as const;

export class MailcowApi {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly fetchFn: FetchFn = (i, o) => globalThis.fetch(i, o),
  ) {}

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    let r: Response | undefined;
    // Nach Leerlauf scheitert der erste Aufruf mitunter an einer vom Server geschlossenen Keep-Alive-Verbindung
    // ("fetch failed", gemessen 02.11.2026) – Netzfehler einmal wiederholen.
    for (let attempt = 0; !r; attempt++) {
      try {
        r = await this.fetchFn(`${this.baseUrl}/api/v1/${path}`, {
          method,
          headers: { "x-api-key": this.apiKey, accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(15_000),
        });
      } catch (e) {
        const cause = (e as Error & { cause?: { code?: string; message?: string } }).cause;
        if (attempt === 0 && (e as Error).name !== "TimeoutError") continue;
        throw Upstream("Mailcow-API", `${(e as Error).message}${cause ? ` (${cause.code ?? cause.message})` : ""}`);
      }
    }
    const text = await r.text();
    if (!r.ok) throw Upstream("Mailcow-API", `${method} ${path.split("/").slice(0, 2).join("/")}: HTTP ${r.status}`);
    let j: unknown;
    try {
      j = text ? JSON.parse(text) : undefined;
    } catch {
      throw Upstream("Mailcow-API", meldung("upstream.noJson", { path: path.split("/").slice(0, 2).join("/") }));
    }
    const msgs = Array.isArray(j) ? j : j && typeof j === "object" && "type" in j ? [j] : [];
    const bad = msgs.find((m) => m && typeof m === "object" && ((m as { type?: string }).type === "danger" || (m as { type?: string }).type === "error"));
    if (bad) throw Upstream("Mailcow-API", `${path.split("/").slice(0, 2).join("/")}: ${JSON.stringify((bad as { msg?: unknown }).msg)}`);
    return j as T;
  }

  /** Mailcow-Version (Dienstzustand im Admin Center); wirft, wenn die API nicht antwortet. */
  async version(): Promise<string> {
    const r = await this.call<{ version?: string }>("GET", "get/status/version");
    return typeof r?.version === "string" ? r.version : "";
  }

  /** Postfach; undefined, wenn es keins gibt (Mailcow liefert dann {} oder []). */
  async mailbox(address: string): Promise<McMailbox | undefined> {
    const r = await this.call<McMailbox | Record<string, never> | []>("GET", `get/mailbox/${encodeURIComponent(address)}`);
    return r && !Array.isArray(r) && "username" in r && r.username ? (r as McMailbox) : undefined;
  }

  /** Alle Postfächer mit Kontingent und Belegung (Bytes; quota 0 = unbegrenzt). */
  async mailboxes(): Promise<McMailboxUsage[]> {
    const r = await this.call<Record<string, unknown>[] | Record<string, unknown>>("GET", "get/mailbox/all");
    const n = (v: unknown) => (v === null || v === undefined || v === "" ? null : Number(v));
    return (Array.isArray(r) ? r : []).filter((m) => typeof m.username === "string").map((m) => ({
      username: String(m.username),
      name: typeof m.name === "string" ? m.name : "",
      active: Number(m.active ?? 0) === 1,
      quota: n(m.quota),
      quotaUsed: n(m.quota_used),
      messages: n(m.messages),
      created: typeof m.created === "string" ? m.created : null,
      lastLogin: lastLogin(m),
    }));
  }

  async appPasswords(address: string): Promise<McAppPassword[]> {
    const r = await this.call<McAppPassword[] | Record<string, unknown>>("GET", `get/app-passwd/all/${encodeURIComponent(address)}`);
    return Array.isArray(r) ? r.map((x) => ({ ...x, id: Number(x.id) })) : [];
  }

  async addAppPassword(address: string, name: string, password: string, protocols: readonly string[] = GRAPH_PROTOCOLS): Promise<void> {
    await this.call("POST", "add/app-passwd", {
      username: address,
      app_name: name,
      app_passwd: password,
      app_passwd2: password,
      active: "1",
      protocols: [...protocols],
    });
  }

  async deleteAppPasswords(ids: number[]): Promise<void> {
    if (ids.length) await this.call("POST", "delete/app-passwd", ids.map(String));
  }
}

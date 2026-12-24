// Mailcow-REST-API für den Lebenszyklus: Postfächer/Aliasse lesen, anlegen, umbenennen, sperren, „Senden als",
// App-Passwörter (für den IMAP-ACL-Zugang als Postfach-Eigentümer). Mailcow antwortet auch bei Fehlern oft mit
// HTTP 200 und [{ type: "danger", msg: … }] – das wird hier ausgewertet.
import { randomBytes, randomInt } from "node:crypto";
import { http } from "../files/runtime.js";
import type { AliasIst, MailboxIst } from "./model.js";

export interface NewMailbox {
  address: string;
  name: string;
  authsource: "keycloak" | "mailcow";
  /** nur für authsource mailcow */
  password?: string;
  quotaMiB: number;
  tags: string[];
}

export interface MailboxChange {
  /** 1 aktiv, 0 inaktiv, 2 Anmeldung verboten (Empfang läuft) */
  active?: 0 | 1 | 2;
  authsource?: "keycloak" | "mailcow";
  password?: string;
  name?: string;
  senderAcl?: string[];
}

export interface MailcowPort {
  mailboxes(): Promise<MailboxIst[]>;
  aliases(): Promise<AliasIst[]>;
  createMailbox(m: NewMailbox): Promise<void>;
  editMailbox(address: string, change: MailboxChange): Promise<void>;
  /** Postfach umbenennen (Daten, ACL, SOGo ziehen mit); keepAlias: alte Adresse bleibt als Alias */
  renameMailbox(oldAddress: string, newAddress: string, keepAlias: boolean): Promise<void>;
  addAlias(address: string, goto: string): Promise<void>;
  appPasswords(address: string): Promise<{ id: number; name: string }[]>;
  addAppPassword(address: string, name: string, password: string, protocols: string[]): Promise<void>;
  deleteAppPasswords(ids: number[]): Promise<void>;
}

/** Zufallspasswort mit allen Zeichenklassen (Mailcow-Kennwortrichtlinie). */
export function randomPassword(len = 32): string {
  const sets = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnopqrstuvwxyz", "23456789", "-_.:+!#%"];
  const all = sets.join("");
  const chars = sets.map((s) => s[randomInt(s.length)]);
  const rnd = randomBytes(len);
  for (let i = chars.length; i < len; i++) chars.push(all[rnd[i] % all.length]);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

export class MailcowRest implements MailcowPort {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
  ) {}

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const r = await http(`${this.baseUrl.replace(/\/$/, "")}/api/v1/${path}`, {
      method,
      headers: { "x-api-key": this.apiKey, accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await r.text();
    const what = path.split("/").slice(0, 2).join("/");
    if (!r.ok) throw new Error(`Mailcow-API ${method} ${what}: HTTP ${r.status}`);
    let j: unknown;
    try {
      j = text ? JSON.parse(text) : undefined;
    } catch {
      throw new Error(`Mailcow-API ${what}: keine JSON-Antwort`);
    }
    const msgs = Array.isArray(j) ? j : j && typeof j === "object" && "type" in j ? [j] : [];
    const bad = msgs.find((m) => m && typeof m === "object" && ["danger", "error"].includes((m as { type?: string }).type ?? ""));
    if (bad) throw new Error(`Mailcow-API ${what}: ${JSON.stringify((bad as { msg?: unknown }).msg)}`);
    return j as T;
  }

  async mailboxes(): Promise<MailboxIst[]> {
    const r = await this.call<Record<string, unknown>[] | Record<string, never>>("GET", "get/mailbox/all");
    if (!Array.isArray(r)) return [];
    return r.map((x) => ({
      address: String(x.username).toLowerCase(),
      name: String(x.name ?? ""),
      active: Number(x.active_int ?? x.active ?? 0),
      authsource: String(x.authsource ?? "mailcow"),
      senderAcl: Array.isArray(x.sender_acl) ? (x.sender_acl as unknown[]).map((s) => String(s).toLowerCase()) : [],
      tags: Array.isArray(x.tags) ? (x.tags as unknown[]).map(String) : [],
    }));
  }

  async aliases(): Promise<AliasIst[]> {
    const r = await this.call<Record<string, unknown>[] | Record<string, never>>("GET", "get/alias/all");
    if (!Array.isArray(r)) return [];
    return r.map((x) => ({
      address: String(x.address).toLowerCase(),
      goto: String(x.goto ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
      active: Number(x.active_int ?? x.active ?? 0) === 1,
    }));
  }

  async createMailbox(m: NewMailbox): Promise<void> {
    const [local_part, domain] = m.address.split("@");
    await this.call("POST", "add/mailbox", {
      local_part,
      domain,
      name: m.name,
      authsource: m.authsource,
      ...(m.password ? { password: m.password, password2: m.password } : {}),
      quota: String(m.quotaMiB),
      active: "1",
      force_pw_update: "0",
      tls_enforce_in: "0",
      tls_enforce_out: "0",
      tags: m.tags,
    });
  }

  async editMailbox(address: string, c: MailboxChange): Promise<void> {
    const attr: Record<string, unknown> = {};
    if (c.active !== undefined) attr.active = String(c.active);
    if (c.authsource) attr.authsource = c.authsource;
    if (c.password) Object.assign(attr, { password: c.password, password2: c.password });
    if (c.name !== undefined) attr.name = c.name;
    if (c.senderAcl) attr.sender_acl = c.senderAcl;
    await this.call("POST", "edit/mailbox", { items: [address], attr });
  }

  async renameMailbox(oldAddress: string, newAddress: string, keepAlias: boolean): Promise<void> {
    const [oldLp, domain] = oldAddress.split("@");
    const [newLp, newDomain] = newAddress.split("@");
    if (domain !== newDomain) throw new Error("Umbenennen nur innerhalb derselben Domäne");
    await this.call("POST", "edit/rename-mbox", { items: [oldAddress], attr: { domain, old_local_part: oldLp, new_local_part: newLp, create_alias: keepAlias ? "1" : "0" } });
  }

  async addAlias(address: string, goto: string): Promise<void> {
    await this.call("POST", "add/alias", { address, goto, active: "1", sogo_visible: "1" });
  }

  async appPasswords(address: string): Promise<{ id: number; name: string }[]> {
    const r = await this.call<Record<string, unknown>[] | Record<string, unknown>>("GET", `get/app-passwd/all/${encodeURIComponent(address)}`);
    return Array.isArray(r) ? r.map((x) => ({ id: Number(x.id), name: String(x.name) })) : [];
  }

  async addAppPassword(address: string, name: string, password: string, protocols: string[]): Promise<void> {
    await this.call("POST", "add/app-passwd", { username: address, app_name: name, app_passwd: password, app_passwd2: password, active: "1", protocols });
  }

  async deleteAppPasswords(ids: number[]): Promise<void> {
    if (ids.length) await this.call("POST", "delete/app-passwd", ids.map(String));
  }
}

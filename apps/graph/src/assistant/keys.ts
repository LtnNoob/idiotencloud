// Anbieter-Schlüssel der Benutzer: nur verschlüsselt im Tresor (AES-256-GCM, Namensraum "assistent-schluessel",
// ein Eintrag je Benutzer), nie im Log, nie in Antworten – nach dem Speichern nur maskiert (…abcd).
// Eigene Endpunkte (OpenAI-kompatibel) werden gegen Zugriffe ins eigene Netz geprüft: Loopback, Link-Local und
// Metadaten-Adressen sind immer gesperrt, private Netze nur für ausdrücklich erlaubte Hosts (ASSISTANT_ALLOWED_HOSTS).
// Greppbar: "anbieter-schlüssel gespeichert|gelöscht|abgelehnt".
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { BadRequest, GraphError } from "../errors.js";
import { kv } from "../lib/store.js";
import { Vault } from "../lib/vault.js";
import { CATALOG, providerDef, type ProviderDef } from "./catalog.js";

export const KEYS_NS = "assistent-schluessel";
const SETTINGS_NS = "assistent-einstellung";

export interface StoredProvider {
  apiKey?: string;
  baseURL?: string;
  models?: string[];
  label?: string;
  savedAt: string;
  /** Ergebnis der Prüfung beim Speichern */
  checked: "ok" | "unchecked";
}
interface StoredKeys {
  v: 1;
  providers: Record<string, StoredProvider>;
}
export interface AssistantSettings {
  /** "anbieter/modell" (Anbieter-Kennung in opencode) */
  defaultModel?: string;
  smallModel?: string;
}

/** Für Antworten: nie der Schlüssel selbst */
export interface ProviderView {
  id: string;
  name: string;
  kind: ProviderDef["kind"];
  connected: boolean;
  /** maskiert, z. B. "…4f2a" */
  keyHint?: string;
  baseURL?: string;
  models?: string[];
  label?: string;
  savedDateTime?: string;
  checked?: "ok" | "unchecked";
  keyUrl?: string;
  subscription?: ProviderDef["subscription"];
  opencodeId?: string;
  /** Abo-Anmeldung auf diesem Server eingerichtet (Claude: ASSISTANT_CLAUDE_BIN) */
  available?: boolean;
  /** Abo-Anmeldung: Stand bei Claude Code (nie Zugangsdaten) */
  account?: { loggedIn: boolean; authMethod: string | null; subscriptionType: string | null; email: string | null };
}

export const maskKey = (k: string | undefined) => (!k ? undefined : k.length >= 12 ? `…${k.slice(-4)}` : "••••");

type Log = (msg: string, extra?: Record<string, unknown>) => void;
export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface KeyStoreOptions {
  vaultKey: string;
  /** Hosts (Name oder IP), die trotz privater Adresse als eigener Endpunkt erlaubt sind */
  allowedHosts?: string[];
  fetch?: FetchFn;
  log?: Log;
  /** Namensauflösung (Tests) */
  resolve?: (host: string) => Promise<string[]>;
}

const PRIVATE4 = [/^10\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];
const ALWAYS4 = [/^127\./, /^0\./, /^169\.254\./, /^22[4-9]\.|^23\d\.|^24\d\.|^25[0-5]\./];
function classify(ip: string): "public" | "private" | "blocked" {
  const v4 = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  if (isIP(v4) === 4) {
    if (ALWAYS4.some((r) => r.test(v4))) return "blocked";
    if (PRIVATE4.some((r) => r.test(v4))) return "private";
    return "public";
  }
  const l = ip.toLowerCase();
  if (l === "::1" || l === "::" || l.startsWith("fe8") || l.startsWith("fe9") || l.startsWith("fea") || l.startsWith("feb") || l.startsWith("ff")) return "blocked";
  if (l.startsWith("fc") || l.startsWith("fd")) return "private";
  return "public";
}

export class AssistantKeys {
  private readonly vault: Vault;
  private readonly fetchFn: FetchFn;
  private readonly log: Log;
  private readonly allowed: Set<string>;
  private readonly resolve: (host: string) => Promise<string[]>;

  constructor(o: KeyStoreOptions) {
    this.vault = new Vault(o.vaultKey, KEYS_NS);
    this.fetchFn = o.fetch ?? ((i, init) => globalThis.fetch(i, init));
    this.log = o.log ?? (() => undefined);
    this.allowed = new Set((o.allowedHosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean));
    this.resolve = o.resolve ?? (async (h) => (await lookup(h, { all: true })).map((a) => a.address));
  }

  private async load(userId: string): Promise<StoredKeys> {
    return (await this.vault.get<StoredKeys>(userId)) ?? { v: 1, providers: {} };
  }

  /** Klartext für den opencode-Prozess des Benutzers (nur assistant/hub.ts). */
  async secrets(userId: string): Promise<Record<string, StoredProvider>> {
    return (await this.load(userId)).providers;
  }

  async settings(userId: string): Promise<AssistantSettings> {
    return (await kv().get<AssistantSettings>(SETTINGS_NS, userId)) ?? {};
  }
  async saveSettings(userId: string, s: AssistantSettings): Promise<void> {
    await kv().put(SETTINGS_NS, userId, s);
  }

  /** Katalog mit dem Stand des Benutzers (maskiert). */
  async view(userId: string): Promise<ProviderView[]> {
    const p = (await this.load(userId)).providers;
    return CATALOG.map((d) => {
      const s = p[d.id];
      return {
        id: d.id, name: d.name, kind: d.kind, connected: !!s, keyUrl: d.keyUrl, subscription: d.subscription, opencodeId: d.opencode,
        ...(s ? { keyHint: maskKey(s.apiKey), baseURL: s.baseURL, models: s.models, label: s.label, savedDateTime: s.savedAt, checked: s.checked } : {}),
      };
    });
  }

  /** Eigener Endpunkt: http(s), kein Zugang zu Loopback/Link-Local, private Netze nur für erlaubte Hosts. */
  async checkEndpoint(raw: unknown): Promise<string> {
    if (typeof raw !== "string" || raw.length > 2000) throw BadRequest("request.missingOrInvalid", { name: "baseURL" });
    let u: URL;
    try { u = new URL(raw.trim()); } catch { throw BadRequest("copilot.endpointInvalid"); }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) throw BadRequest("copilot.endpointInvalid");
    const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (!this.allowed.has(host)) {
      if (host === "localhost" || host.endsWith(".localhost")) throw BadRequest("copilot.endpointPrivate", { host });
      let ips: string[];
      try { ips = isIP(host) ? [host] : await this.resolve(host); } catch { throw BadRequest("copilot.endpointUnresolvable", { host }); }
      if (!ips.length || ips.some((ip) => classify(ip) !== "public")) throw BadRequest("copilot.endpointPrivate", { host });
    }
    return u.toString().replace(/\/+$/, "");
  }

  /** Schlüssel prüfen (ein Lese-Aufruf beim Anbieter); 400 bei Ablehnung. Der Schlüssel erscheint nie in Meldungen. */
  private async probe(userId: string, d: ProviderDef, t: { url: string; headers: Record<string, string> }) {
    let r: Response;
    try {
      r = await this.fetchFn(t.url, { headers: { accept: "application/json", ...t.headers }, signal: AbortSignal.timeout(10_000), redirect: "manual" });
      await r.body?.cancel().catch(() => undefined);
    } catch (e) {
      this.log("anbieter-schlüssel abgelehnt", { benutzer: userId, anbieter: d.id, grund: `nicht erreichbar: ${(e as Error).name}` });
      throw new GraphError(502, "serviceNotAvailable", "copilot.keyTestUnreachable", { provider: d.name });
    }
    if (r.status === 401 || r.status === 403) {
      this.log("anbieter-schlüssel abgelehnt", { benutzer: userId, anbieter: d.id, grund: `HTTP ${r.status}` });
      throw BadRequest("copilot.keyRejected", { provider: d.name });
    }
    if (!r.ok) {
      this.log("anbieter-schlüssel abgelehnt", { benutzer: userId, anbieter: d.id, grund: `HTTP ${r.status}` });
      throw new GraphError(502, "serviceNotAvailable", "copilot.keyTestFailed", { provider: d.name, status: r.status });
    }
  }

  /** Zugang speichern: Schlüssel bzw. Endpunkt prüfen, dann verschlüsselt ablegen. */
  async save(userId: string, id: string, body: Record<string, unknown>): Promise<ProviderView> {
    const d = providerDef(id);
    if (!d) throw new GraphError(404, "itemNotFound", "copilot.providerUnknown", { provider: id });
    if (d.kind === "subscription") {
      // Abo-Anmeldungen laufen nie über gespeicherte Zugangsdaten (Claude: …/claude-subscription/login, assistant/claude-account.ts)
      if (d.subscription?.allowed && d.subscription.built) throw new GraphError(400, "invalidRequest", "copilot.subscriptionUseLogin", { provider: d.name });
      throw new GraphError(400, "invalidRequest", d.subscription?.allowed ? "copilot.subscriptionNotBuilt" : "copilot.subscriptionNotAllowed", { provider: d.name });
    }
    const label = typeof body.label === "string" ? body.label.trim().slice(0, 80) : undefined;
    const keyRaw = body.apiKey;
    if (keyRaw !== undefined && (typeof keyRaw !== "string" || keyRaw.length > 4096 || /\s/.test(keyRaw.trim()))) throw BadRequest("request.missingOrInvalid", { name: "apiKey" });
    const apiKey = typeof keyRaw === "string" && keyRaw.trim() ? keyRaw.trim() : undefined;
    const all = await this.load(userId);
    const old = all.providers[id];
    let next: StoredProvider;
    if (d.kind === "apiKey") {
      if (!apiKey) throw BadRequest("request.missingOrInvalid", { name: "apiKey" });
      if (d.test) await this.probe(userId, d, d.test(apiKey));
      next = { apiKey, label, savedAt: new Date().toISOString(), checked: d.test ? "ok" : "unchecked" };
    } else {
      const baseURL = await this.checkEndpoint(body.baseURL ?? old?.baseURL);
      const key = apiKey ?? (body.baseURL === undefined || body.baseURL === old?.baseURL ? old?.apiKey : undefined);
      const models = Array.isArray(body.models)
        ? [...new Set(body.models.filter((m): m is string => typeof m === "string" && /^[\w.:/@+-]{1,200}$/.test(m.trim())).map((m) => m.trim()))].slice(0, 50)
        : old?.models ?? [];
      if (!models.length) throw BadRequest("copilot.endpointNoModels");
      await this.probe(userId, d, { url: `${baseURL}/models`, headers: key ? { authorization: `Bearer ${key}` } : {} });
      next = { apiKey: key, baseURL, models, label, savedAt: new Date().toISOString(), checked: "ok" };
    }
    all.providers[id] = next;
    await this.vault.put(userId, all);
    this.log("anbieter-schlüssel gespeichert", { benutzer: userId, anbieter: id, ersetzt: !!old, geprüft: next.checked });
    return (await this.view(userId)).find((p) => p.id === id)!;
  }

  async remove(userId: string, id: string): Promise<boolean> {
    const all = await this.load(userId);
    if (!all.providers[id]) return false;
    delete all.providers[id];
    await this.vault.put(userId, all);
    await this.clearModels(userId, id);
    this.log("anbieter-schlüssel gelöscht", { benutzer: userId, anbieter: id });
    return true;
  }

  /** gewählte Modelle eines nicht mehr verbundenen Anbieters zurücksetzen */
  async clearModels(userId: string, id: string): Promise<void> {
    const s = await this.settings(userId);
    const pid = providerDef(id)?.opencode;
    if (pid && (s.defaultModel?.startsWith(`${pid}/`) || s.smallModel?.startsWith(`${pid}/`))) {
      await this.saveSettings(userId, {
        defaultModel: s.defaultModel?.startsWith(`${pid}/`) ? undefined : s.defaultModel,
        smallModel: s.smallModel?.startsWith(`${pid}/`) ? undefined : s.smallModel,
      });
    }
  }
}

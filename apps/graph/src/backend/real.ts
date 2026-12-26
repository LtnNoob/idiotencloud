// Echte Dienstzugänge (Betrieb): Mailcow/SOGo über ein App-Passwort der Graph je Anmeldung (backend/mailzugang.ts; mit dem Token des
// Aufrufers (Anwendungen: App-Token des Benutzers, backend/opencloud-apptoken.ts; Hintergrund delegierter Vorgänge: aus
// einer laufenden Anmeldung des Benutzers, lib/sessions.ts), Keycloak-Admin-API mit dem Dienstkonto (client_credentials,
// zwischengespeichert).
import { ImapFlow } from "imapflow";
import type { Caller } from "../auth.js";
import { config as defaultConfig } from "../config.js";
import { GraphError, Upstream } from "../errors.js";
import { meldung } from "../i18n/index.js";
import { resolveTarget } from "../lib/identity.js";
import { AccessDenied } from "../lib/permissions.js";
import type { DavAccess, DirectoryAccess, MailAccess, MailboxUsage, OpenCloudAccess, OpenCloudForOptions, Services } from "../lib/services.js";
import { userAccessToken } from "../lib/sessions.js";
import { Vault } from "../lib/vault.js";
import { Keycloak } from "../directory/keycloak.js";
import { mailDauerZugang } from "../lib/einstellungen.js";
import { AppPasswords, type LoginCheck } from "./apppass.js";
import { MailZugaenge, StandingAccessRequired } from "./mailzugang.js";
import { MailcowApi, type FetchFn } from "./mailcow.js";
import { OpenCloudAppTokens } from "./opencloud-apptoken.js";

type Config = typeof defaultConfig;

export const MailboxNotEnabled = (who: string) =>
  new GraphError(404, "MailboxNotEnabledForRESTAPI", "mail.mailboxNotEnabled", { user: who });

/** Anwendungen erreichen OpenCloud nur im Namen eines bestimmten Benutzers. */
export const FilesAppNeedsUser = () =>
  new GraphError(
    501,
    "notSupported",
    "files.appNeedsUser",
  );

/** Fehlende Einstellungen für den Betrieb (leer = vollständig). */
export function missingConfig(c: Config = defaultConfig): string[] {
  const need: [string, string][] = [
    ["KEYCLOAK_ADMIN_URL", c.keycloak.adminUrl],
    ["KEYCLOAK_CLIENT_SECRET", c.keycloak.clientSecret],
    ["MAILCOW_URL", c.mailcow.url],
    ["MAILCOW_API_KEY", c.mailcow.apiKey],
    ["MAIL_HOST", c.mail.host],
    ["SOGO_DAV_URL", c.sogoDavUrl],
    ["OPENCLOUD_URL", c.opencloudUrl],
    ["GRAPH_VAULT_KEY", c.vaultKey],
    // Benutzer-Sitzungen (im Namen des Benutzers nur, solange er angemeldet ist)
    ["WEB_OIDC_CLIENT_SECRET", c.sessions.webClientSecret],
    ["GRAPH_INTERNAL_SECRET", c.sessions.internalSecret],
  ];
  return need.filter(([, v]) => !v).map(([k]) => k);
}

/** IMAP-Anmeldung prüfen: true/false nur bei eindeutigem Ergebnis, Netzfehler werfen (dann wird nicht "geheilt"). */
export function imapLoginCheck(c: Config = defaultConfig): LoginCheck {
  return async (address, pass) => {
    const client = new ImapFlow({
      host: c.mail.host,
      port: c.mail.imapPort,
      secure: true,
      auth: { user: address, pass },
      logger: false,
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
    });
    client.on("error", () => {});
    try {
      await client.connect();
      await client.logout().catch(() => {});
      return true;
    } catch (e) {
      const err = e as Error & { authenticationFailed?: boolean; serverResponseCode?: string; responseText?: string };
      if (err.authenticationFailed || err.serverResponseCode === "AUTHENTICATIONFAILED" || /AUTHENTICATIONFAILED|authentication failed/i.test(`${err.message} ${err.responseText ?? ""}`)) return false;
      throw Upstream("Mailcow IMAP", err.message);
    } finally {
      try { client.close(); } catch { /* schon zu */ }
    }
  };
}

export class RealServices implements Services {
  readonly mailcow: MailcowApi;
  readonly appPasswords: AppPasswords;
  readonly zugaenge: MailZugaenge;
  private svc?: { token: string; exp: number };
  private svcP?: Promise<string>;
  private mailboxSeen = new Map<string, number>();

  constructor(
    private readonly c: Config = defaultConfig,
    deps: { fetch?: FetchFn; login?: LoginCheck; vault?: Vault; log?: (msg: string, extra?: Record<string, unknown>) => void } = {},
  ) {
    const fetchFn = deps.fetch ?? ((i: string, o?: RequestInit) => globalThis.fetch(i, o));
    this.fetchFn = fetchFn;
    this.mailcow = new MailcowApi(c.mailcow.url, c.mailcow.apiKey, fetchFn);
    this.appPasswords = new AppPasswords(this.mailcow, deps.vault ?? new Vault(c.vaultKey), c.mailcow.appPasswordName, deps.login ?? imapLoginCheck(c), {
      log: deps.log,
    });
    this.zugaenge = new MailZugaenge(this.appPasswords, deps.log);
    this.appTokens = new OpenCloudAppTokens(
      c.opencloudUrl,
      () => this.serviceToken(),
      async (id) => {
        const u = await new Keycloak({ keycloakAdminUrl: c.keycloak.adminUrl, getServiceToken: () => this.serviceToken() }).user(id);
        return u ? { id: u.id, username: u.username, enabled: u.enabled !== false } : undefined;
      },
      fetchFn,
      deps.log,
    );
  }
  private readonly fetchFn: FetchFn;
  readonly appTokens: OpenCloudAppTokens;

  /** Postfachadresse des Ziels; delegiert nur das eigene (Freigaben laufen später über die Rechte des Aufrufers). */
  async mailboxOf(caller: Caller, userId?: string): Promise<string> {
    const t = await resolveTarget(caller, userId);
    if (!caller.app && t.id !== caller.id) throw AccessDenied();
    if (!t.mail) throw MailboxNotEnabled(userId ?? caller.username);
    const seen = this.mailboxSeen.get(t.mail);
    if (seen === undefined || Date.now() - seen > 10 * 60_000) {
      const mb = await this.mailcow.mailbox(t.mail);
      if (!mb || Number(mb.active) !== 1) throw MailboxNotEnabled(userId ?? t.mail);
      this.mailboxSeen.set(t.mail, Date.now());
    }
    return t.mail;
  }

  /**
   * App-Passwort für den Zugriff dieses Aufrufers auf das Postfach. Standard: das seiner Anmeldung (sid des Tokens).
   * Ohne Anmeldung einer Person – Anwendung, Abo/Webhook, Hintergrund-Abgleich – nur bei eingeschaltetem Dauer-Zugang
   * (Admin Center, lib/einstellungen.ts); sonst 403.
   */
  private async mailPass(caller: Caller, user: string): Promise<string> {
    if (await mailDauerZugang()) return this.appPasswords.get(user);
    const sid = typeof caller.claims?.sid === "string" && caller.claims.sid ? caller.claims.sid : undefined;
    if (caller.app || !sid) throw StandingAccessRequired();
    return this.zugaenge.passwort(caller.id, sid, user);
  }

  standingMailAccess(): Promise<boolean> {
    return mailDauerZugang();
  }

  /** Dauer-Zugang ist aus: die Dauer-Passwörter aller Postfächer löschen (Start der Graph, Umschalten im Admin Center). */
  async dauerPasswoerterEntfernen(anlass: string): Promise<number> {
    return this.zugaenge.entferneDauerPasswoerter((await this.mailcow.mailboxes()).map((m) => m.username), anlass);
  }

  async mail(caller: Caller, mailbox?: string): Promise<MailAccess> {
    const user = await this.mailboxOf(caller, mailbox);
    const pass = await this.mailPass(caller, user);
    const m = this.c.mail;
    return { host: m.host, imapPort: m.imapPort, smtpPort: m.smtpPort, sievePort: m.sievePort, user, pass, secure: m.imapPort === 993 };
  }

  async dav(caller: Caller, mailbox?: string): Promise<DavAccess> {
    const user = await this.mailboxOf(caller, mailbox);
    const pass = await this.mailPass(caller, user);
    return { baseUrl: `${this.c.sogoDavUrl}/${user}/`, user, pass };
  }

  async opencloud(caller: Caller, userId?: string): Promise<OpenCloudAccess> {
    if (!caller.app) return { baseUrl: this.c.opencloudUrl, token: caller.token };
    if (userId === undefined) throw FilesAppNeedsUser();
    return this.opencloudFor((await resolveTarget(caller, userId)).id, { app: caller.app.clientId });
  }

  async opencloudFor(userId: string, opts: OpenCloudForOptions = {}): Promise<OpenCloudAccess> {
    if (opts.app) {
      const cred = await this.appTokens.get(userId, opts.app);
      return { baseUrl: this.c.opencloudUrl, token: cred.token, userId, basicUser: cred.user };
    }
    return { baseUrl: this.c.opencloudUrl, token: await userAccessToken(userId), userId };
  }

  async mailboxUsage(): Promise<MailboxUsage[]> {
    return (await this.mailcow.mailboxes()).map((m) => ({
      address: m.username, displayName: m.name, active: m.active, quota: m.quota, used: m.quotaUsed, items: m.messages, created: m.created, lastActivity: m.lastLogin,
    }));
  }

  async directory(): Promise<DirectoryAccess> {
    const p = this.c.keycloak.profile;
    return {
      keycloakAdminUrl: this.c.keycloak.adminUrl,
      getServiceToken: () => this.serviceToken(),
      ...(p.adminUrl && p.clientSecret ? { profile: { keycloakAdminUrl: p.adminUrl, getServiceToken: () => this.profileToken() } } : {}),
    };
  }

  private prof?: { token: string; exp: number };
  private profP?: Promise<string>;
  /** Dienstkonto im Profil-Realm (ad-verzeichnis, nur view-users/query-users). */
  profileToken(): Promise<string> {
    if (this.prof && this.prof.exp - 30_000 > Date.now()) return Promise.resolve(this.prof.token);
    const p = this.c.keycloak.profile;
    this.profP ??= (async () => {
      const url = p.tokenUrl || `${p.adminUrl.replace(/\/admin\/realms\//, "/realms/").replace(/\/$/, "")}/protocol/openid-connect/token`;
      let r: Response;
      try {
        r = await this.fetchFn(url, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ grant_type: "client_credentials", client_id: p.clientId, client_secret: p.clientSecret }).toString(),
          signal: AbortSignal.timeout(15_000),
        });
      } catch (e) {
        throw Upstream("Keycloak", (e as Error).message);
      }
      if (!r.ok) throw Upstream("Keycloak", meldung("upstream.serviceTokenHttp", { status: r.status }));
      const b = (await r.json()) as { access_token?: string; expires_in?: number };
      if (!b.access_token) throw Upstream("Keycloak", meldung("upstream.serviceTokenMissing"));
      this.prof = { token: b.access_token, exp: Date.now() + (b.expires_in ?? 60) * 1000 };
      return b.access_token;
    })().finally(() => {
      this.profP = undefined;
    });
    return this.profP;
  }

  /**
   * Dienstkonto-Token (client_credentials), gültig gehalten bis kurz vor Ablauf. Scope openid: OpenCloud fragt damit die
   * Benutzerinfo ab (ohne openid antwortet Keycloak 403, gemessen 03.11.2026).
   */
  serviceToken(): Promise<string> {
    if (this.svc && this.svc.exp - 30_000 > Date.now()) return Promise.resolve(this.svc.token);
    this.svcP ??= (async () => {
      const url = this.c.keycloak.tokenUrl || `${this.c.oidc.issuer.replace(/\/$/, "")}/protocol/openid-connect/token`;
      let r: Response;
      try {
        r = await this.fetchFn(url, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ grant_type: "client_credentials", scope: "openid", client_id: this.c.keycloak.clientId, client_secret: this.c.keycloak.clientSecret }).toString(),
          signal: AbortSignal.timeout(15_000),
        });
      } catch (e) {
        throw Upstream("Keycloak", (e as Error).message);
      }
      if (!r.ok) throw Upstream("Keycloak", meldung("upstream.serviceTokenHttp", { status: r.status }));
      const b = (await r.json()) as { access_token?: string; expires_in?: number };
      if (!b.access_token) throw Upstream("Keycloak", meldung("upstream.serviceTokenMissing"));
      this.svc = { token: b.access_token, exp: Date.now() + (b.expires_in ?? 60) * 1000 };
      return b.access_token;
    })().finally(() => {
      this.svcP = undefined;
    });
    return this.svcP;
  }
}

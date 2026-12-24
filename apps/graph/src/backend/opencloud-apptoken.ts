// Anwendungszugriff auf Dateien wie bei Microsoft (Anwendungsberechtigung, Vorgabe 03.11.2026): eine App mit Files.*-Rolle
// (in Keycloak vom Admin vergeben = Admin-Zustimmung) liest die Laufwerke aller Benutzer, auch wenn niemand angemeldet ist.
// OpenCloud: das Dienstkonto der Graph (Rolle Admin in OpenCloud, AUTH_APP_ENABLE_IMPERSONATION) stellt je Benutzer ein
// kurzlebiges App-Token aus (POST /auth-app/tokens?userName=…); die Graph meldet sich damit per Basic an.
// - App-Tokens nur im Arbeitsspeicher, nie in Ablage/Log; Laufzeit APP_TOKEN_TTL, erneuert kurz vor Ablauf.
// - OpenCloud entwertet App-Tokens nicht, wenn ein Benutzer in Keycloak gesperrt wird: die Graph prüft "enabled" vor dem
//   Ausstellen und spätestens alle ENABLED_CHECK_MS erneut; gesperrt -> Token verworfen, 403.
// Greppbar im Log: "app-token ausgestellt|verweigert|verworfen".
import { GraphError, Upstream } from "../errors.js";
import type { FetchFn } from "./mailcow.js";

const APP_TOKEN_TTL_S = 3600;
const RENEW_BEFORE_MS = 5 * 60_000;
const ENABLED_CHECK_MS = 5 * 60_000;

export interface AppTokenUser {
  /** Keycloak-ID */
  id: string;
  /** Benutzername (= OpenCloud-Benutzername, Claim preferred_username) */
  username: string;
  enabled: boolean;
}

export interface AppCredential {
  user: string;
  token: string;
}

const Disabled = () => new GraphError(403, "accessDenied", "files.appUserDisabled");

export class OpenCloudAppTokens {
  private cache = new Map<string, { cred: AppCredential; exp: number; checked: number }>();
  private pending = new Map<string, Promise<AppCredential>>();

  constructor(
    private readonly baseUrl: string,
    private readonly serviceToken: () => Promise<string>,
    /** frisch aus Keycloak (ohne Zwischenspeicher); undefined = unbekannt */
    private readonly userById: (id: string) => Promise<AppTokenUser | undefined>,
    private readonly fetchFn: FetchFn,
    private readonly log: (msg: string, extra?: Record<string, unknown>) => void = () => {},
  ) {}

  /** Basic-Zugang für den Benutzer (Keycloak-ID) im Namen einer Anwendung. */
  async get(userId: string, appId: string): Promise<AppCredential> {
    const now = Date.now();
    const c = this.cache.get(userId);
    if (c && c.exp - RENEW_BEFORE_MS > now) {
      if (now - c.checked < ENABLED_CHECK_MS) return c.cred;
      const u = await this.userById(userId);
      if (u?.enabled) {
        c.checked = now;
        return c.cred;
      }
      this.cache.delete(userId);
      this.log("app-token verworfen", { userId, appId, grund: u ? "gesperrt" : "unbekannt" });
      throw Disabled();
    }
    let p = this.pending.get(userId);
    if (!p) {
      p = this.issue(userId, appId).finally(() => this.pending.delete(userId));
      this.pending.set(userId, p);
    }
    return p;
  }

  private async issue(userId: string, appId: string): Promise<AppCredential> {
    const u = await this.userById(userId);
    if (!u) throw new GraphError(404, "ErrorInvalidUser", "auth.invalidUser", { id: userId });
    if (!u.enabled) {
      this.log("app-token verweigert", { userId, appId, grund: "gesperrt" });
      throw Disabled();
    }
    const url = `${this.baseUrl.replace(/\/$/, "")}/auth-app/tokens?expiry=${APP_TOKEN_TTL_S}s&userName=${encodeURIComponent(u.username)}`;
    let r: Response;
    try {
      r = await this.fetchFn(url, { method: "POST", headers: { authorization: `Bearer ${await this.serviceToken()}`, accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      throw Upstream("OpenCloud", (e as Error).message);
    }
    if (r.status === 401 || r.status === 403) {
      this.log("app-token verweigert", { userId, appId, grund: `OpenCloud HTTP ${r.status}` });
      throw new GraphError(403, "accessDenied", "files.appNotAllowed");
    }
    if (r.status === 404) {
      this.log("app-token verweigert", { userId, appId, grund: "kein OpenCloud-Konto" });
      throw new GraphError(404, "itemNotFound", "files.appNoDrive");
    }
    if (!r.ok) throw Upstream("OpenCloud", `App-Token: HTTP ${r.status}`);
    const b = (await r.json().catch(() => ({}))) as { token?: string; expiration_date?: string };
    if (!b.token) throw Upstream("OpenCloud", "App-Token fehlt in der Antwort.");
    const exp = Date.parse(b.expiration_date ?? "") || Date.now() + APP_TOKEN_TTL_S * 1000;
    const cred = { user: u.username, token: b.token };
    this.cache.set(userId, { cred, exp, checked: Date.now() });
    this.log("app-token ausgestellt", { userId, appId, bis: new Date(exp).toISOString() });
    return cred;
  }
}

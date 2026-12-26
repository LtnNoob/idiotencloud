// Benutzer-Sitzungen: die Graph handelt im Namen eines Benutzers nur, solange er an der IdiotenCloud angemeldet ist.
// - Die Web-Oberfläche (BFF, Client idiotencloud-web) übergibt nach dem Login das NORMALE Refresh-Token ihrer Anmeldung
//   (POST /internal/v1/sessions, routes/internal.ts). Offline-Tokens werden abgelehnt: nichts wird dauerhaft aktiv gehalten.
// - Je Gerät eine Sitzung: Schlüssel = Keycloak-ID + Sitzungs-ID (sid der Keycloak-SSO-Sitzung). Eine zweite Anmeldung
//   kommt dazu, statt zu ersetzen. Abmelden beendet genau diese Sitzung (DELETE …/current), „überall abmelden“ alle.
// - Prüfung bei der Übergabe durch einmaliges Auffrischen beim ausstellenden Client: typ = Refresh, sub = Aufrufer,
//   sid passt, aud idiotencloud-graph, Signatur. Ablage AES-256-GCM-verschlüsselt im Tresor (Namensraum "sitzung"),
//   mit Ablaufzeit = exp des Refresh-Tokens: läuft die SSO-Sitzung ab, bleibt nichts liegen. Die Zeiten (Leerlauf,
//   Höchstdauer) bestimmt allein der Realm; die Graph liest sie aus den Tokens.
// - Kein Hintergrundjob: aufgefrischt wird nur, wenn ein delegierter Vorgang im Hintergrund ein Token braucht
//   (Upload-Sitzung ohne fileSize, Abgleich eines Datei-Webhooks des Benutzers). userAccessToken(id) nimmt irgendeine
//   lebende Sitzung des Benutzers. Anwendungen brauchen keine Sitzung (App-Token, backend/opencloud-apptoken.ts).
// - Keycloak zählt jede Auffrischung als Aktivität der SSO-Sitzung. Damit Hintergrund- und App-Zugriffe die Sitzung NICHT
//   verlängern, merkt sich die Graph je Sitzung die letzte EIGENE Aktivität des Benutzers (jede Anfrage mit seinem
//   delegierten Token, auch über die Web-Oberfläche; Namensraum "sitzung-aktiv"). Für Hintergrund/Anwendungen wird nur
//   aufgefrischt, solange sie kürzer als SESSION_IDLE_SECONDS zurückliegt (muss zur Keycloak-Leerlaufzeit passen).
//   Danach gilt nur noch ein schon geholtes Access-Token bis zu seinem Ablauf; Keycloak lässt die Sitzung auslaufen.
// - Ende der Sitzung: invalid_grant (abgemeldet, abgelaufen, Konto gesperrt) -> Eintrag weg; Back-Channel-Logout des
//   Realms (OIDC, signiertes Logout-Token) -> passende Sitzungen weg.
// - Gemeinsames Abmelden: Abmelden (dieses Gerät / überall) und Back-Channel-Logout vermerken die SSO-Sitzung als beendet
//   (Namensraum "sitzung-beendet"); auth.ts lehnt Access-Tokens dieser Sitzung danach sofort ab (sessionEnded), nicht erst
//   bei ihrem Ablauf. Greppbar: "anmeldung beendet", "Token abgelehnt" mit grund "anmeldung beendet".
// Mehrere Instanzen: jede Auffrischung unter einer Sperre je Sitzung (putIfAbsent mit Ablaufzeit), rotierte Refresh-Tokens
// werden sofort gespeichert. Tokens werden nie protokolliert.
// Greppbar im Log: "benutzer-sitzung übernommen|aufgefrischt|verworfen|abgemeldet|ruht|fehler".
import { createHash, randomUUID } from "node:crypto";
import { decodeJwt, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import type { Caller } from "../auth.js";
import { BadRequest, GraphError, Upstream } from "../errors.js";
import { meldung } from "../i18n/index.js";
import { kv } from "./store.js";
import type { Sealed, Vault } from "./vault.js";

/** Namensraum der Sitzungen; Schlüssel "<Keycloak-ID>/<sid>" */
export const SESSION_NS = "sitzung";
const LOCK_NS = "sitzung-lock";
const JTI_NS = "sitzung-logout-jti";
/**
 * Beendete Anmeldungen (gemeinsames Abmelden): Schlüssel "sid:<sid>" (eine SSO-Sitzung) bzw. "sub:<Keycloak-ID>" mit
 * { at } (alle Anmeldungen des Benutzers bis zu diesem Zeitpunkt, Sekunden). Access-Tokens dieser Sitzungen gelten ab
 * sofort nicht mehr (auth.ts), nicht erst bei ihrem Ablauf. Lebensdauer: länger als jede SSO-Sitzung (Realm: max 10 h).
 */
export const ENDED_NS = "sitzung-beendet";
const ENDED_TTL_S = 11 * 3600;
/** letzte eigene Aktivität je Sitzung ({ at }), Schlüssel wie SESSION_NS */
export const ACTIVE_NS = "sitzung-aktiv";
/** eigene Aktivität höchstens einmal je Minute und Sitzung schreiben (bei kurzer Leerlaufzeit öfter: ein Zehntel davon) */
const TOUCH_EVERY_MS = 60_000;
const BCL_EVENT = "http://schemas.openid.net/event/backchannel-logout";

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;
export interface SessionClient { id: string; secret: string }

interface Stored {
  v: 2;
  userId: string;
  sid: string;
  /** Client, der das Token ausgestellt hat (nur er kann es auffrischen) */
  clientId: string;
  created: string;
  refreshed: string;
  /** ms: Ablauf des gespeicherten Refresh-Tokens (zugleich Ablaufzeit des Eintrags) */
  expires: number;
  /** verschlüsselt: { refreshToken } */
  sealed: Sealed;
}

/** Ein Gerät (ohne Tokens); id = Kurzform der sid, current = Sitzung des anfragenden Access-Tokens */
export interface SessionInfo {
  id: string;
  clientId: string;
  createdDateTime: string;
  lastRefreshDateTime: string;
  expiresDateTime: string;
  /** letzte eigene Aktivität des Benutzers (null: länger als die Leerlaufzeit her) */
  lastActivityDateTime: string | null;
  current?: boolean;
}

export const NotSignedIn = () =>
  new GraphError(403, "accessDenied", "session.notSignedIn");
const NotYours = () => new GraphError(403, "accessDenied", "session.notYours");

/** Ungültiges Logout-Token: Antwort 400 nach OIDC Back-Channel Logout (nicht im Graph-Format). */
export class LogoutTokenError extends Error {}

export interface SessionOptions {
  /** Issuer des Realms (Token- und Widerrufs-Endpunkt darunter) */
  issuer: string;
  /** Audience, die Access-Tokens der Sitzung tragen müssen (OpenCloud nimmt Tokens mit aud idiotencloud-graph an) */
  audience: string;
  /** zugelassene vertrauliche Clients (Web-Oberfläche, optional ein weiterer) */
  clients: SessionClient[];
  /** Tresor mit Namensraum "sitzung" */
  vault: Vault;
  fetch?: FetchFn;
  /** Signaturprüfung des Access-Tokens (Betrieb: verifyAccessToken aus auth.ts) */
  verify?: (accessToken: string) => Promise<unknown>;
  /** Schlüssel des Realms für Logout-Tokens (Betrieb: JWKS des Issuers) */
  keys?: JWTVerifyGetKey;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** so lange wartet ein Zugriff auf die Sperre einer laufenden Auffrischung */
  lockWaitMs?: number;
  /** Leerlaufzeit (SESSION_IDLE_SECONDS, muss zur Keycloak-Leerlaufzeit passen): länger ohne eigene Aktivität -> kein Auffrischen */
  idleMs?: number;
  /** Uhr (Tests) */
  now?: () => number;
}

type Grant =
  | { ok: true; access: string; refresh?: string; expiresIn?: number; refreshExpiresIn?: number }
  | { ok: false; status: number; error: string; description: string };
type Refreshed = { kind: "ok"; token: string; exp: number } | { kind: "dropped"; grund: string };

const claimsOf = (t: string): (JWTPayload & Record<string, unknown>) | undefined => {
  try { return decodeJwt<Record<string, unknown>>(t); } catch { return undefined; }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const iso = (ms: number) => new Date(ms).toISOString();
const keyOf = (userId: string, sid: string) => `${userId}/${sid}`;
/** Kurzform der sid für Listen (die sid selbst bleibt intern) */
export const sessionShortId = (sid: string) => createHash("sha256").update(sid).digest("base64url").slice(0, 16);

export class UserSessions {
  private readonly fetchFn: FetchFn;
  private readonly log: (msg: string, extra?: Record<string, unknown>) => void;
  private readonly me = randomUUID();
  /** Access-Token je Benutzer (mit der Sitzung, aus der es stammt) */
  private readonly cache = new Map<string, { token: string; exp: number; key: string }>();
  private readonly inflight = new Map<string, Promise<string>>();
  /** zuletzt geschriebene eigene Aktivität je Sitzung (diese Instanz) */
  private readonly touched = new Map<string, number>();
  private readonly base: string;
  private readonly now: () => number;
  private readonly idleMs: number;

  constructor(private readonly o: SessionOptions) {
    this.fetchFn = o.fetch ?? ((i, init) => globalThis.fetch(i, init));
    this.log = o.log ?? (() => undefined);
    this.base = `${o.issuer.replace(/\/$/, "")}/protocol/openid-connect`;
    this.now = o.now ?? Date.now;
    this.idleMs = o.idleMs ?? 1800_000;
  }

  // ---------------------------------------------------------------- eigene Aktivität

  /**
   * Eigene Aktivität des Benutzers in dieser Sitzung (Anfrage mit seinem delegierten Token). Nur für bestehende Sitzungen,
   * höchstens einmal je Minute geschrieben (force: sofort). Eigener Eintrag mit Ablaufzeit, kein Wettlauf mit Auffrischungen.
   */
  async touch(userId: string, sid: string, force = false): Promise<void> {
    const key = keyOf(userId, sid);
    const t = this.now();
    const last = this.touched.get(key);
    const every = Math.min(TOUCH_EVERY_MS, this.idleMs / 10);
    if (!force && last !== undefined && t - last < every) return;
    this.touched.set(key, t);
    if (this.touched.size > 10_000) for (const [k, v] of this.touched) if (t - v > every) this.touched.delete(k);
    if (!force && !(await kv().get(SESSION_NS, key))) return;
    await kv().put(ACTIVE_NS, key, { at: t }, Math.ceil(this.idleMs / 1000) + 120);
  }
  private async activeAt(key: string): Promise<number | undefined> {
    const a = await kv().get<{ at: number }>(ACTIVE_NS, key);
    return a && this.now() - a.at < this.idleMs ? a.at : undefined;
  }
  private async gone(key: string, anlass = "beendet") {
    this.forget(key);
    this.touched.delete(key);
    await kv().delete(SESSION_NS, key);
    await kv().delete(ACTIVE_NS, key);
    // Abhängige Zugänge (z. B. MCP-Zugang des Assistenten) sofort beenden; Fehler dort verhindern das Abmelden nicht
    const i = key.indexOf("/");
    const userId = key.slice(0, i);
    const sid = key.slice(i + 1);
    for (const f of endedListeners) {
      try { await f(userId, sid, anlass); } catch (e) { this.log("benutzer-sitzung fehler", { benutzer: userId, sitzung: sessionShortId(sid), grund: `Folge-Abmeldung: ${(e as Error).message}` }); }
    }
  }

  /** Besteht die Sitzung (Keycloak-ID + sid) noch? */
  async alive(userId: string, sid: string): Promise<boolean> {
    const s = await kv().get<Stored>(SESSION_NS, keyOf(userId, sid));
    return !!s && s.expires > Date.now();
  }

  // ---------------------------------------------------------------- beendete Anmeldungen (gemeinsames Abmelden)

  /** SSO-Sitzung sid als beendet vermerken: ihre Access-Tokens werden ab sofort abgelehnt (auch auf anderen Instanzen). */
  async markEnded(sid: string, anlass: string): Promise<void> {
    if (!sid) return;
    endedLocal.set(`sid:${sid}`, Date.now() + ENDED_TTL_S * 1000);
    await kv().put(ENDED_NS, `sid:${sid}`, { at: Math.floor(this.now() / 1000), anlass }, ENDED_TTL_S);
    this.log("anmeldung beendet", { sitzung: sessionShortId(sid), anlass });
  }
  /** Alle Anmeldungen des Benutzers bis atSec als beendet vermerken (Logout-Token ohne sid: alle SSO-Sitzungen des Benutzers). */
  async markEndedUser(userId: string, anlass: string, atSec = Math.floor(this.now() / 1000)): Promise<void> {
    await kv().put(ENDED_NS, `sub:${userId}`, { at: atSec, anlass }, ENDED_TTL_S);
    for (const k of notEndedLocal.keys()) if (k.startsWith(`${userId}|`)) notEndedLocal.delete(k);
    this.log("anmeldung beendet", { benutzer: userId, alle: true, anlass });
  }

  private client(id: string | undefined): SessionClient | undefined {
    return this.o.clients.find((c) => c.id === id && c.secret);
  }
  private audOk(c: JWTPayload) {
    const a = c.aud;
    return Array.isArray(a) ? a.includes(this.o.audience) : a === this.o.audience;
  }
  private info(s: Stored, active: number | undefined, currentSid?: string): SessionInfo {
    return {
      id: sessionShortId(s.sid), clientId: s.clientId, createdDateTime: s.created, lastRefreshDateTime: s.refreshed, expiresDateTime: iso(s.expires),
      lastActivityDateTime: active !== undefined ? iso(active) : null,
      ...(currentSid !== undefined ? { current: s.sid === currentSid } : {}),
    };
  }
  /** Ablauf des Refresh-Tokens: exp aus dem Token, sonst refresh_expires_in der Antwort */
  private static expiry(rt: string, g?: { refreshExpiresIn?: number }, now = Date.now()) {
    const exp = claimsOf(rt)?.exp;
    if (typeof exp === "number" && exp > 0) return exp * 1000;
    return g?.refreshExpiresIn ? now + g.refreshExpiresIn * 1000 : 0;
  }
  private async save(s: Stored) {
    const ttl = Math.ceil((s.expires - Date.now()) / 1000);
    if (ttl <= 0) await kv().delete(SESSION_NS, keyOf(s.userId, s.sid));
    else await kv().put(SESSION_NS, keyOf(s.userId, s.sid), s, ttl);
  }
  private forget(key: string) {
    for (const [u, c] of this.cache) if (c.key === key) this.cache.delete(u);
  }

  // ---------------------------------------------------------------- Keycloak
  private async grant(c: SessionClient, refreshToken: string): Promise<Grant> {
    let r: Response;
    try {
      r = await this.fetchFn(`${this.base}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        // ohne scope: die Scopes der Anmeldung bleiben (idiotencloud-graph …)
        body: new URLSearchParams({ grant_type: "refresh_token", client_id: c.id, client_secret: c.secret, refresh_token: refreshToken }).toString(),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      throw Upstream("Keycloak", meldung("upstream.tokenRefresh", { detail: (e as Error).message }));
    }
    let b: Record<string, unknown> = {};
    try { b = (await r.json()) as Record<string, unknown>; } catch { /* kein JSON */ }
    if (r.ok && typeof b.access_token === "string") {
      return {
        ok: true, access: b.access_token, refresh: typeof b.refresh_token === "string" ? b.refresh_token : undefined,
        expiresIn: typeof b.expires_in === "number" ? b.expires_in : undefined,
        refreshExpiresIn: typeof b.refresh_expires_in === "number" ? b.refresh_expires_in : undefined,
      };
    }
    return { ok: false, status: r.status, error: String(b.error ?? `HTTP ${r.status}`), description: String(b.error_description ?? "") };
  }

  /** Ist die Sitzung bei Keycloak vorbei? (nicht bei Client-Fehlern: das ist Einstellungssache, nichts löschen) */
  private static dead(g: Extract<Grant, { ok: false }>) {
    return g.error === "invalid_grant" && !/client/i.test(g.description);
  }
  private failure(c: SessionClient, g: Extract<Grant, { ok: false }>): GraphError {
    if (["invalid_client", "unauthorized_client"].includes(g.error) || (g.error === "invalid_grant" && /client/i.test(g.description))) {
      return new GraphError(500, "generalException", "session.clientRejected", { client: c.id, detail: `${g.error}${g.description ? `: ${g.description}` : ""}` });
    }
    return Upstream("Keycloak", meldung("upstream.tokenRefresh", { detail: `${g.error}${g.description ? ` (${g.description})` : ""}` }));
  }
  /** Widerruf bei Keycloak; bei einem normalen Refresh-Token endet damit die SSO-Sitzung (= Abmelden). */
  private async revokeAtKeycloak(s: Stored): Promise<{ ok: boolean; grund: string }> {
    const rt = this.o.vault.open<{ refreshToken: string }>(keyOf(s.userId, s.sid), s.sealed)?.refreshToken;
    if (!rt) return { ok: true, grund: "" }; // unlesbar: bei Keycloak nichts zu widerrufen
    const c = this.client(s.clientId);
    if (!c) return { ok: false, grund: `Client '${s.clientId}' nicht eingerichtet` };
    try {
      const r = await this.fetchFn(`${this.base}/revoke`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, token: rt, token_type_hint: "refresh_token" }).toString(),
        signal: AbortSignal.timeout(15_000),
      });
      await r.body?.cancel().catch(() => undefined);
      return { ok: r.ok, grund: r.ok ? "" : `HTTP ${r.status}` };
    } catch (e) {
      return { ok: false, grund: (e as Error).message };
    }
  }

  // ---------------------------------------------------------------- Sperren (mehrere Instanzen)
  private async lock(key: string, waitMs: number): Promise<boolean> {
    const until = Date.now() + waitMs;
    for (;;) {
      // Ablaufzeit: stirbt eine Instanz mitten in der Auffrischung, wird die Sperre nach 30 s von selbst frei
      if (await kv().putIfAbsent(LOCK_NS, key, { holder: this.me, at: Date.now() }, 30)) return true;
      if (Date.now() >= until) return false;
      await sleep(150);
    }
  }
  private async unlock(key: string) {
    const cur = await kv().get<{ holder: string }>(LOCK_NS, key);
    if (cur?.holder === this.me) await kv().delete(LOCK_NS, key);
  }
  private async locked<T>(key: string, f: () => Promise<T>): Promise<T> {
    if (!(await this.lock(key, this.o.lockWaitMs ?? 15_000))) throw new GraphError(503, "serviceNotAvailable", "session.refreshing");
    try { return await f(); } finally { await this.unlock(key).catch(() => undefined); }
  }

  // ---------------------------------------------------------------- Übernehmen, Geräte, Abmelden

  /** Refresh-Token der Anmeldung prüfen (einmal auffrischen) und als Sitzung dieses Geräts ablegen. */
  async register(caller: Caller, refreshToken: unknown): Promise<{ created: boolean; info: SessionInfo & { userId: string } }> {
    if (caller.app) throw new GraphError(403, "accessDenied", "session.usersOnly");
    if (typeof refreshToken !== "string" || !refreshToken.trim() || refreshToken.length > 16_384) throw BadRequest("request.missingOrInvalid", { name: "refreshToken" });
    const rt = refreshToken.trim();
    const pre = claimsOf(rt);
    if (!pre) throw BadRequest("session.refreshTokenUnreadable");
    if (pre.typ === "Offline") throw BadRequest("session.offlineTokenRejected");
    if (pre.typ !== "Refresh") throw BadRequest("session.notRefreshToken", { type: String(pre.typ ?? "?") });
    if (pre.sub !== undefined && pre.sub !== caller.id) throw NotYours();
    const sid = typeof pre.sid === "string" && pre.sid ? pre.sid : undefined;
    if (!sid) throw BadRequest("session.refreshTokenNoSid");
    const callerSid = caller.claims.sid;
    if (typeof callerSid === "string" && callerSid !== sid) throw BadRequest("session.sidMismatch");
    const client = this.client(pre.azp as string | undefined);
    if (!client) throw BadRequest("session.clientNotAllowed", { client: String(pre.azp ?? "?") });

    const g = await this.grant(client, rt);
    if (!g.ok) {
      if (UserSessions.dead(g)) throw BadRequest("session.refreshTokenRejected", { detail: g.description || g.error });
      throw this.failure(client, g);
    }
    const now = Date.now();
    const newRt = g.refresh ?? rt;
    const post = claimsOf(newRt);
    if (post?.typ !== "Refresh" || post.sid !== sid) throw BadRequest("session.noMatchingSession");
    const at = claimsOf(g.access) ?? {};
    if (at.sub !== caller.id) throw NotYours();
    if (!this.audOk(at)) throw BadRequest("session.wrongAudience", { audience: this.o.audience });
    if (this.o.verify) {
      try { await this.o.verify(g.access); } catch (e) { throw Upstream("Keycloak", meldung("upstream.sessionTokenUnverifiable", { detail: (e as Error).message })); }
    }
    const expires = UserSessions.expiry(newRt, g, now);
    if (expires <= now) throw BadRequest("session.alreadyExpired");

    const key = keyOf(caller.id, sid);
    return this.locked(key, async () => {
      const old = await kv().get<Stored>(SESSION_NS, key);
      const s: Stored = {
        v: 2, userId: caller.id, sid, clientId: client.id, created: old?.created ?? iso(now), refreshed: iso(now), expires,
        sealed: this.o.vault.seal(key, { refreshToken: newRt }),
      };
      // erneute Übergabe derselben Anmeldung ersetzt das Token; das alte wird NICHT widerrufen (das wäre eine Abmeldung)
      await this.save(s);
      await this.touch(caller.id, sid, true); // die Übergabe ist eigene Aktivität
      this.cache.set(caller.id, { token: g.access, exp: typeof at.exp === "number" ? at.exp * 1000 : now + (g.expiresIn ?? 60) * 1000, key });
      this.log("benutzer-sitzung übernommen", { benutzer: caller.id, sitzung: sessionShortId(sid), client: client.id, ersetzt: !!old });
      return { created: !old, info: { userId: caller.id, ...this.info(s, this.now()) } };
    });
  }

  /** Geräte des Benutzers (neueste zuerst); currentSid markiert die Sitzung des anfragenden Tokens. */
  async list(userId: string, currentSid?: string): Promise<SessionInfo[]> {
    const all = (await kv().list<Stored>(SESSION_NS, `${userId}/`)).map((e) => e.value).filter((s) => s.expires > Date.now());
    all.sort((a, b) => b.refreshed.localeCompare(a.refreshed));
    return Promise.all(all.map(async (s) => this.info(s, await this.activeAt(keyOf(s.userId, s.sid)), currentSid)));
  }

  /** Eine Sitzung beenden: Widerruf bei Keycloak (beendet die SSO-Sitzung) und Eintrag löschen. */
  async signOut(userId: string, sid: string, anlass: string): Promise<{ found: boolean; keycloak: boolean }> {
    const key = keyOf(userId, sid);
    return this.locked(key, async () => {
      this.forget(key);
      // die Anmeldung ist vorbei, auch wenn die Graph sie nicht kannte: ihre Access-Tokens ab sofort ablehnen
      await this.markEnded(sid, anlass);
      const s = await kv().get<Stored>(SESSION_NS, key);
      if (!s) return { found: false, keycloak: true };
      const r = await this.revokeAtKeycloak(s);
      await this.gone(key, anlass);
      this.log("benutzer-sitzung abgemeldet", { benutzer: userId, sitzung: sessionShortId(sid), client: s.clientId, anlass, keycloak: r.ok ? "ok" : `fehlgeschlagen: ${r.grund}` });
      return { found: true, keycloak: r.ok };
    });
  }

  /** Alle Sitzungen des Benutzers beenden („überall abmelden“). */
  async signOutAll(userId: string, anlass: string): Promise<{ count: number; keycloak: boolean }> {
    let keycloak = true;
    let count = 0;
    for (const { value } of await kv().list<Stored>(SESSION_NS, `${userId}/`)) {
      const r = await this.signOut(userId, value.sid, anlass);
      if (r.found) count++;
      keycloak &&= r.keycloak; // jede beendete Sitzung ist per signOut als beendet vermerkt
    }
    return { count, keycloak };
  }

  // ---------------------------------------------------------------- Back-Channel-Logout (OIDC)

  /**
   * Logout-Token des Realms prüfen (OpenID Connect Back-Channel Logout 1.0, Abschnitt 2.6) und die passenden Sitzungen
   * entfernen: Signatur (JWKS), iss, aud = ein zugelassener Client, iat (höchstens 10 min alt), exp falls vorhanden,
   * sub oder sid, events mit dem Back-Channel-Logout-Ereignis, kein nonce, jti nur einmal. Die SSO-Sitzung ist bei
   * Keycloak schon beendet; kein Widerruf nötig. Liefert die Zahl der entfernten Sitzungen.
   */
  async backchannelLogout(token: unknown): Promise<number> {
    if (typeof token !== "string" || !token) throw new LogoutTokenError("logout_token fehlt.");
    if (!this.o.keys) throw new LogoutTokenError("Schlüssel des Realms nicht eingerichtet.");
    let c: JWTPayload & Record<string, unknown>;
    try {
      ({ payload: c } = (await jwtVerify(token, this.o.keys, {
        issuer: this.o.issuer,
        audience: this.o.clients.filter((x) => x.secret).map((x) => x.id),
        requiredClaims: ["iat"],
        maxTokenAge: "10m",
        clockTolerance: 30,
      })) as { payload: JWTPayload & Record<string, unknown> });
    } catch (e) {
      throw new LogoutTokenError(`Logout-Token ungültig: ${(e as Error).message}`);
    }
    const ev = c.events as Record<string, unknown> | undefined;
    if (!ev || typeof ev !== "object" || typeof ev[BCL_EVENT] !== "object" || ev[BCL_EVENT] === null || Array.isArray(ev[BCL_EVENT])) {
      throw new LogoutTokenError("Logout-Token ohne Back-Channel-Logout-Ereignis (events).");
    }
    if ("nonce" in c) throw new LogoutTokenError("Logout-Token darf kein nonce enthalten.");
    const sub = typeof c.sub === "string" && c.sub ? c.sub : undefined;
    const sid = typeof c.sid === "string" && c.sid ? c.sid : undefined;
    if (!sub && !sid) throw new LogoutTokenError("Logout-Token ohne sub und sid.");
    if (typeof c.jti === "string" && c.jti && !(await kv().putIfAbsent(JTI_NS, c.jti, 1, 3600))) throw new LogoutTokenError("Logout-Token wurde schon verwendet (jti).");

    // gemeinsames Abmelden: die SSO-Sitzung (ohne sid: alle bis iat) gilt ab sofort nicht mehr, auch für Access-Tokens
    if (sid) await this.markEnded(sid, "back-channel-logout");
    else await this.markEndedUser(sub!, "back-channel-logout", typeof c.iat === "number" ? c.iat : undefined);
    const hits = (await kv().list<Stored>(SESSION_NS, sub ? `${sub}/` : "")).map((e) => e.value).filter((s) => (sid ? s.sid === sid : true) && (sub ? s.userId === sub : true));
    for (const s of hits) {
      await this.gone(keyOf(s.userId, s.sid), "back-channel-logout");
      this.log("benutzer-sitzung abgemeldet", { benutzer: s.userId, sitzung: sessionShortId(s.sid), client: s.clientId, anlass: "back-channel-logout" });
    }
    return hits.length;
  }

  // ---------------------------------------------------------------- Auffrischen (nur bei Bedarf)

  /** Auffrischen unter gehaltener Sperre; speichert das rotierte Refresh-Token, löscht beendete Sitzungen. */
  private async refreshLocked(s: Stored): Promise<Refreshed> {
    const key = keyOf(s.userId, s.sid);
    const drop = async (grund: string): Promise<Refreshed> => {
      await this.gone(key, "verworfen");
      this.log("benutzer-sitzung verworfen", { benutzer: s.userId, sitzung: sessionShortId(s.sid), client: s.clientId, grund });
      return { kind: "dropped", grund };
    };
    const rt = this.o.vault.open<{ refreshToken: string }>(key, s.sealed)?.refreshToken;
    if (!rt) return drop("Tresor-Eintrag unlesbar (anderer GRAPH_VAULT_KEY?)");
    const c = this.client(s.clientId);
    if (!c) throw new GraphError(500, "generalException", "session.clientNotConfigured", { client: s.clientId });
    const g = await this.grant(c, rt);
    if (!g.ok) {
      if (UserSessions.dead(g)) return drop(`von Keycloak abgelehnt: ${g.description || g.error}`);
      throw this.failure(c, g);
    }
    const now = Date.now();
    const at = claimsOf(g.access) ?? {};
    if (at.sub !== s.userId) throw new GraphError(500, "generalException", "session.foreignAccessToken");
    if (!this.audOk(at)) throw new GraphError(500, "generalException", "session.missingAudience", { audience: this.o.audience });
    const newRt = g.refresh ?? rt;
    const next: Stored = { ...s, refreshed: iso(now), expires: UserSessions.expiry(newRt, g, now) || s.expires };
    // Keycloak liefert je Auffrischung ein neues Refresh-Token (exp nach Leerlauf/Höchstdauer der SSO-Sitzung): sofort speichern
    if (newRt !== rt) next.sealed = this.o.vault.seal(key, { refreshToken: newRt });
    await this.save(next);
    const exp = typeof at.exp === "number" ? at.exp * 1000 : now + (g.expiresIn ?? 60) * 1000;
    this.cache.set(s.userId, { token: g.access, exp, key });
    this.log("benutzer-sitzung aufgefrischt", { benutzer: s.userId, sitzung: sessionShortId(s.sid), client: s.clientId });
    return { kind: "ok", token: g.access, exp };
  }

  /**
   * Access-Token des Benutzers (aud idiotencloud-graph) für Hintergrund- und Anwendungszugriffe – die eigenen Anfragen des
   * Benutzers laufen mit seinem eigenen Token. Ein geholtes Token wird bis eine Minute vor Ablauf genutzt, solange die
   * Sitzung, aus der es stammt, noch besteht (Abmelden wirkt sofort, auch auf anderen Instanzen). Aufgefrischt wird nur
   * eine Sitzung mit eigener Aktivität innerhalb der Leerlaufzeit, damit diese Zugriffe die SSO-Sitzung nicht verlängern.
   * Sonst 403 „nicht angemeldet“.
   */
  async accessToken(userId: string): Promise<string> {
    const c = this.cache.get(userId);
    if (c && c.exp - 60_000 > this.now()) {
      if (await kv().get(SESSION_NS, c.key)) return c.token;
      this.cache.delete(userId);
    }
    let p = this.inflight.get(userId);
    if (!p) {
      p = this.fresh(userId).finally(() => this.inflight.delete(userId));
      this.inflight.set(userId, p);
    }
    return p;
  }

  /**
   * Access-Token aus GENAU dieser Sitzung (Keycloak-ID + sid), z. B. für den MCP-Zugang des Assistenten, der an die
   * Anmeldung eines Geräts gebunden ist. Gleiche Regeln wie accessToken(): Abmelden wirkt sofort, aufgefrischt wird nur
   * bei eigener Aktivität innerhalb der Leerlaufzeit; sonst 403 „nicht angemeldet“.
   */
  async sessionAccessToken(userId: string, sid: string): Promise<string> {
    const key = keyOf(userId, sid);
    if (!(await kv().get(SESSION_NS, key))) throw NotSignedIn();
    const c = this.cache.get(userId);
    if (c && c.key === key && c.exp - 60_000 > this.now()) return c.token;
    const fk = `sitzung:${key}`;
    let p = this.inflight.get(fk);
    if (!p) {
      p = (async () => {
        if ((await this.activeAt(key)) === undefined) {
          this.log("benutzer-sitzung ruht", { benutzer: userId, sitzungen: 1, grund: "keine eigene Aktivität innerhalb der Leerlaufzeit" });
          throw NotSignedIn();
        }
        const r = await this.locked(key, async () => {
          const s = await kv().get<Stored>(SESSION_NS, key);
          return s ? this.refreshLocked(s) : ({ kind: "dropped", grund: "eben beendet" } as Refreshed);
        });
        if (r.kind !== "ok") throw NotSignedIn();
        return r.token;
      })().finally(() => this.inflight.delete(fk));
      this.inflight.set(fk, p);
    }
    return p;
  }

  private async fresh(userId: string): Promise<string> {
    const all = (await kv().list<Stored>(SESSION_NS, `${userId}/`)).map((e) => e.value).sort((a, b) => b.refreshed.localeCompare(a.refreshed));
    let err: unknown;
    let idle = 0;
    for (const cand of all) {
      const key = keyOf(userId, cand.sid);
      // keine eigene Aktivität innerhalb der Leerlaufzeit: nicht auffrischen (Keycloak lässt die Sitzung auslaufen)
      if ((await this.activeAt(key)) === undefined) { idle++; continue; }
      try {
        const r = await this.locked(key, async () => {
          const s = await kv().get<Stored>(SESSION_NS, key);
          return s ? this.refreshLocked(s) : ({ kind: "dropped", grund: "eben beendet" } as Refreshed);
        });
        if (r.kind === "ok") return r.token;
      } catch (e) {
        err = e; // Keycloak gestört o. Ä.: nächste Sitzung versuchen, sonst diesen Fehler melden
        this.log("benutzer-sitzung fehler", { benutzer: userId, sitzung: sessionShortId(cand.sid), grund: (e as Error).message });
      }
    }
    if (idle && !err) this.log("benutzer-sitzung ruht", { benutzer: userId, sitzungen: idle, grund: "keine eigene Aktivität innerhalb der Leerlaufzeit" });
    // err ist der unveränderte Fehler der letzten versuchten Sitzung (z. B. von Keycloak) und wird so weitergereicht
    // eslint-disable-next-line @typescript-eslint/only-throw-error
    throw err ?? NotSignedIn();
  }
}

/** Eigene Aktivität eines Benutzers (delegiertes Token mit sid) vermerken; still, wenn Sitzungen nicht eingerichtet sind. */
export async function touchUserActivity(caller: Caller | undefined): Promise<void> {
  if (!current || !caller || caller.app) return;
  const sid = caller.claims.sid;
  if (typeof sid !== "string" || !sid) return;
  await current.touch(caller.id, sid).catch(() => undefined);
}

// ---------------------------------------------------------------- beendete Anmeldungen prüfen (auth.ts)

/** beendet (sicher, bis Ablauf des Vermerks) bzw. eben geprüft und nicht beendet (kurz, wegen anderer Instanzen) */
const endedLocal = new Map<string, number>();
const notEndedLocal = new Map<string, number>();
/** so lange gilt „nicht beendet“ je Sitzung, bevor die Ablage erneut gefragt wird (Abmelden auf anderen Instanzen) */
const RECHECK_MS = 5_000;

/**
 * Gehört ein (signaturgeprüftes) Access-Token zu einer beendeten Anmeldung? Abmelden in einem Dienst beendet die
 * SSO-Sitzung bei Keycloak, Keycloak meldet das per Back-Channel-Logout; ab dann lehnt die Graph die Tokens dieser
 * Sitzung ab (sonst gälten sie bis zu ihrem Ablauf weiter). Still false, wenn Sitzungen nicht eingerichtet sind.
 */
export async function sessionEnded(claims: { sub?: unknown; sid?: unknown; iat?: unknown }): Promise<boolean> {
  if (!current) return false;
  const now = Date.now();
  const sid = typeof claims.sid === "string" && claims.sid ? claims.sid : undefined;
  const sub = typeof claims.sub === "string" && claims.sub ? claims.sub : undefined;
  if (!sid && !sub) return false;
  if (sid && (endedLocal.get(`sid:${sid}`) ?? 0) > now) return true;
  const ck = `${sub ?? ""}|${sid ?? ""}`;
  if ((notEndedLocal.get(ck) ?? 0) > now) return false;
  if (sid && (await kv().get(ENDED_NS, `sid:${sid}`))) {
    endedLocal.set(`sid:${sid}`, now + ENDED_TTL_S * 1000);
    return true;
  }
  if (sub) {
    const all = await kv().get<{ at: number }>(ENDED_NS, `sub:${sub}`);
    const iat = typeof claims.iat === "number" ? claims.iat : 0;
    if (all && iat <= all.at) return true;
  }
  notEndedLocal.set(ck, now + RECHECK_MS);
  if (notEndedLocal.size > 10_000) for (const [k, v] of notEndedLocal) if (v <= now) notEndedLocal.delete(k);
  if (endedLocal.size > 10_000) for (const [k, v] of endedLocal) if (v <= now) endedLocal.delete(k);
  return false;
}

/** Nur für Tests: Zwischenspeicher der Prüfung leeren. */
export function clearEndedCache() {
  endedLocal.clear();
  notEndedLocal.clear();
}

// ---------------------------------------------------------------- Ende einer Sitzung (für abhängige Zugänge)

/** Wird gerufen, wenn eine Sitzung endet (Abmelden, Back-Channel-Logout, von Keycloak verworfen). */
export type SessionEndedListener = (userId: string, sid: string, anlass: string) => void | Promise<void>;
const endedListeners = new Set<SessionEndedListener>();
/** Folge-Abmeldung anmelden; liefert die Abmeldung des Hörers. */
export function onUserSessionEnded(f: SessionEndedListener): () => void {
  endedListeners.add(f);
  return () => endedListeners.delete(f);
}

// ---------------------------------------------------------------- zentrale Instanz

let current: UserSessions | undefined;
export function setUserSessions(s: UserSessions | undefined) {
  current = s;
}
export function userSessions(): UserSessions {
  if (!current) throw new GraphError(503, "serviceNotAvailable", "session.notConfigured");
  return current;
}

/** Frisches Access-Token (aud idiotencloud-graph) aus einer lebenden Sitzung des Benutzers (Keycloak-ID). */
export async function userAccessToken(userId: string): Promise<string> {
  return userSessions().accessToken(userId);
}

// Zentrale Zuordnung: userId aus dem Pfad (Keycloak-ID, Benutzername oder UPN/Mail) -> Benutzer mit Postfachadresse.
// Quelle ist die Keycloak-Admin-API (Dienstkonto); Treffer werden kurz zwischengespeichert.
import type { Caller } from "../auth.js";
import { Keycloak, type KcUser } from "../directory/keycloak.js";
import { GraphError } from "../errors.js";
import { services } from "./services.js";

export interface Identity {
  /** Keycloak-ID (sub) */
  id: string;
  username: string;
  /** Postfachadresse (Mail im Verzeichnis) */
  mail?: string;
  displayName?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HIT_MS = 10 * 60_000;
const MISS_MS = 60_000;
const cache = new Map<string, { at: number; v?: Identity }>();

/** Graph-Fehler für unbekannte Benutzer in /users/{id}/… */
export const InvalidUser = (id: string) => new GraphError(404, "ErrorInvalidUser", "auth.invalidUser", { id });

const norm = (s: string) => s.trim().toLowerCase();
const fromKc = (u: KcUser): Identity => ({
  id: u.id,
  username: u.username,
  mail: u.email?.toLowerCase(),
  displayName: [u.firstName, u.lastName].filter(Boolean).join(" ") || u.username,
});

/** Zeigt die userId auf den Aufrufer selbst? (ohne Netz: ID, Benutzername, Mail) */
export function isSelf(caller: Caller, userId: string | undefined): boolean {
  if (userId === undefined) return true;
  const u = norm(userId);
  return [caller.id, caller.username, caller.email].some((x) => x !== undefined && norm(x) === u);
}

/** Identität des Aufrufers aus dem Token (ohne Netz). */
export function selfIdentity(caller: Caller): Identity {
  return { id: caller.id, username: caller.username, mail: caller.email?.toLowerCase(), displayName: caller.name };
}

/** userId auflösen; undefined, wenn es den Benutzer nicht gibt. */
export async function lookupUser(userId: string): Promise<Identity | undefined> {
  const key = norm(userId);
  const c = cache.get(key);
  if (c && Date.now() - c.at < (c.v ? HIT_MS : MISS_MS)) return c.v;
  const k = new Keycloak(await services().directory());
  let hit: KcUser | undefined;
  if (UUID.test(key)) hit = await k.user(key);
  if (!hit && key.includes("@")) hit = (await k.users({ email: key, exact: true })).find((u) => u.email?.toLowerCase() === key);
  if (!hit) hit = (await k.users({ username: key, exact: true })).find((u) => u.username.toLowerCase() === key);
  const v = hit ? fromKc(hit) : undefined;
  cache.set(key, { at: Date.now(), v });
  if (v) for (const alias of [v.id, v.username, v.mail]) if (alias) cache.set(norm(alias), { at: Date.now(), v });
  if (cache.size > 5000) for (const [kk, e] of cache) if (Date.now() - e.at > HIT_MS) cache.delete(kk);
  return v;
}

/** Zielbenutzer eines Aufrufs: ohne userId (oder userId = Aufrufer) der Aufrufer selbst, sonst Verzeichnis. */
export async function resolveTarget(caller: Caller, userId?: string): Promise<Identity> {
  if (!caller.app && isSelf(caller, userId)) return selfIdentity(caller);
  if (userId === undefined) throw new GraphError(400, "BadRequest", "auth.meNeedsUser");
  const v = await lookupUser(userId);
  if (!v) throw InvalidUser(userId);
  return v;
}

/** Für Tests: Zwischenspeicher leeren. */
export function clearIdentityCache() {
  cache.clear();
}

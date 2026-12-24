// MCP-Zugänge des Assistenten: opencode spricht die Graph als MCP-Server an, aber nie mit einem Langzeit-Token.
// - Die Weiche (assistant/hub.ts) stellt beim Start des opencode-Prozesses eines Benutzers einen Zugang aus: ein
//   zufälliger Wert (icmcp_…), gespeichert nur als SHA-256 im KvStore, gebunden an Benutzer UND Sitzung (sid) des Geräts,
//   von dem aus der Benutzer den Assistenten zuletzt benutzt hat.
// - Jeder MCP-Aufruf prüft: Zugang bekannt, Sitzung lebt (lib/sessions.ts). Das Access-Token für die inneren Graph-
//   Anfragen kommt aus genau dieser Sitzung und wird nur bei eigener Aktivität innerhalb der Leerlaufzeit aufgefrischt.
// - Abmelden, Back-Channel-Logout, Keycloak-Ablauf oder Sperre (invalid_grant) beenden die Sitzung und damit den Zugang
//   sofort; die Weiche beendet zusätzlich den opencode-Prozess und löscht den Zugang (revoke).
// Greppbar: "mcp-zugang ausgestellt|gebunden|verweigert|beendet". Der Zugang selbst wird nie protokolliert.
import { createHash, randomBytes } from "node:crypto";
import { kv } from "../lib/store.js";
import { sessionShortId, userSessions } from "../lib/sessions.js";

export const GRANT_PREFIX = "icmcp_";
const NS = "assistent-mcp";
/** Sicherheitsnetz: ein Zugang lebt höchstens so lange (die Weiche löscht ihn mit dem Prozess) */
const MAX_TTL_S = 12 * 3600;

interface Grant {
  userId: string;
  sid: string;
  created: string;
}

const hash = (t: string) => createHash("sha256").update(t, "utf8").digest("base64url");

type Log = (msg: string, extra?: Record<string, unknown>) => void;
let log: Log = () => undefined;
export function setGrantLog(f: Log) {
  log = f;
}
/** Log des MCP-Servers (Zugänge und Werkzeuge), vom Betrieb gesetzt */
export const mcpLog: Log = (msg, extra) => log(msg, extra);

/** Neuen Zugang für Benutzer + Sitzung ausstellen; der Klartext geht nur an den opencode-Prozess. */
export async function issueGrant(userId: string, sid: string): Promise<string> {
  const token = GRANT_PREFIX + randomBytes(32).toString("base64url");
  await kv().put<Grant>(NS, hash(token), { userId, sid, created: new Date().toISOString() }, MAX_TTL_S);
  log("mcp-zugang ausgestellt", { benutzer: userId, sitzung: sessionShortId(sid) });
  return token;
}

/** Zugang an die Sitzung binden, von der aus der Benutzer gerade arbeitet (anderes Gerät). */
export async function bindGrant(token: string, userId: string, sid: string): Promise<void> {
  const h = hash(token);
  const g = await kv().get<Grant>(NS, h);
  if (!g || g.userId !== userId || g.sid === sid) return;
  await kv().put<Grant>(NS, h, { ...g, sid }, MAX_TTL_S);
  log("mcp-zugang gebunden", { benutzer: userId, sitzung: sessionShortId(sid) });
}

export async function revokeGrant(token: string, anlass: string): Promise<void> {
  const h = hash(token);
  const g = await kv().get<Grant>(NS, h);
  await kv().delete(NS, h);
  if (g) log("mcp-zugang beendet", { benutzer: g.userId, sitzung: sessionShortId(g.sid), anlass });
}

export type GrantCheck =
  | { ok: true; userId: string; sid: string }
  | { ok: false; grund: "unbekannt" | "abgemeldet" };

/** Zugang prüfen: bekannt und Sitzung lebt. */
export async function checkGrant(token: string): Promise<GrantCheck> {
  if (!token.startsWith(GRANT_PREFIX) || token.length > 200) return { ok: false, grund: "unbekannt" };
  const g = await kv().get<Grant>(NS, hash(token));
  if (!g) return { ok: false, grund: "unbekannt" };
  if (!(await userSessions().alive(g.userId, g.sid))) return { ok: false, grund: "abgemeldet" };
  return { ok: true, userId: g.userId, sid: g.sid };
}

/** Access-Token des Benutzers aus der gebundenen Sitzung (403, wenn nicht angemeldet oder zu lange untätig). */
export const grantAccessToken = (g: { userId: string; sid: string }) => userSessions().sessionAccessToken(g.userId, g.sid);

export const logGrantDenied = (grund: string, extra: Record<string, unknown> = {}) => log("mcp-zugang verweigert", { grund, ...extra });

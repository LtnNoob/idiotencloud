// Tunnel zum Cloud-Rechner: Die Graph ist nur das Relais (tunnel/relay.ts). Sie reicht WireGuard-Datagramme zwischen
// dem Browser und dem Pförtner im LAN durch, kennt keinen Schlüssel und sieht nur Chiffrat. Was im Tunnel erreichbar
// ist und wer dort hinein darf, entscheidet allein der Pförtner (apps/tunnel) – diese Datei entscheidet nur, wer
// überhaupt einen Kanal zum Pförtner bekommt.
//
// Oberfläche (delegiert, nur Benutzer aus TUNNEL_BENUTZER, keine Anwendungen, keine Vertretung, optional MFA):
//   GET  /v1.0/me/tunnel            { gateOnline, channels }
//   POST /v1.0/me/tunnel/tickets    Einmal-Ticket (30 s) für die WebSocket-Verbindung des Browsers
// WebSocket (kein Fastify-Pfad, Upgrade am Server):
//   /tunnel/v1/klient?ticket=…      Browser, nur mit Ticket und erlaubter Origin
//   /tunnel/v1/tor                  Pförtner, Authorization: Bearer <token> (hier nur als SHA-256 bekannt)
// Greppbar: "tunnel ticket|tor verbunden|tor getrennt|kanal offen|kanal zu|kanal getrennt|abgelehnt". Tickets und Tokens nie im Log.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { authenticate, fromTrustedClient, type Caller } from "../auth.js";
import { GraphError } from "../errors.js";
import { starkAngemeldet } from "../fern/config.js";
import { onUserSessionEnded } from "../lib/sessions.js";
import { kv } from "../lib/store.js";
import { ownerOnly } from "../mail/external.js";
import { tunnelConfig, tunnelErlaubt } from "./config.js";
import { TunnelRelay, setTunnelRelay, type TunnelPerson } from "./relay.js";

const TAG = "Tunnel";
const security = [{ bearer: [] }];
const TICKET_NS = "tunnel.ticket";
const TICKET_USED_NS = "tunnel.ticket-benutzt";
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

type TunnelLog = (msg: string, extra?: Record<string, unknown>) => void;
let log: TunnelLog | undefined;
/** Protokoll des Tunnels (Tests); ohne Angabe das Fastify-Log */
export function setTunnelLog(f: TunnelLog | undefined) { log = f; }

interface Ticket extends TunnelPerson { expires: number }

/** Einmal-Ticket anlegen; in der Ablage liegt nur sein Hash. */
export async function createTicket(p: TunnelPerson): Promise<{ ticket: string; expires: number }> {
  const ticket = randomBytes(32).toString("base64url");
  const expires = Date.now() + tunnelConfig.ticketMs;
  await kv().put<Ticket>(TICKET_NS, sha256(ticket), { ...p, expires }, Math.ceil(tunnelConfig.ticketMs / 1000));
  return { ticket, expires };
}

/** Ticket einlösen (genau einmal); die Freischaltung der Person wird dabei noch einmal geprüft. */
export async function redeemTicket(ticket: string): Promise<TunnelPerson | undefined> {
  const h = sha256(ticket);
  const t = await kv().get<Ticket>(TICKET_NS, h);
  if (!t || t.expires <= Date.now()) return undefined;
  if (!(await kv().putIfAbsent(TICKET_USED_NS, h, { at: Date.now() }, 600))) return undefined;
  await kv().delete(TICKET_NS, h);
  if (!tunnelErlaubt(t.username)) return undefined;
  return { userId: t.userId, username: t.username, ...(t.sid ? { sid: t.sid } : {}) };
}

/** Token des Pförtners gegen den hinterlegten SHA-256 prüfen. */
export function torTokenOk(token: string): boolean {
  const soll = tunnelConfig.torTokenSha256;
  if (!/^[0-9a-f]{64}$/.test(soll) || token.length < 32 || token.length > 200) return false;
  return timingSafeEqual(createHash("sha256").update(token, "utf8").digest(), Buffer.from(soll, "hex"));
}

export async function tunnelRoutes(app: FastifyInstance) {
  const L: TunnelLog = (msg, extra) => {
    if (log) return log(msg, extra);
    if (/abgelehnt/.test(msg)) app.log.warn(extra ?? {}, msg);
    else app.log.info(extra ?? {}, msg);
  };
  const relay = new TunnelRelay({
    ticket: redeemTicket,
    tor: torTokenOk,
    get origins() { return tunnelConfig.origins; },
    log: L,
  });
  setTunnelRelay(relay);
  // WebSocket-Anfragen gehen an Fastify vorbei; was nicht zum Tunnel gehört, wird geschlossen.
  app.server.on("upgrade", (req, sock, head) => {
    if (!relay.handleUpgrade(req, sock, head)) sock.destroy();
  });
  // Ende der Anmeldung (Abmelden, Back-Channel-Logout, von Keycloak verworfen/gesperrt): offene Kanäle dieser Anmeldung
  // schließen – ein Tunnel ins LAN darf Abmelden und Sperre nicht überleben.
  const unhook = onUserSessionEnded((userId, sid, anlass) => {
    const n = relay.trennen(userId, sid);
    if (n) L("tunnel kanal getrennt", { userId, kanaele: n, anlass });
  });
  app.addHook("onClose", async () => { unhook(); relay.close(); });

  /** Aufrufer der Oberfläche: delegiert, freigeschaltet, keine Vertretung, ggf. starke Anmeldung. */
  async function tunnelCaller(req: FastifyRequest): Promise<Caller> {
    const c = await authenticate(req);
    if (c.claims?.impersonator !== undefined) {
      L("tunnel abgelehnt", { userId: c.id, grund: "vertretung" });
      throw new GraphError(403, "ErrorAccessDenied", "tunnel.impersonationDenied");
    }
    ownerOnly(c);
    // nur aus der Oberfläche: ein Token eines angebundenen MCP-Clients (Connector) bekommt keinen Kanal ins LAN
    if (!fromTrustedClient(c)) {
      L("tunnel abgelehnt", { userId: c.id, grund: "client nicht vertraut" });
      throw new GraphError(403, "ErrorAccessDenied", "auth.clientNotTrusted");
    }
    if (!tunnelErlaubt(c.username)) {
      L("tunnel abgelehnt", { userId: c.id, grund: "nicht freigeschaltet" });
      throw new GraphError(403, "ErrorAccessDenied", "tunnel.notEnabled");
    }
    if (tunnelConfig.mfaPflicht && !starkAngemeldet(c.claims as Record<string, unknown>)) {
      L("tunnel abgelehnt", { userId: c.id, grund: "keine starke anmeldung" });
      // eigener Code: daran erkennt die Oberfläche, dass sie die Nachfrage (Kennwort + Einmalcode) bei Keycloak starten soll
      throw new GraphError(403, "strongAuthenticationRequired", "tunnel.mfaRequired");
    }
    return c;
  }

  // höchstens 10 Tickets je Person und Minute (ein Ticket = ein Verbindungsversuch)
  const zuletzt = new Map<string, number[]>();
  function bremse(userId: string): boolean {
    const jetzt = Date.now();
    const l = (zuletzt.get(userId) ?? []).filter((t) => jetzt - t < 60_000);
    if (l.length >= 10) { zuletzt.set(userId, l); return false; }
    l.push(jetzt);
    zuletzt.set(userId, l);
    if (zuletzt.size > 1000) for (const [k, v] of zuletzt) if (!v.some((t) => jetzt - t < 60_000)) zuletzt.delete(k);
    return true;
  }

  const s = (summary: string) => ({ schema: { summary, tags: [TAG], security } });

  app.get("/v1.0/me/tunnel", s("Tunnel status (gate online, own channels)"), async (req) => {
    const c = await tunnelCaller(req);
    return { gateOnline: relay.torOnline, channels: relay.kanaeleVon(c.id) };
  });

  app.post("/v1.0/me/tunnel/tickets", s("One-time ticket for the tunnel relay"), async (req, reply) => {
    const c = await tunnelCaller(req);
    if (!bremse(c.id)) {
      L("tunnel abgelehnt", { userId: c.id, grund: "zu viele tickets" });
      throw new GraphError(429, "TooManyRequests", "tunnel.tooManyTickets");
    }
    const sid = typeof c.claims?.sid === "string" && c.claims.sid ? c.claims.sid : undefined;
    const t = await createTicket({ userId: c.id, username: c.username ?? "", ...(sid ? { sid } : {}) });
    L("tunnel ticket", { userId: c.id });
    // gatePublicKey: der öffentliche WireGuard-Schlüssel des Pförtners (kein Geheimnis). Der Browser braucht ihn für den
    // Tunnel; an einem beliebigen PC kann ihn niemand von Hand hinterlegen, deshalb nennt ihn die Graph.
    return reply.code(201).send({ ticket: t.ticket, expiresDateTime: new Date(t.expires).toISOString(), path: "/tunnel/v1/klient", gateOnline: relay.torOnline, gatePublicKey: tunnelConfig.torOeffentlich || undefined });
  });
}

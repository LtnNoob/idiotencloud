// Tunnel-Relais: reicht WireGuard-Datagramme zwischen Browser und Pförtner (Gegenstelle im LAN) durch.
// Das Relais kennt keinen Schlüssel und sieht nur Chiffrat; es entscheidet nur, WER einen Kanal bekommt.
//
//   GET /tunnel/v1/tor      WebSocket des Pförtners, Authorization: Bearer <token>; höchstens einer, ein neuer ersetzt
//                           den alten. Rahmen in beide Richtungen: 8 Byte Kanal + Datagramm.
//   GET /tunnel/v1/klient   WebSocket eines Browsers, ?ticket=<einmal-ticket> (holt die Oberfläche vorher mit der
//                           Anmeldung der Person, tunnel/routes.ts). Rahmen: nur das Datagramm. Je Verbindung ein
//                           zufälliger Kanal.
// Gleiches Protokoll wie das Probe-Relais in apps/tunnel/relais (Go) – dort steht die Gegenseite.
//
// Bewusst ohne Abhängigkeit zum Rest der Graph (nur lib/ws.ts): alles, was Anmeldung ist, kommt über TunnelDeps herein.
// Greppbar: "tunnel tor verbunden|tor getrennt|kanal offen|kanal zu|abgelehnt". Inhalte erscheinen nie im Log.
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { wsAblehnen, wsAnnehmen, type WsConn } from "../lib/ws.js";

/** größtes Datagramm (inneres Paket höchstens 1280 Byte + WireGuard-Kopf; Reserve) – wie wsbind.MaxPaket */
export const MAX_PAKET = 2048;

/** sid: SSO-Sitzung, aus der das Ticket stammt – der Kanal endet mit ihr (Abmelden, Sperre) */
export interface TunnelPerson { userId: string; username: string; sid?: string }

export interface TunnelDeps {
  /** Ticket einlösen (einmalig); undefined = unbekannt, abgelaufen oder schon benutzt */
  ticket(ticket: string): Promise<TunnelPerson | undefined>;
  /** Token des Pförtners prüfen */
  tor(token: string): boolean;
  /** erlaubte Origin-Werte der Browser-Seite (z. B. https://wolke.example) */
  origins: Set<string>;
  /** false nur für Proben ohne Browser: Verbindungen ohne Origin-Kopf zulassen */
  originPflicht?: boolean;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** Kanäle je Person / insgesamt */
  maxJePerson?: number;
  maxGesamt?: number;
  /** Datagramme je Sekunde und Kanal, darüber wird verworfen */
  maxPaketeJeSekunde?: number;
  /** Kanal ohne Datagramm vom Browser nach so vielen ms schließen */
  leerlaufMs?: number;
  pingMs?: number;
}

interface Kanal {
  id: Buffer;
  ws: WsConn;
  person: TunnelPerson;
  seit: number;
  zuletzt: number;
  pakete: number;
  bytes: number;
  fenster: number;
  imFenster: number;
}

/** Stau Richtung Empfänger, ab dem verworfen wird (WireGuard verträgt Verlust, Stau nicht) */
const MAX_STAU = 4 * 1024 * 1024;

export class TunnelRelay {
  private tor?: WsConn;
  private kanaele = new Map<string, Kanal>();
  private waechter: NodeJS.Timeout;

  constructor(private deps: TunnelDeps) {
    this.waechter = setInterval(() => this.aufraeumen(), 15_000);
    this.waechter.unref();
  }

  get torOnline(): boolean { return !!this.tor?.open; }
  kanaeleVon(userId: string): number {
    let n = 0;
    for (const k of this.kanaele.values()) if (k.person.userId === userId) n++;
    return n;
  }

  private log(msg: string, extra?: Record<string, unknown>) { this.deps.log?.(msg, extra); }

  /** Upgrade-Anfrage behandeln; false = nicht unser Pfad (der Aufrufer schließt die Verbindung). */
  handleUpgrade(req: IncomingMessage, sock: Duplex, head: Buffer): boolean {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/tunnel/v1/tor") { this.torAnnehmen(req, sock, head); return true; }
    if (url.pathname === "/tunnel/v1/klient") { void this.klientAnnehmen(req, sock, head, url.searchParams.get("ticket") ?? ""); return true; }
    return false;
  }

  /** alle Verbindungen schließen (Abschalten, Tests) */
  close(): void {
    clearInterval(this.waechter);
    this.tor?.close(1001);
    for (const k of [...this.kanaele.values()]) k.ws.close(1001);
  }

  private torAnnehmen(req: IncomingMessage, sock: Duplex, head: Buffer): void {
    const h = req.headers.authorization;
    const token = typeof h === "string" && h.startsWith("Bearer ") ? h.slice(7).trim() : "";
    if (!token || !this.deps.tor(token)) {
      this.log("tunnel abgelehnt", { grund: "tor-token ungueltig", ip: req.socket.remoteAddress });
      return wsAblehnen(sock, 401);
    }
    const ws = wsAnnehmen(req, sock, head, { maxPayload: MAX_PAKET + 8, pingMs: this.deps.pingMs ?? 30_000 });
    if (!ws) return;
    const alt = this.tor;
    this.tor = ws;
    if (alt?.open) alt.close(1008);
    this.log("tunnel tor verbunden", { ersetzt: !!alt });
    ws.onMessage = (b) => {
      if (b.length <= 8) return;
      const k = this.kanaele.get(b.toString("hex", 0, 8));
      if (!k || k.ws.stau > MAX_STAU) return;
      k.ws.send(b.subarray(8));
    };
    ws.onClose = () => {
      if (this.tor === ws) {
        this.tor = undefined;
        this.log("tunnel tor getrennt");
      }
    };
  }

  private async klientAnnehmen(req: IncomingMessage, sock: Duplex, head: Buffer, ticket: string): Promise<void> {
    const ablehnen = (status: number, grund: string, extra: Record<string, unknown> = {}) => {
      this.log("tunnel abgelehnt", { grund, ...extra });
      wsAblehnen(sock, status);
    };
    const origin = req.headers.origin;
    if (typeof origin === "string" ? !this.deps.origins.has(origin) : this.deps.originPflicht !== false) return ablehnen(403, "origin");
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(ticket)) return ablehnen(401, "ticket fehlt");
    let person: TunnelPerson | undefined;
    try { person = await this.deps.ticket(ticket); } catch { person = undefined; }
    if (!person) return ablehnen(401, "ticket ungueltig");
    if (sock.destroyed) return;
    if (this.kanaele.size >= (this.deps.maxGesamt ?? 20)) return ablehnen(503, "zu viele kanaele", { userId: person.userId });
    if (this.kanaeleVon(person.userId) >= (this.deps.maxJePerson ?? 3)) return ablehnen(429, "zu viele kanaele der person", { userId: person.userId });
    const ws = wsAnnehmen(req, sock, head, { maxPayload: MAX_PAKET, pingMs: this.deps.pingMs ?? 30_000 });
    if (!ws) return;
    let id = randomBytes(8);
    while (this.kanaele.has(id.toString("hex"))) id = randomBytes(8);
    const jetzt = Date.now();
    const k: Kanal = { id, ws, person, seit: jetzt, zuletzt: jetzt, pakete: 0, bytes: 0, fenster: jetzt, imFenster: 0 };
    const key = id.toString("hex");
    this.kanaele.set(key, k);
    // Die Kanal-Kennung im Log ist gekürzt: sie taugt zum Zuordnen, nicht zum Nachbauen.
    this.log("tunnel kanal offen", { userId: person.userId, kanal: key.slice(0, 6), tor: this.torOnline });
    const grenze = this.deps.maxPaketeJeSekunde ?? 4000;
    ws.onMessage = (b) => {
      if (b.length === 0) return;
      const t = Date.now();
      k.zuletzt = t;
      if (t - k.fenster >= 1000) { k.fenster = t; k.imFenster = 0; }
      if (++k.imFenster > grenze) return;
      const tor = this.tor;
      if (!tor?.open || tor.stau > MAX_STAU) return;
      k.pakete++;
      k.bytes += b.length;
      tor.send(Buffer.concat([k.id, b]));
    };
    ws.onClose = () => {
      if (this.kanaele.get(key) !== k) return;
      this.kanaele.delete(key);
      this.log("tunnel kanal zu", { userId: person.userId, kanal: key.slice(0, 6), sekunden: Math.round((Date.now() - k.seit) / 1000), pakete: k.pakete, bytes: k.bytes });
    };
  }

  private aufraeumen(): void {
    const grenze = Date.now() - (this.deps.leerlaufMs ?? 120_000);
    for (const k of [...this.kanaele.values()]) if (k.zuletzt < grenze) k.ws.close(1001);
  }

  /**
   * Kanäle einer Person schließen (Abmelden, Sperren). Mit sid nur die Kanäle dieser Anmeldung – und die, deren
   * Anmeldung unbekannt ist (im Zweifel zu).
   */
  trennen(userId: string, sid?: string): number {
    let n = 0;
    for (const k of [...this.kanaele.values()]) {
      if (k.person.userId !== userId) continue;
      if (sid && k.person.sid && k.person.sid !== sid) continue;
      k.ws.close(1008);
      n++;
    }
    return n;
  }
}

let aktuell: TunnelRelay | undefined;
/** Das Relais des laufenden Dienstes (tunnel/routes.ts legt es an; Tests ersetzen es). */
export const tunnelRelay = (): TunnelRelay | undefined => aktuell;
export function setTunnelRelay(r: TunnelRelay | undefined): void { aktuell = r; }

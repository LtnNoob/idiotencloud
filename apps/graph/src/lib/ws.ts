// Kleinster nötiger WebSocket-Teil (RFC 6455) für das Tunnel-Relais, ohne fremde Bibliothek:
// nur ganze Binär-Rahmen (keine Fragmente, kein Text, keine Erweiterungen), Ping/Pong, Schließen, harte Längengrenze.
// Dieselbe Klasse dient als Server-Seite (erwartet maskierte Rahmen, sendet unmaskiert) und in Tests als Client-Seite
// (mask: true). Alles Unerwartete beendet die Verbindung.
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const wsAccept = (key: string) => createHash("sha1").update(key + GUID).digest("base64");

export interface WsOptions {
  /** größte Nutzlast eines Rahmens in Bytes */
  maxPayload: number;
  /** Abstand eigener Pings (hält die Verbindung durch Zwischenstationen offen); 0 = keine */
  pingMs?: number;
  /** true = Client-Seite (sendet maskiert, erwartet unmaskiert) */
  mask?: boolean;
}

export class WsConn {
  private buf: Buffer = Buffer.alloc(0);
  private closed = false;
  private timer?: NodeJS.Timeout;
  onMessage: (data: Buffer) => void = () => {};
  onClose: (code: number) => void = () => {};

  constructor(private sock: Duplex, private opt: WsOptions, head?: Buffer) {
    sock.on("data", (d: Buffer) => this.feed(d));
    sock.on("close", () => this.finish(1006));
    sock.on("error", () => this.finish(1006));
    if (opt.pingMs) {
      this.timer = setInterval(() => this.frame(0x9, Buffer.alloc(0)), opt.pingMs);
      this.timer.unref();
    }
    if (head?.length) queueMicrotask(() => this.feed(head));
  }

  get open(): boolean { return !this.closed; }
  /** noch nicht abgeflossene Bytes Richtung Gegenseite (für "lieber verwerfen als stauen") */
  get stau(): number { return (this.sock as { writableLength?: number }).writableLength ?? 0; }

  /** Binär-Nachricht senden; false = Verbindung zu */
  send(data: Uint8Array): boolean {
    if (this.closed) return false;
    this.frame(0x2, data);
    return true;
  }

  close(code = 1000): void {
    if (this.closed) return;
    const b = Buffer.alloc(2);
    b.writeUInt16BE(code);
    this.frame(0x8, b);
    this.sock.end();
    this.finish(code);
  }

  private finish(code: number): void {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    // nicht sofort zerstören: ein eben geschriebener Schließen-Rahmen soll noch hinausgehen
    const s = this.sock;
    setTimeout(() => s.destroy(), 1000).unref();
    this.onClose(code);
  }

  private frame(op: number, payload: Uint8Array): void {
    if (this.closed) return;
    const n = payload.length;
    const head = Buffer.alloc(n < 126 ? 2 : n < 65536 ? 4 : 10);
    head[0] = 0x80 | op;
    if (n < 126) head[1] = n;
    else if (n < 65536) { head[1] = 126; head.writeUInt16BE(n, 2); }
    else { head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
    if (this.opt.mask) {
      const key = randomBytes(4);
      const m = Buffer.from(payload);
      for (let i = 0; i < n; i++) m[i] ^= key[i & 3];
      head[1] |= 0x80;
      this.sock.write(Buffer.concat([head, key, m]));
    } else {
      this.sock.write(Buffer.concat([head, payload]));
    }
  }

  private feed(d: Buffer): void {
    if (this.closed) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    for (;;) {
      if (this.closed || this.buf.length < 2) return;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const op = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(this.opt.maxPayload)) return this.close(1009);
        len = Number(big);
        off = 10;
      }
      if (len > this.opt.maxPayload) return this.close(1009);
      // reservierte Bits, Fragmente (FIN fehlt) oder falsche Maskierung: Protokollfehler
      if ((b0 & 0x70) !== 0 || (b0 & 0x80) === 0 || masked === !!this.opt.mask) return this.close(1002);
      const start = off + (masked ? 4 : 0);
      if (this.buf.length < start + len) return;
      const payload = Buffer.from(this.buf.subarray(start, start + len));
      if (masked) {
        const key = this.buf.subarray(off, off + 4);
        for (let i = 0; i < len; i++) payload[i] ^= key[i & 3];
      }
      this.buf = this.buf.subarray(start + len);
      if (op === 0x2) this.onMessage(payload);
      else if (op === 0x9) this.frame(0xa, payload.subarray(0, 125));
      else if (op === 0xa) { /* Pong: nichts zu tun */ }
      else if (op === 0x8) {
        const code = len >= 2 ? payload.readUInt16BE(0) : 1005;
        this.frame(0x8, payload.subarray(0, 2));
        this.sock.end();
        return this.finish(code);
      } else return this.close(1003); // Text und Fortsetzungsrahmen gibt es hier nicht
    }
  }
}

const TEXTE: Record<number, string> = { 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 429: "Too Many Requests", 503: "Service Unavailable" };

/** Upgrade-Anfrage ablehnen (kurze HTTP-Antwort, Verbindung zu). */
export function wsAblehnen(sock: Duplex, status: number): void {
  sock.end(`HTTP/1.1 ${status} ${TEXTE[status] ?? "Error"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** Upgrade-Anfrage annehmen; undefined = keine gültige WebSocket-Anfrage (ist dann schon abgelehnt). */
export function wsAnnehmen(req: IncomingMessage, sock: Duplex, head: Buffer, opt: WsOptions): WsConn | undefined {
  const key = req.headers["sec-websocket-key"];
  if (req.method !== "GET" || String(req.headers.upgrade ?? "").toLowerCase() !== "websocket" || typeof key !== "string"
    || !/^[A-Za-z0-9+/]{22}==$/.test(key) || req.headers["sec-websocket-version"] !== "13") {
    wsAblehnen(sock, 400);
    return undefined;
  }
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`);
  return new WsConn(sock, opt, head);
}

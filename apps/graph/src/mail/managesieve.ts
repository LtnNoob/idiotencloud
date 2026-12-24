// ManageSieve-Client (RFC 5804) ohne Fremdbibliothek: STARTTLS, SASL PLAIN, LISTSCRIPTS, GETSCRIPT, PUTSCRIPT,
// CHECKSCRIPT, SETACTIVE, DELETESCRIPT, HAVESPACE, LOGOUT. Jeder Befehl hat ein Zeitlimit; ohne TLS wird das
// Passwort nie gesendet (requireTls). Antworten werden aus dem Rohpuffer gelesen (Atome, "Strings", {Literale}).
import net from "node:net";
import tls from "node:tls";

export interface ManageSieveOptions {
  host: string;
  port?: number;
  user: string;
  pass: string;
  /** Standard true: ohne erfolgreiches STARTTLS keine Anmeldung */
  requireTls?: boolean;
  /** zusätzliche TLS-Optionen (z. B. eigene CA in Tests) */
  tlsOptions?: tls.ConnectionOptions;
  /** Zeitlimit je Befehl in ms (Standard 15 s) */
  timeoutMs?: number;
  /** Zeitlimit für Verbindungsaufbau + Begrüssung in ms (Standard 10 s) */
  connectTimeoutMs?: number;
}

export type SieveErrorKind = "NO" | "BYE" | "protocol" | "timeout" | "network";

export class SieveError extends Error {
  constructor(
    message: string,
    readonly kind: SieveErrorKind,
    /** Antwortcode, z. B. "NONEXISTENT", "QUOTA/MAXSIZE", "ACTIVE" */
    readonly code?: string,
  ) {
    super(message);
  }
}

type Tok = { t: "atom" | "str"; v: string } | { t: "list"; v: Tok[] };
interface Resp {
  status: "OK" | "NO" | "BYE";
  code?: string;
  text: string;
  lines: Tok[][];
}

const CR = 0x0d, LF = 0x0a, SP = 0x20, LP = 0x28, RP = 0x29, DQ = 0x22, LB = 0x7b, BS = 0x5c;
const ATOM_END = new Set([SP, CR, LF, LP, RP, DQ, LB]);

/** Eine Antwortzeile ab Position p; undefined, wenn sie noch nicht vollständig im Puffer steht. */
function parseLine(b: Buffer, start: number): { items: Tok[]; next: number } | undefined {
  const items: Tok[] = [];
  const stack: Tok[][] = [items];
  let p = start;
  const top = () => stack[stack.length - 1];
  for (;;) {
    if (p >= b.length) return undefined;
    const c = b[p];
    if (c === SP) { p++; continue; }
    if (c === CR || c === LF) {
      if (c === CR) {
        if (p + 1 >= b.length) return undefined;
        if (b[p + 1] !== LF) throw new SieveError("ManageSieve: CR ohne LF", "protocol");
        p += 2;
      } else p += 1;
      if (stack.length > 1) throw new SieveError("ManageSieve: Klammer nicht geschlossen", "protocol");
      return { items, next: p };
    }
    if (c === LP) { const l: Tok[] = []; top().push({ t: "list", v: l }); stack.push(l); p++; continue; }
    if (c === RP) {
      if (stack.length === 1) throw new SieveError("ManageSieve: unerwartete Klammer", "protocol");
      stack.pop(); p++; continue;
    }
    if (c === DQ) {
      const bytes: number[] = [];
      let q = p + 1;
      for (;;) {
        if (q >= b.length) return undefined;
        const d = b[q];
        if (d === BS) { if (q + 1 >= b.length) return undefined; bytes.push(b[q + 1]); q += 2; continue; }
        if (d === DQ) break;
        bytes.push(d); q++;
      }
      top().push({ t: "str", v: Buffer.from(bytes).toString("utf8") });
      p = q + 1;
      continue;
    }
    if (c === LB) {
      const end = b.indexOf(0x7d, p);
      if (end < 0) return undefined;
      const n = Number(b.subarray(p + 1, end).toString("latin1").replace(/\+$/, ""));
      if (!Number.isInteger(n) || n < 0) throw new SieveError("ManageSieve: ungültiges Literal", "protocol");
      let s = end + 1;
      if (s >= b.length) return undefined;
      if (b[s] === CR) { if (s + 1 >= b.length) return undefined; s += 2; } else if (b[s] === LF) s += 1;
      else throw new SieveError("ManageSieve: Literal ohne Zeilenende", "protocol");
      if (s + n > b.length) return undefined;
      top().push({ t: "str", v: b.subarray(s, s + n).toString("utf8") });
      p = s + n;
      continue;
    }
    let q = p;
    while (q < b.length && !ATOM_END.has(b[q])) q++;
    if (q >= b.length) return undefined;
    top().push({ t: "atom", v: b.subarray(p, q).toString("utf8") });
    p = q;
  }
}

/** Vollständige Antwort (Datenzeilen + OK/NO/BYE) oder undefined. */
function parseResponse(b: Buffer): { resp: Resp; next: number } | undefined {
  const lines: Tok[][] = [];
  let p = 0;
  for (;;) {
    const l = parseLine(b, p);
    if (!l) return undefined;
    p = l.next;
    const first = l.items[0];
    if (first && first.t === "atom" && /^(OK|NO|BYE)$/i.test(first.v)) {
      let i = 1;
      let code: string | undefined;
      const maybeCode = l.items[1];
      if (maybeCode && maybeCode.t === "list") {
        const c0 = maybeCode.v[0];
        code = c0 && c0.t !== "list" ? c0.v.toUpperCase() : undefined;
        i = 2;
      }
      const txt = l.items[i];
      return { resp: { status: first.v.toUpperCase() as Resp["status"], code, text: txt && txt.t !== "list" ? txt.v : "", lines }, next: p };
    }
    if (l.items.length) lines.push(l.items);
  }
}

/** Zeichenkette als ManageSieve-String: kurz und harmlos in Anführungszeichen, sonst als Literal {n+}. */
export function sieveString(s: string): string {
  const n = Buffer.byteLength(s, "utf8");
  if (n <= 1000 && !/[\r\n"\\\0]/.test(s)) return `"${s}"`;
  return `{${n}+}\r\n${s}`;
}

export class ManageSieve {
  private sock?: net.Socket;
  private buf: Buffer = Buffer.alloc(0);
  private waiter?: { resolve: (r: Resp) => void; reject: (e: Error) => void };
  private dead?: Error;
  private chain: Promise<unknown> = Promise.resolve();
  /** Fähigkeiten des Servers (Schlüssel gross geschrieben) */
  capabilities = new Map<string, string>();
  private readonly timeoutMs: number;

  private constructor(private readonly o: ManageSieveOptions) {
    this.timeoutMs = o.timeoutMs ?? 15_000;
  }

  /** Verbinden, STARTTLS, anmelden. */
  static async connect(o: ManageSieveOptions): Promise<ManageSieve> {
    const ms = new ManageSieve(o);
    try {
      await ms.open();
    } catch (e) {
      ms.destroy();
      throw e;
    }
    return ms;
  }

  private attach(s: net.Socket) {
    this.sock = s;
    s.on("data", (d: Buffer) => this.onData(d));
    s.on("error", (e) => this.fail(new SieveError(`ManageSieve: ${e.message}`, "network")));
    s.on("close", () => this.fail(new SieveError("ManageSieve: Verbindung geschlossen", "network")));
  }

  private onData(d: Buffer) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    this.pump();
  }

  private pump() {
    if (!this.waiter) return;
    let r;
    try {
      r = parseResponse(this.buf);
    } catch (e) {
      this.fail(e as Error);
      return;
    }
    if (!r) return;
    this.buf = this.buf.subarray(r.next);
    const w = this.waiter;
    this.waiter = undefined;
    w.resolve(r.resp);
  }

  private fail(e: Error) {
    if (!this.dead) this.dead = e;
    const w = this.waiter;
    this.waiter = undefined;
    w?.reject(e);
  }

  /** Nächste vollständige Antwort abwarten (mit Zeitlimit). */
  private read(timeout = this.timeoutMs): Promise<Resp> {
    if (this.dead) return Promise.reject(this.dead);
    return new Promise<Resp>((resolve, reject) => {
      const timer = setTimeout(() => {
        const e = new SieveError(`ManageSieve: keine Antwort binnen ${timeout} ms`, "timeout");
        this.fail(e);
        this.destroy();
      }, timeout);
      this.waiter = {
        resolve: (r) => { clearTimeout(timer); resolve(r); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      };
      this.pump();
    });
  }

  private static caps(r: Resp): Map<string, string> {
    const m = new Map<string, string>();
    for (const l of r.lines) {
      const k = l[0];
      const v = l[1];
      if (k && k.t !== "list") m.set(k.v.toUpperCase(), v && v.t !== "list" ? v.v : "");
    }
    return m;
  }

  private async open() {
    const o = this.o;
    const connectTimeout = o.connectTimeoutMs ?? 10_000;
    const plain = await new Promise<net.Socket>((resolve, reject) => {
      const s = net.connect({ host: o.host, port: o.port ?? 4190 });
      const t = setTimeout(() => { s.destroy(); reject(new SieveError(`ManageSieve: Verbindung zu ${o.host} nicht binnen ${connectTimeout} ms`, "timeout")); }, connectTimeout);
      s.once("connect", () => { clearTimeout(t); resolve(s); });
      s.once("error", (e) => { clearTimeout(t); reject(new SieveError(`ManageSieve: ${e.message}`, "network")); });
    });
    this.attach(plain);
    let greet = await this.read(connectTimeout);
    if (greet.status !== "OK") throw new SieveError(`ManageSieve: Begrüssung ${greet.status} ${greet.text}`, "protocol");
    this.capabilities = ManageSieve.caps(greet);

    if (this.capabilities.has("STARTTLS")) {
      this.write("STARTTLS\r\n");
      const r = await this.read();
      if (r.status !== "OK") throw new SieveError(`ManageSieve: STARTTLS abgelehnt (${r.text})`, r.status, r.code);
      plain.removeAllListeners("data");
      plain.removeAllListeners("close");
      plain.removeAllListeners("error");
      plain.on("error", () => { /* läuft über den TLS-Socket */ });
      const secure = await new Promise<tls.TLSSocket>((resolve, reject) => {
        const t = setTimeout(() => reject(new SieveError("ManageSieve: TLS-Aushandlung dauert zu lange", "timeout")), connectTimeout);
        const s = tls.connect({ socket: plain, servername: o.host, ...o.tlsOptions }, () => { clearTimeout(t); resolve(s); });
        s.once("error", (e) => { clearTimeout(t); reject(new SieveError(`ManageSieve TLS: ${e.message}`, "network")); });
      });
      this.buf = Buffer.alloc(0);
      this.attach(secure);
      // RFC 5804 2.2: nach erfolgreichem STARTTLS schickt der Server die Fähigkeiten erneut
      greet = await this.read(connectTimeout);
      if (greet.status !== "OK") throw new SieveError(`ManageSieve: nach STARTTLS ${greet.status} ${greet.text}`, "protocol");
      this.capabilities = ManageSieve.caps(greet);
    } else if (o.requireTls !== false) {
      throw new SieveError("ManageSieve: Server bietet kein STARTTLS an – Anmeldung ohne TLS verweigert.", "protocol");
    }

    const mechs = (this.capabilities.get("SASL") ?? "").toUpperCase().split(/\s+/);
    if (!mechs.includes("PLAIN")) throw new SieveError("ManageSieve: SASL PLAIN wird nicht angeboten.", "protocol");
    const token = Buffer.from(`\0${o.user}\0${o.pass}`, "utf8").toString("base64");
    const r = await this.command(`AUTHENTICATE "PLAIN" ${sieveString(token)}`);
    if (r.status !== "OK") throw new SieveError(`ManageSieve: Anmeldung fehlgeschlagen (${r.text || r.status})`, r.status, r.code);
  }

  private write(s: string) {
    if (this.dead) throw this.dead;
    this.sock?.write(s);
  }

  /** Befehle laufen nacheinander (eine Antwort je Befehl). */
  private command(line: string): Promise<Resp> {
    const run = async () => {
      this.write(line + "\r\n");
      const r = await this.read();
      if (r.status === "BYE") {
        this.destroy();
        throw new SieveError(`ManageSieve: Server beendet die Verbindung (${r.text})`, "BYE", r.code);
      }
      return r;
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }

  private static ok(r: Resp, what: string): Resp {
    if (r.status !== "OK") throw new SieveError(`${what}: ${r.text || r.status}`, r.status, r.code);
    return r;
  }

  async listScripts(): Promise<{ name: string; active: boolean }[]> {
    const r = ManageSieve.ok(await this.command("LISTSCRIPTS"), "LISTSCRIPTS");
    return r.lines
      .filter((l) => l[0] && l[0].t === "str")
      .map((l) => ({ name: (l[0] as { v: string }).v, active: !!l[1] && l[1].t === "atom" && l[1].v.toUpperCase() === "ACTIVE" }));
  }

  /** Inhalt eines Skripts, undefined wenn es nicht existiert. */
  async getScript(name: string): Promise<string | undefined> {
    const r = await this.command(`GETSCRIPT ${sieveString(name)}`);
    if (r.status === "NO" && r.code === "NONEXISTENT") return undefined;
    ManageSieve.ok(r, `GETSCRIPT ${name}`);
    const t = r.lines[0]?.[0];
    return t && t.t === "str" ? t.v : "";
  }

  /** Skript ablegen (der Server prüft die Syntax; Fehler kommen als SieveError "NO" mit Text). */
  async putScript(name: string, content: string): Promise<{ warnings?: string }> {
    const r = ManageSieve.ok(await this.command(`PUTSCRIPT ${sieveString(name)} ${literal(content)}`), `PUTSCRIPT ${name}`);
    return r.code === "WARNINGS" ? { warnings: r.text } : {};
  }

  /** Syntax prüfen, ohne abzulegen. */
  async checkScript(content: string): Promise<{ ok: boolean; message?: string }> {
    const r = await this.command(`CHECKSCRIPT ${literal(content)}`);
    if (r.status === "OK") return { ok: true, message: r.code === "WARNINGS" ? r.text : undefined };
    if (r.status === "NO") return { ok: false, message: r.text };
    throw new SieveError(`CHECKSCRIPT: ${r.text}`, "protocol");
  }

  /** Skript aktivieren; "" schaltet alle ab. */
  async setActive(name: string): Promise<void> {
    ManageSieve.ok(await this.command(`SETACTIVE ${sieveString(name)}`), `SETACTIVE ${name}`);
  }

  async deleteScript(name: string): Promise<void> {
    ManageSieve.ok(await this.command(`DELETESCRIPT ${sieveString(name)}`), `DELETESCRIPT ${name}`);
  }

  /** true, wenn ein Skript dieser Grösse abgelegt werden dürfte. */
  async haveSpace(name: string, size: number): Promise<boolean> {
    const r = await this.command(`HAVESPACE ${sieveString(name)} ${Math.max(0, Math.floor(size))}`);
    if (r.status === "OK") return true;
    if (r.status === "NO" && r.code?.startsWith("QUOTA")) return false;
    throw new SieveError(`HAVESPACE: ${r.text || r.status}`, r.status, r.code);
  }

  async logout(): Promise<void> {
    if (this.dead || !this.sock) return this.destroy();
    try {
      await this.command("LOGOUT");
    } catch {
      /* Server darf mit BYE antworten oder einfach schliessen */
    } finally {
      this.sock?.end();
      this.destroy();
    }
  }

  destroy() {
    if (!this.dead) this.dead = new SieveError("ManageSieve: Verbindung beendet", "network");
    this.sock?.destroy();
  }
}

const literal = (s: string) => `{${Buffer.byteLength(s, "utf8")}+}\r\n${s}`;

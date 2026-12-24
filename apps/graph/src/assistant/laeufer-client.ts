// Starter der Graph im Betrieb: reicht jeden Start an den Läufer (assistant/laeufer.ts) im eigenen Container.
// Die Graph nennt nur die Person (Schlüssel u-…, dirs.ts), den Vorgang und fachliche Werte (opencode-Konfiguration, einmal
// der Code der Claude-Anmeldung) – Befehlszeile, Umgebung, Pfade, uid und das Passwort von opencode bildet der Läufer.
// - Ein Prozess ist hier ein offener Datenstrom (eine JSON-Zeile je Ereignis): endet er oder bricht er ab, gilt der
//   Prozess als beendet; `kill` schliesst ihn, der Läufer beendet daraufhin die Prozessgruppe.
// - Aufrufe an opencode gehen an den Durchgang des Läufers (…/oc/…) mit dem Geheimnis der Schnittstelle; das Passwort
//   von opencode verlässt den Läufer nie.
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { userKey } from "./dirs.js";
import type { ClaudeVorgang, OpencodeLauf, Prozess, Starter } from "./starter.js";

export interface FernOptions {
  /** Adresse des Läufers im internen Netz (ASSISTANT_RUNNER_URL) */
  url: string;
  /** gemeinsames Geheimnis der Schnittstelle (ASSISTANT_RUNNER_SECRET) */
  secret: string;
  startTimeoutMs?: number;
  fetch?: typeof fetch;
}

const MAX_ZEILE = 4 * 1024 * 1024;

class FernProzess extends EventEmitter implements Prozess {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  stdin: Writable | null = null;
  exitCode: number | null = null;
  pid?: number;
  /** erfüllt, sobald der Läufer den Start meldet; abgelehnt, wenn der Strom vorher endet */
  readonly bereit: Promise<void>;
  private readonly ac = new AbortController();
  private ja!: () => void;
  private nein!: (e: Error) => void;

  constructor(f: typeof fetch, url: string, auth: string, body: unknown) {
    super();
    this.bereit = new Promise<void>((ja, nein) => { this.ja = ja; this.nein = nein; });
    this.bereit.catch(() => undefined);
    void this.lesen(f, url, auth, body);
  }

  private async lesen(f: typeof fetch, url: string, auth: string, body: unknown) {
    let code: number | null = null;
    let signal: string | null = null;
    let ende = false;
    let fehler: string | undefined;
    try {
      const r = await f(url, { method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body: JSON.stringify(body), signal: this.ac.signal });
      if (!r.ok || !r.body) throw new Error(`Läufer HTTP ${r.status}`);
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (!line) continue; // Lebenszeichen
          let z: Record<string, unknown>;
          try { z = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
          if (typeof z.o === "string") this.stdout.write(Buffer.from(z.o, "base64"));
          else if (typeof z.e === "string") this.stderr.write(Buffer.from(z.e, "base64"));
          else if (z.bereit === true) { this.pid = typeof z.pid === "number" ? z.pid : undefined; this.ja(); }
          else if (typeof z.fehler === "string") fehler = z.fehler.slice(0, 200);
          else if ("ende" in z) { ende = true; code = typeof z.ende === "number" ? z.ende : null; signal = typeof z.signal === "string" ? z.signal : null; }
        }
        if (buf.length > MAX_ZEILE) throw new Error("Zeile vom Läufer zu lang");
      }
    } catch (e) {
      fehler ??= (e as Error).name === "AbortError" ? "abgebrochen" : `Läufer: ${(e as Error).message}`;
    }
    this.ac.abort();
    // immer eine Zahl: die Weiche erkennt einen toten Prozess an exitCode !== null (137 = beendet/Verbindung weg)
    this.exitCode = ende ? code ?? 137 : fehler && !this.pid ? 1 : 137;
    this.nein(new Error(fehler ?? `beendet (Code ${this.exitCode})`));
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", ende ? code : this.exitCode, signal);
    this.emit("close", ende ? code : this.exitCode, signal);
  }

  /** Strom schliessen: der Läufer beendet den Prozess (erst SIGTERM, dann SIGKILL) */
  kill(): boolean {
    if (this.exitCode !== null || this.ac.signal.aborted) return false;
    this.ac.abort();
    return true;
  }
}

export class FernStarter implements Starter {
  private readonly url: string;
  private readonly auth: string;
  private readonly f: typeof fetch;

  constructor(private readonly o: FernOptions) {
    this.url = o.url.replace(/\/+$/, "");
    this.auth = `Bearer ${o.secret}`;
    this.f = o.fetch ?? fetch;
  }

  private person(userId: string) {
    return `${this.url}/v1/person/${userKey(userId)}`;
  }

  async opencode(userId: string, cfg: Record<string, unknown>): Promise<OpencodeLauf> {
    const base = this.person(userId);
    const proc = new FernProzess(this.f, `${base}/opencode`, this.auth, { config: cfg });
    const timer = setTimeout(() => proc.kill(), (this.o.startTimeoutMs ?? 30_000) + 5000);
    try {
      await proc.bereit;
    } finally {
      clearTimeout(timer);
    }
    return { proc, base: `${base}/oc`, auth: this.auth };
  }

  async claude(userId: string, vorgang: ClaudeVorgang): Promise<Prozess> {
    const base = this.person(userId);
    const proc = new FernProzess(this.f, `${base}/claude/${vorgang}`, this.auth, {});
    if (vorgang === "login") {
      // stdin: genau einmal der Code von Anthropics Seite; der Läufer prüft seine Form und reicht ihn an Claude Code
      proc.stdin = new Writable({
        decodeStrings: false,
        write: (chunk: string | Buffer, _enc, cb) => {
          const code = String(chunk).replace(/[\r\n]+$/, "");
          this.f(`${base}/claude/login/code`, { method: "POST", headers: { authorization: this.auth, "content-type": "application/json" }, body: JSON.stringify({ code }), signal: AbortSignal.timeout(15_000) })
            .then((r) => cb(r.ok ? null : new Error(`Läufer HTTP ${r.status}`)), (e: Error) => cb(e));
        },
      });
    }
    return proc;
  }

  async beenden(userId: string): Promise<void> {
    await this.f(`${this.person(userId)}/beenden`, { method: "POST", headers: { authorization: this.auth }, signal: AbortSignal.timeout(15_000) }).then((r) => r.body?.cancel(), () => undefined);
  }
}

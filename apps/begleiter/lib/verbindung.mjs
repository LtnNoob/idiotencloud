// Verbindung zur Graph – immer vom Begleiter aus (kein offener Port im Heimnetz):
// - abwärts: Server-Sent Events (GET /companion/v1/events), Wiederverbindung mit wachsender Pause, Wächter auf Pings
// - aufwärts: gebündelte POSTs (/companion/v1/report), Reihenfolge bleibt, bei Störung mit Pause wiederholt
// SSE + POST statt WebSocket: läuft durch Cloudflare-Tunnel und Proxys ohne Sonderbehandlung, kein Zusatzpaket nötig.

export class Verbindung {
  constructor({ server, token, version, onCommand, onHello, onRevoked, log, fetchImpl = fetch }) {
    this.server = server.replace(/\/+$/, "");
    this.token = token;
    this.version = version;
    this.onCommand = onCommand;
    this.onHello = onHello;
    this.onRevoked = onRevoked;
    this.log = log;
    this.fetch = fetchImpl;
    this.queue = [];
    this.sending = false;
    this.stopped = false;
    this.pause = 1000;
    this.flushTimer = undefined;
    this.unknownRuns = () => undefined;
  }

  headers(extra = {}) {
    return { authorization: `Bearer ${this.token}`, "user-agent": `idiotencloud-begleiter/${this.version}`, ...extra };
  }

  /** Abwärts-Strom halten, bis stop(). */
  async run() {
    while (!this.stopped) {
      const ac = new AbortController();
      this.abort = ac;
      let watchdog;
      const kick = () => { clearTimeout(watchdog); watchdog = setTimeout(() => ac.abort(), 70_000); };
      try {
        const r = await this.fetch(`${this.server}/companion/v1/events?version=${encodeURIComponent(this.version)}`, { headers: this.headers({ accept: "text/event-stream" }), signal: ac.signal });
        if (r.status === 401) { this.log("begleiter abgelehnt", { grund: "token ungueltig oder widerrufen" }); this.onRevoked?.(); return; }
        if (r.status === 403) { this.log("begleiter abgelehnt", { grund: "nicht freigeschaltet" }); this.onRevoked?.(); return; }
        if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
        this.log("begleiter verbunden", { server: this.server });
        this.pause = 1000;
        kick();
        const dec = new TextDecoder();
        let buf = "";
        for await (const chunk of r.body) {
          kick();
          buf += dec.decode(chunk, { stream: true });
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const ev = /^event: (.+)$/m.exec(frame)?.[1];
            const data = /^data: (.+)$/m.exec(frame)?.[1];
            if (!ev || !data) continue;
            let d;
            try { d = JSON.parse(data); } catch { continue; }
            if (ev === "hello") this.onHello?.(d);
            else if (ev === "cmd") {
              if (d.op === "revoked") { this.log("begleiter getrennt", { grund: "in der Oberfläche entfernt" }); this.stopped = true; this.onRevoked?.(); return; }
              Promise.resolve().then(() => this.onCommand(d)).catch((e) => this.log("begleiter fehler", { op: d.op, fehler: e?.message }));
            }
          }
        }
        throw new Error("strom beendet");
      } catch (e) {
        if (this.stopped) return;
        this.log("begleiter offline", { grund: e?.name === "AbortError" ? "keine pings" : String(e?.message ?? e).slice(0, 200), neuerVersuchMs: this.pause });
      } finally {
        clearTimeout(watchdog);
      }
      await new Promise((ok) => setTimeout(ok, this.pause));
      this.pause = Math.min(this.pause * 2, 60_000);
    }
  }

  stop() {
    this.stopped = true;
    this.abort?.abort();
    clearTimeout(this.flushTimer);
  }

  /** Eintrag aufwärts schicken (gebündelt). */
  report(item) {
    this.queue.push(item);
    // Überlauf (Graph lange weg): Text-Stücke zuerst verwerfen, die fertigen Texte kommen ohnehin
    if (this.queue.length > 20_000) this.queue = this.queue.filter((x) => !(x.kind === "run" && x.type === "delta")).slice(-20_000);
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), item.kind === "reply" ? 10 : 150);
  }

  async flush() {
    this.flushTimer = undefined;
    if (this.sending || !this.queue.length) return;
    this.sending = true;
    try {
      while (this.queue.length && !this.stopped) {
        const items = [];
        let size = 0;
        while (this.queue.length && items.length < 500 && size < 4 * 1024 * 1024) {
          const x = this.queue[0];
          size += JSON.stringify(x).length;
          if (items.length && size >= 4 * 1024 * 1024) break;
          items.push(this.queue.shift());
        }
        try {
          const r = await this.fetch(`${this.server}/companion/v1/report`, { method: "POST", headers: this.headers({ "content-type": "application/json" }), body: JSON.stringify({ items }) });
          if (r.status === 401 || r.status === 403) { this.onRevoked?.(); return; }
          if (r.status >= 500 || r.status === 429) throw new Error(`HTTP ${r.status}`);
          if (r.ok) {
            const j = await r.json().catch(() => ({}));
            if (Array.isArray(j.unknownRuns) && j.unknownRuns.length) this.unknownRuns(j.unknownRuns);
          } else {
            this.log("begleiter fehler", { grund: `bericht abgelehnt HTTP ${r.status}` });
          }
        } catch (e) {
          // zurück an den Anfang, später erneut
          this.queue.unshift(...items);
          this.log("begleiter offline", { grund: `bericht: ${String(e?.message ?? e).slice(0, 120)}` });
          await new Promise((ok) => setTimeout(ok, 3000));
        }
      }
    } finally {
      this.sending = false;
      if (this.queue.length && !this.flushTimer && !this.stopped) this.flushTimer = setTimeout(() => this.flush(), 150);
    }
  }
}

/** Kopplungscode gegen ein Geräte-Token tauschen. */
export async function koppeln({ server, code, name, platform, version, fetchImpl = fetch }) {
  const r = await fetchImpl(`${server.replace(/\/+$/, "")}/companion/v1/pair`, {
    method: "POST",
    headers: { "content-type": "application/json", "accept-language": "de" },
    body: JSON.stringify({ code, displayName: name, platform, version }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error?.message ?? `HTTP ${r.status}`);
  return j;
}

// Die opencode-Weiche: je Benutzer ein eigener opencode-Prozess (opencode serve), bei Bedarf gestartet, bei Leerlauf
// beendet – abgeschottet durch eigenes Verzeichnis (Verlauf, Arbeitsverzeichnis), eigenes Zufallspasswort, eigene
// Konfiguration mit seinen Schlüsseln und einen MCP-Zugang, der an seine Anmeldung gebunden ist.
// - Gestartet wird über einen Starter (assistant/starter.ts): im Betrieb der Läufer in einem eigenen Container ohne die
//   Geheimnisse der Graph, je Person unter eigenem Betriebssystem-Benutzer (ASSISTANT_RUNNER_URL, assistant/laeufer.ts);
//   ohne die Variable lokal als Kindprozess (Entwicklung, Attrappen-Tests).
// - opencode lauscht nur auf 127.0.0.1 an einem freien Port; von außen erreichbar ist allein die Graph (assistant/routes.ts).
// - Der Prozess bekommt eine leere Umgebung (keine Geheimnisse der Graph), nur PATH, eigene HOME/XDG-Pfade und die
//   opencode-Einstellungen; Konfiguration als OPENCODE_CONFIG_CONTENT (nichts davon liegt als Datei auf der Platte).
// - Ende: Leerlauf (ASSISTANT_IDLE_SECONDS), Abmelden/Back-Channel-Logout/Sperre der gebundenen Sitzung
//   (onUserSessionEnded, zusätzlich Prüfung in der Runde), geänderte Schlüssel (Neustart), Beenden der Graph.
// - "Claude (eigenes Abo)" (assistant/claude-account.ts, claude-provider.ts): ist die Person bei Claude Code angemeldet,
//   bekommt ihr opencode den Anbieter dazu. Claude Code fragt vor Werkzeugen, die nach außen senden, über das
//   Freigabe-Werkzeug der Graph (mcp/approval.ts); die Weiche stellt die Frage als "permission.asked" in die laufende
//   Unterhaltung und nimmt die Antwort der Oberfläche entgegen (answerApproval).
// Greppbar: "assistent gestartet|beendet|fehler|gebunden", "claude-abo freigabe angefragt|beantwortet".
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { GraphError } from "../errors.js";
import { setApprovalHandler } from "../mcp/approval.js";
import { bindGrant, issueGrant, revokeGrant } from "../mcp/grants.js";
import { onUserSessionEnded, sessionShortId, userSessions } from "../lib/sessions.js";
import type { ClaudeAccount } from "./claude-account.js";
import { buildConfig, mcpToolName, type ClaudeConfig, type UserInfo } from "./config.js";
import { userDir } from "./dirs.js";
import type { AssistantKeys } from "./keys.js";
import { LokalerStarter, type OpencodeLauf, type Prozess, type Starter } from "./starter.js";

type Log = (msg: string, extra?: Record<string, unknown>) => void;

export interface HubOptions {
  /** opencode-Programm (Betrieb: ASSISTANT_OPENCODE_BIN) */
  command: string;
  /** wer startet (Betrieb: FernStarter zum Läufer); ohne Angabe lokal als Kindprozess mit command/preArgs/dataDir */
  starter?: Starter;
  /** Argumente vor "serve …" (Tests: Skript der Attrappe) */
  preArgs?: string[];
  /** Wurzel der Benutzerverzeichnisse (Verlauf bleibt über Neustarts) */
  dataDir: string;
  /** Adresse des MCP-Servers der Graph, wie opencode sie erreicht */
  mcpUrl: string;
  keys: AssistantKeys;
  idleMs?: number;
  maxProcesses?: number;
  startTimeoutMs?: number;
  /** Umgebungsvariablen, die an opencode weitergegeben werden (z. B. NODE_EXTRA_CA_CERTS, HTTPS_PROXY) */
  passEnv?: string[];
  /** zusätzliche Umgebung (Tests) */
  extraEnv?: Record<string, string>;
  sweepMs?: number;
  log?: Log;
  /** "Claude (eigenes Abo)": Anmeldung über Claude Code (ohne: Anbieter aus) */
  claude?: ClaudeAccount;
  /** file://-Adresse des Anbieter-Moduls für opencode (Standard: claude-provider.js neben dieser Datei) */
  claudeModule?: string;
  /** Wartezeit auf eine Freigabe, danach abgelehnt */
  approvalTimeoutMs?: number;
  /** gleichzeitig laufende Antworten je Person (Standard ASSISTANT_MAX_TURNS_PER_USER bzw. 3) */
  maxTurnsPerUser?: number;
  /** gleichzeitig laufende Antworten insgesamt (Standard ASSISTANT_MAX_TURNS bzw. 12) */
  maxTurns?: number;
}

const envZahl = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

interface PendingApproval {
  userId: string;
  sessionID: string;
  tool: string;
  resolve: (ok: boolean) => void;
  timer: NodeJS.Timeout;
}

export interface Caller4Hub {
  id: string;
  sid: string;
  name?: string;
  email?: string;
  language: string;
}

export interface OcEvent {
  type: string;
  properties: Record<string, unknown> & { sessionID?: string };
}

class Instance {
  base = "";
  readonly events = new EventEmitter();
  busy = 0;
  stale = false;
  lastUsed = Date.now();
  stopping = false;
  private sse?: AbortController;
  readonly auth: string;

  constructor(
    readonly userId: string,
    public sid: string,
    readonly proc: Prozess,
    readonly grant: string,
    lauf: OpencodeLauf,
  ) {
    this.base = lauf.base;
    this.auth = lauf.auth;
    this.events.setMaxListeners(200);
  }

  /** Aufruf an opencode; zählt als beschäftigt (kein Neustart mittendrin), Antwort vollständig gelesen. */
  async call(method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<Response> {
    this.busy++;
    try {
      const r = await fetch(`${this.base}${path}`, {
        method,
        headers: { authorization: this.auth, accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const buf = await r.arrayBuffer();
      return new Response(r.status === 204 || r.status === 304 ? null : buf, { status: r.status, headers: r.headers });
    } catch (e) {
      // Prozess beendet oder neu gestartet (z. B. geänderte Schlüssel): erneut versuchen lassen
      throw new GraphError(503, "serviceNotAvailable", "copilot.unreachable", { detail: (e as Error).name });
    } finally {
      this.busy = Math.max(0, this.busy - 1);
      this.lastUsed = Date.now();
    }
  }

  /** Ereignisstrom von opencode (SSE /event) lesen und verteilen; bei Abbruch neu verbinden, solange der Prozess lebt. */
  listen(log: Log) {
    const run = async () => {
      while (!this.stopping && this.proc.exitCode === null) {
        this.sse = new AbortController();
        try {
          const r = await fetch(`${this.base}/event`, { headers: { authorization: this.auth, accept: "text/event-stream" }, signal: this.sse.signal });
          if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
          const dec = new TextDecoder();
          let buf = "";
          for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
            buf += dec.decode(chunk, { stream: true });
            let i: number;
            while ((i = buf.indexOf("\n\n")) >= 0) {
              const frame = buf.slice(0, i);
              buf = buf.slice(i + 2);
              const data = frame.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
              if (!data) continue;
              try { this.events.emit("event", JSON.parse(data) as OcEvent); } catch { /* kein JSON */ }
            }
          }
        } catch (e) {
          if (this.stopping) return;
          log("assistent fehler", { benutzer: this.userId, grund: `Ereignisstrom: ${(e as Error).message}` });
        }
        await new Promise((res) => setTimeout(res, 500));
      }
    };
    void run();
  }

  stopListening() {
    this.sse?.abort();
  }
}

export class AssistantHub {
  private readonly inst = new Map<string, Instance>();
  private readonly starting = new Map<string, Promise<Instance>>();
  private readonly log: Log;
  private readonly idleMs: number;
  private readonly max: number;
  private readonly timer: NodeJS.Timeout;
  private readonly unhook: () => void;
  private readonly approvals = new Map<string, PendingApproval>();
  private readonly turns = new Map<string, number>();
  private turnsTotal = 0;
  private readonly maxTurnsPerUser: number;
  private readonly maxTurns: number;
  private readonly starter: Starter;

  constructor(private readonly o: HubOptions) {
    this.log = o.log ?? (() => undefined);
    this.starter = o.starter ?? new LokalerStarter({ dataDir: o.dataDir, opencode: { command: o.command, preArgs: o.preArgs }, passEnv: o.passEnv, extraEnv: o.extraEnv, startTimeoutMs: o.startTimeoutMs });
    this.maxTurnsPerUser = o.maxTurnsPerUser ?? envZahl("ASSISTANT_MAX_TURNS_PER_USER", 3);
    this.maxTurns = o.maxTurns ?? envZahl("ASSISTANT_MAX_TURNS", 12);
    this.idleMs = o.idleMs ?? 900_000;
    this.max = o.maxProcesses ?? 20;
    this.timer = setInterval(() => void this.sweep(), o.sweepMs ?? 30_000);
    this.timer.unref();
    setApprovalHandler((userId, conversation, tool, input) => this.requestApproval(userId, conversation, tool, input));
    // Ende der gebundenen Sitzung (Abmelden, Back-Channel-Logout, verworfen) beendet den Prozess sofort
    this.unhook = onUserSessionEnded(async (userId, sid, anlass) => {
      const i = this.inst.get(userId);
      if (i && i.sid === sid) {
        await this.stop(userId, `abgemeldet (${anlass})`);
        // nichts der Person läuft weiter (im Läufer: jeder Prozess ihrer uid, auch eine angefangene Claude-Anmeldung)
        await this.starter.beenden(userId).catch(() => undefined);
      }
    });
  }

  get keys() {
    return this.o.keys;
  }

  /** "Claude (eigenes Abo)" auf diesem Server eingerichtet? */
  get claude(): ClaudeAccount | undefined {
    return this.o.claude;
  }

  // ---------------------------------------------------------------- Grenze für gleichzeitige Antworten
  /**
   * Eine Antwort (chat/chatOverStream) belegt einen Platz, bis sie fertig ist. Jede Antwort kann bis zu 20 Minuten laufen
   * und startet beim Claude-Abo einen eigenen `claude`-Prozess: ohne Grenze liesse sich der Container mit beliebig vielen
   * davon füllen. 429 bei Überschreitung; liefert die Freigabe des Platzes (mehrfaches Rufen schadet nicht).
   */
  beginTurn(userId: string): () => void {
    const n = this.turns.get(userId) ?? 0;
    if (n >= this.maxTurnsPerUser) {
      this.log("assistent abgelehnt", { benutzer: userId, grund: "zu viele antworten der person", max: this.maxTurnsPerUser });
      throw new GraphError(429, "TooManyRequests", "copilot.tooManyTurns", { max: this.maxTurnsPerUser });
    }
    if (this.turnsTotal >= this.maxTurns) {
      this.log("assistent abgelehnt", { benutzer: userId, grund: "zu viele antworten insgesamt", max: this.maxTurns });
      throw new GraphError(429, "TooManyRequests", "copilot.capacity");
    }
    this.turns.set(userId, n + 1);
    this.turnsTotal++;
    let frei = false;
    return () => {
      if (frei) return;
      frei = true;
      this.turnsTotal = Math.max(0, this.turnsTotal - 1);
      const m = (this.turns.get(userId) ?? 1) - 1;
      if (m > 0) this.turns.set(userId, m);
      else this.turns.delete(userId);
    };
  }

  // ---------------------------------------------------------------- Freigaben für Claude Code
  /** Frage in die laufende Unterhaltung stellen und auf die Antwort der Person warten (false bei Ablehnung/Zeitablauf). */
  requestApproval(userId: string, sessionID: string, tool: string, input: Record<string, unknown>): Promise<boolean> {
    const i = this.inst.get(userId);
    if (!i) return Promise.resolve(false);
    const id = `per_igc_${randomBytes(12).toString("base64url")}`;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => this.answerApproval(userId, id, "reject", "zeit abgelaufen"), this.o.approvalTimeoutMs ?? 10 * 60_000);
      timer.unref();
      this.approvals.set(id, { userId, sessionID, tool, resolve, timer });
      this.log("claude-abo freigabe angefragt", { benutzer: userId, werkzeug: tool });
      i.events.emit("event", { type: "permission.asked", properties: { id, sessionID, permission: mcpToolName(tool), patterns: ["*"], metadata: input, always: [] } } satisfies OcEvent);
    });
  }

  /** Antwort der Oberfläche auf eine Freigabe der Graph; false, wenn die Kennung nicht der Person gehört/nicht offen ist. */
  answerApproval(userId: string, id: string, reply: string, anlass = "beantwortet"): boolean {
    const a = this.approvals.get(id);
    if (!a || a.userId !== userId) return false;
    this.approvals.delete(id);
    clearTimeout(a.timer);
    const ok = reply === "once" || reply === "always";
    this.log("claude-abo freigabe beantwortet", { benutzer: userId, werkzeug: a.tool, erlaubt: ok, anlass });
    this.inst.get(userId)?.events.emit("event", { type: "permission.replied", properties: { sessionID: a.sessionID, requestID: id, reply: ok ? "once" : "reject" } } satisfies OcEvent);
    a.resolve(ok);
    return true;
  }

  /** offene Freigaben einer Person (optional nur einer Unterhaltung) ablehnen */
  rejectApprovals(userId: string, sessionID?: string, anlass = "abgebrochen") {
    for (const [id, a] of [...this.approvals]) if (a.userId === userId && (!sessionID || a.sessionID === sessionID)) this.answerApproval(userId, id, "reject", anlass);
  }

  /** Anbieter-Einstellungen für Claude Code, wenn die Person angemeldet ist */
  private async claudeConfig(userId: string): Promise<ClaudeConfig | undefined> {
    const c = this.o.claude;
    if (!c) return undefined;
    try {
      if (!(await c.status(userId)).loggedIn) return undefined;
    } catch (e) {
      this.log("assistent fehler", { benutzer: userId, grund: `Claude-Status: ${(e as Error).message}` });
      return undefined;
    }
    return {
      module: this.o.claudeModule ?? new URL("./claude-provider.js", import.meta.url).href,
      claudeBin: c.o.command,
      preArgs: c.o.preArgs,
      home: c.home(userId),
      cwd: join(userDir(this.o.dataDir, userId), "work"),
      models: c.models,
      env: c.passedEnv(),
    };
  }

  running(userId: string): boolean {
    return this.inst.has(userId);
  }

  /** Prozess des Benutzers (startet ihn bei Bedarf) und bindet den MCP-Zugang an die Sitzung dieses Geräts. */
  async ensure(c: Caller4Hub): Promise<Instance> {
    if (!(await userSessions().alive(c.id, c.sid))) throw new GraphError(403, "accessDenied", "copilot.notSignedIn");
    let i = this.inst.get(c.id);
    if (i && (i.stale || i.proc.exitCode !== null) && i.busy === 0) {
      await this.stop(c.id, i.stale ? "einstellungen geändert" : "prozess beendet");
      i = undefined;
    }
    if (i) {
      if (i.sid !== c.sid) {
        await bindGrant(i.grant, c.id, c.sid);
        this.log("assistent gebunden", { benutzer: c.id, sitzung: sessionShortId(c.sid) });
        i.sid = c.sid;
      }
      i.lastUsed = Date.now();
      return i;
    }
    let p = this.starting.get(c.id);
    if (!p) {
      p = this.start(c).finally(() => this.starting.delete(c.id));
      this.starting.set(c.id, p);
    }
    return p;
  }

  private async makeRoom() {
    if (this.inst.size + this.starting.size < this.max) return;
    const idle = [...this.inst.values()].filter((x) => x.busy === 0).sort((a, b) => a.lastUsed - b.lastUsed)[0];
    if (!idle) throw new GraphError(503, "serviceNotAvailable", "copilot.capacity");
    await this.stop(idle.userId, "platz für andere");
  }

  private async start(c: Caller4Hub): Promise<Instance> {
    await this.makeRoom();
    const [providers, settings, claude] = await Promise.all([this.o.keys.secrets(c.id), this.o.keys.settings(c.id), this.claudeConfig(c.id)]);
    const grant = await issueGrant(c.id, c.sid);
    const user: UserInfo = { name: c.name, email: c.email, language: c.language };
    const cfg = buildConfig({ providers, settings, mcpUrl: this.o.mcpUrl, grant, user, claude });
    const t0 = Date.now();
    let lauf: OpencodeLauf;
    try {
      // Verzeichnisse, Befehlszeile, Umgebung und Passwort bildet der Starter (starter.ts); zurück kommt er erst, wenn
      // opencode lauscht
      lauf = await this.starter.opencode(c.id, cfg);
    } catch (e) {
      await revokeGrant(grant, "start fehlgeschlagen");
      this.log("assistent fehler", { benutzer: c.id, grund: `Start: ${(e as Error).message}` });
      throw new GraphError(503, "serviceNotAvailable", "copilot.startFailed");
    }
    const proc = lauf.proc;
    const i = new Instance(c.id, c.sid, proc, grant, lauf);
    proc.once("exit", (code, signal) => {
      if (this.inst.get(c.id) === i) {
        this.inst.delete(c.id);
        i.stopListening();
        void revokeGrant(grant, "prozess beendet");
        if (!i.stopping) this.log("assistent fehler", { benutzer: c.id, grund: `opencode beendet (Code ${code ?? signal})` });
      }
    });
    i.listen(this.log);
    this.inst.set(c.id, i);
    this.log("assistent gestartet", { benutzer: c.id, sitzung: sessionShortId(c.sid), anbieter: Object.keys(providers).length + (claude ? 1 : 0), claudeAbo: !!claude, ms: Date.now() - t0, pid: proc.pid });
    return i;
  }

  /** Prozess beenden und MCP-Zugang löschen. */
  async stop(userId: string, anlass: string): Promise<boolean> {
    const i = this.inst.get(userId);
    if (!i) return false;
    i.stopping = true;
    this.rejectApprovals(userId, undefined, anlass);
    this.inst.delete(userId);
    i.stopListening();
    await revokeGrant(i.grant, anlass);
    if (i.proc.exitCode === null) {
      i.proc.kill("SIGTERM");
      const done = await Promise.race([
        new Promise<boolean>((r) => i.proc.once("exit", () => r(true))),
        new Promise<boolean>((r) => setTimeout(() => r(false), 3000).unref()),
      ]);
      if (!done) i.proc.kill("SIGKILL");
    }
    this.log("assistent beendet", { benutzer: userId, sitzung: sessionShortId(i.sid), anlass });
    return true;
  }

  /** Schlüssel/Einstellungen geändert: Prozess neu starten, sobald er nichts mehr zu tun hat. */
  async invalidate(userId: string) {
    const i = this.inst.get(userId);
    if (!i) return;
    if (i.busy === 0) await this.stop(userId, "einstellungen geändert");
    else i.stale = true;
  }

  /** Runde: Leerlauf beenden, abgelaufene/abgemeldete Sitzungen beenden. */
  async sweep() {
    for (const i of [...this.inst.values()]) {
      try {
        if (i.busy === 0 && Date.now() - i.lastUsed > this.idleMs) await this.stop(i.userId, "leerlauf");
        else if (!(await userSessions().alive(i.userId, i.sid))) {
          await this.stop(i.userId, "sitzung abgelaufen");
          await this.starter.beenden(i.userId).catch(() => undefined);
        }
      } catch (e) {
        this.log("assistent fehler", { benutzer: i.userId, grund: `Runde: ${(e as Error).message}` });
      }
    }
  }

  async close() {
    clearInterval(this.timer);
    this.unhook();
    setApprovalHandler(undefined);
    this.o.claude?.close();
    await Promise.all([...this.inst.keys()].map((u) => this.stop(u, "graph beendet")));
  }
}

export type { Instance };

// ---------------------------------------------------------------- zentrale Instanz
let current: AssistantHub | undefined;
export function setAssistantHub(h: AssistantHub | undefined) {
  current = h;
}
export function assistantHub(): AssistantHub {
  if (!current) throw new GraphError(503, "serviceNotAvailable", "copilot.notConfigured");
  return current;
}
export const hasAssistantHub = () => !!current;

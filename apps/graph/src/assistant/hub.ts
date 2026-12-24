// Die opencode-Weiche: je Benutzer ein eigener opencode-Prozess (opencode serve), bei Bedarf gestartet, bei Leerlauf
// beendet – abgeschottet durch eigenes Verzeichnis (Verlauf, Arbeitsverzeichnis), eigenes Zufallspasswort, eigene
// Konfiguration mit seinen Schlüsseln und einen MCP-Zugang, der an seine Anmeldung gebunden ist.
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
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { GraphError } from "../errors.js";
import { setApprovalHandler } from "../mcp/approval.js";
import { bindGrant, issueGrant, revokeGrant } from "../mcp/grants.js";
import { onUserSessionEnded, sessionShortId, userSessions } from "../lib/sessions.js";
import type { ClaudeAccount } from "./claude-account.js";
import { buildConfig, mcpToolName, type ClaudeConfig, type UserInfo } from "./config.js";
import { userDir } from "./dirs.js";
import type { AssistantKeys } from "./keys.js";

type Log = (msg: string, extra?: Record<string, unknown>) => void;

export interface HubOptions {
  /** opencode-Programm (Betrieb: ASSISTANT_OPENCODE_BIN) */
  command: string;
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
}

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
    readonly proc: ChildProcess,
    readonly grant: string,
    password: string,
  ) {
    this.auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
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

  constructor(private readonly o: HubOptions) {
    this.log = o.log ?? (() => undefined);
    this.idleMs = o.idleMs ?? 900_000;
    this.max = o.maxProcesses ?? 20;
    this.timer = setInterval(() => void this.sweep(), o.sweepMs ?? 30_000);
    this.timer.unref();
    setApprovalHandler((userId, conversation, tool, input) => this.requestApproval(userId, conversation, tool, input));
    // Ende der gebundenen Sitzung (Abmelden, Back-Channel-Logout, verworfen) beendet den Prozess sofort
    this.unhook = onUserSessionEnded(async (userId, sid, anlass) => {
      const i = this.inst.get(userId);
      if (i && i.sid === sid) await this.stop(userId, `abgemeldet (${anlass})`);
    });
  }

  get keys() {
    return this.o.keys;
  }

  /** "Claude (eigenes Abo)" auf diesem Server eingerichtet? */
  get claude(): ClaudeAccount | undefined {
    return this.o.claude;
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
    const dir = userDir(this.o.dataDir, c.id);
    const home = join(dir, "home");
    const work = join(dir, "work");
    await mkdir(home, { recursive: true, mode: 0o700 });
    await mkdir(work, { recursive: true, mode: 0o700 });
    const [providers, settings, claude] = await Promise.all([this.o.keys.secrets(c.id), this.o.keys.settings(c.id), this.claudeConfig(c.id)]);
    const grant = await issueGrant(c.id, c.sid);
    const user: UserInfo = { name: c.name, email: c.email, language: c.language };
    const cfg = buildConfig({ providers, settings, mcpUrl: this.o.mcpUrl, grant, user, claude });
    const password = randomBytes(24).toString("base64url");
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local", "share"),
      XDG_CACHE_HOME: join(home, ".cache"),
      XDG_STATE_HOME: join(home, ".local", "state"),
      LANG: "C.UTF-8",
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(cfg),
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
      OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
      OPENCODE_DISABLE_EMBEDDED_WEB_UI: "1",
      OPENCODE_DISABLE_TERMINAL_TITLE: "1",
      ...this.o.extraEnv,
    };
    for (const k of this.o.passEnv ?? []) if (process.env[k]) env[k] = process.env[k]!;
    const args = [...(this.o.preArgs ?? []), "serve", "--port", "0", "--hostname", "127.0.0.1", "--pure"];
    const proc = spawn(this.o.command, args, { cwd: work, env, stdio: ["ignore", "pipe", "pipe"] });
    const i = new Instance(c.id, c.sid, proc, grant, password);
    const t0 = Date.now();
    try {
      i.base = await new Promise<string>((resolve, reject) => {
        let out = "";
        const timer = setTimeout(() => reject(new Error("Zeitüberschreitung beim Start")), this.o.startTimeoutMs ?? 30_000);
        const onData = (b: Buffer) => {
          out = (out + b.toString("utf8")).slice(-4000);
          const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
          if (m) { clearTimeout(timer); resolve(m[1]); }
        };
        proc.stdout!.on("data", onData);
        proc.stderr!.on("data", onData);
        proc.once("error", (e) => { clearTimeout(timer); reject(e); });
        proc.once("exit", (code) => { clearTimeout(timer); reject(new Error(`beendet beim Start (Code ${code})`)); });
      });
    } catch (e) {
      proc.kill("SIGKILL");
      await revokeGrant(grant, "start fehlgeschlagen");
      this.log("assistent fehler", { benutzer: c.id, grund: `Start: ${(e as Error).message}` });
      throw new GraphError(503, "serviceNotAvailable", "copilot.startFailed");
    }
    // Ausgaben nicht weiter puffern (opencode protokolliert in sein eigenes Verzeichnis)
    proc.stdout!.removeAllListeners("data").resume();
    proc.stderr!.removeAllListeners("data").resume();
    proc.removeAllListeners("exit");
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
        else if (!(await userSessions().alive(i.userId, i.sid))) await this.stop(i.userId, "sitzung abgelaufen");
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

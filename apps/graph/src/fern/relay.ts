// Vermittlung zwischen Oberfläche und Begleiter – nur im Arbeitsspeicher dieser Instanz, keine Ablage von Inhalten.
// - Verbindung: der Begleiter hält einen SSE-Strom (GET /companion/v1/events) und bekommt darüber Aufträge
//   (Liste, Verlauf, Start, Freigabe-Antwort, Abbruch). Antworten und Lauf-Ereignisse schickt er per POST zurück.
// - Lauf: ein gestartetes `claude -p` auf dem Gerät. Seine Ereignisse liegen in einem kurzen Puffer (Wiederanschluss der
//   Oberfläche mit ?after=<seq>), der nach dem Ende des Laufs verfällt. Inhalte erscheinen nie im Log.
// Eine Instanz der Graph (RZ: genau eine); bei mehreren Instanzen müsste der Begleiter an derselben hängen (offen).
import { randomUUID } from "node:crypto";

export type FernLog = (msg: string, extra?: Record<string, unknown>) => void;

export interface Command { op: string; [k: string]: unknown }

export interface Connection {
  id: string;
  deviceId: string;
  userId: string;
  connectedAt: number;
  /** Version des Begleiters an dieser Verbindung (ab 1.1 prüft er Unterschriften und beantwortet jeden Auftrag) */
  version?: string;
  send: (cmd: Command) => void;
  close: () => void;
}

export interface RunEvent { seq: number; type: string; data: Record<string, unknown> }

export type RunState = "starting" | "running" | "done" | "error" | "cancelled";

export interface Run {
  id: string;
  userId: string;
  deviceId: string;
  projectId: string;
  sessionId?: string;
  state: RunState;
  createdAt: number;
  endedAt?: number;
  events: RunEvent[];
  bytes: number;
  truncated: boolean;
  nextSeq: number;
  /** offene Freigabe-Anfragen (id -> Werkzeug) */
  permissions: Map<string, { tool: string }>;
  listeners: Set<(e: RunEvent) => void>;
}

/** Puffer je Lauf: genug für einen langen Lauf, ohne dass der Speicher wächst */
const MAX_EVENTS = 20_000;
const MAX_BYTES = 8 * 1024 * 1024;
/** so lange bleibt ein beendeter Lauf zum Nachlesen im Speicher */
const KEEP_ENDED_MS = 15 * 60_000;
/** Höchstzahl gleichzeitiger Läufe je Gerät */
const MAX_RUNS_PER_DEVICE = 8;
const REPLY_TIMEOUT_MS = 20_000;

export class FernRelay {
  private conns = new Map<string, Connection>();
  private pending = new Map<string, { deviceId: string; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  readonly runs = new Map<string, Run>();
  private sweeper: NodeJS.Timeout;

  constructor(private log: FernLog = () => undefined) {
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref();
  }

  setLog(log: FernLog) { this.log = log; }

  // ---------------------------------------------------------------- Verbindungen

  online(deviceId: string) { return this.conns.has(deviceId); }
  connection(deviceId: string) { return this.conns.get(deviceId); }

  /** Neue Verbindung eines Geräts; eine ältere desselben Geräts wird geschlossen. */
  attach(c: Omit<Connection, "id" | "connectedAt">): Connection {
    const old = this.conns.get(c.deviceId);
    const conn: Connection = { ...c, id: randomUUID(), connectedAt: Date.now() };
    this.conns.set(c.deviceId, conn);
    if (old) old.close();
    return conn;
  }

  detach(conn: Connection) {
    if (this.conns.get(conn.deviceId)?.id !== conn.id) return false;
    this.conns.delete(conn.deviceId);
    for (const [id, p] of this.pending) {
      if (p.deviceId !== conn.deviceId) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(new Error("offline"));
    }
    return true;
  }

  /** Gerät entfernt: Läufe abbrechen, Verbindung mit "revoked" schliessen. */
  revoke(deviceId: string, einzelnAbbrechen = true) {
    const c = this.conns.get(deviceId);
    for (const r of this.runs.values()) {
      if (r.deviceId !== deviceId || this.ended(r)) continue;
      // Ältere Begleiter brechen nur auf "cancel" ab. Ab 1.1 verlangt "cancel" eine Unterschrift, die die Graph nicht
      // leisten kann und soll; dort beendet "revoked" (unten) alle Läufe.
      if (einzelnAbbrechen) c?.send({ op: "cancel", runId: r.id });
      this.finish(r, "cancelled", { reason: "revoked" });
    }
    if (c) {
      c.send({ op: "revoked" });
      this.detach(c);
      c.close();
    }
  }

  // ---------------------------------------------------------------- Anfrage/Antwort (Liste, Verlauf)

  /** Auftrag an das Gerät und auf seine Antwort warten (POST mit kind "reply"). */
  request<T>(deviceId: string, cmd: Command, timeoutMs = REPLY_TIMEOUT_MS): Promise<T> {
    const c = this.conns.get(deviceId);
    if (!c) return Promise.reject(new Error("offline"));
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("timeout")); }, timeoutMs);
      this.pending.set(id, { deviceId, resolve: resolve as (v: unknown) => void, reject, timer });
      c.send({ ...cmd, id });
    });
  }

  /** Antwort des Geräts; nur das gefragte Gerät kann antworten. */
  reply(deviceId: string, id: string, ok: boolean, data: unknown, error?: string) {
    const p = this.pending.get(id);
    if (!p || p.deviceId !== deviceId) return false;
    clearTimeout(p.timer);
    this.pending.delete(id);
    if (ok) p.resolve(data);
    else p.reject(Object.assign(new Error("device"), { code: typeof error === "string" ? error.slice(0, 80) : "error" }));
    return true;
  }

  // ---------------------------------------------------------------- Läufe

  activeRuns(deviceId: string) {
    return [...this.runs.values()].filter((r) => r.deviceId === deviceId && !this.ended(r));
  }

  ended(r: Run) { return r.state === "done" || r.state === "error" || r.state === "cancelled"; }

  canStart(deviceId: string) { return this.activeRuns(deviceId).length < MAX_RUNS_PER_DEVICE; }

  /** Läuft auf dem Gerät schon etwas mit dieser Sitzung? */
  sessionBusy(deviceId: string, sessionId: string) {
    return this.activeRuns(deviceId).some((r) => r.sessionId === sessionId);
  }

  createRun(p: { userId: string; deviceId: string; projectId: string; sessionId?: string }): Run {
    const r: Run = {
      id: randomUUID(), ...p, state: "starting", createdAt: Date.now(), events: [], bytes: 0, truncated: false, nextSeq: 1,
      permissions: new Map(), listeners: new Set(),
    };
    this.runs.set(r.id, r);
    return r;
  }

  /** Ereignis eines Laufs anhängen und an die Zuhörer geben. */
  push(r: Run, type: string, data: Record<string, unknown>): RunEvent {
    const e: RunEvent = { seq: r.nextSeq++, type, data };
    const size = JSON.stringify(data).length + 32;
    r.events.push(e);
    r.bytes += size;
    while (r.events.length > MAX_EVENTS || r.bytes > MAX_BYTES) {
      const x = r.events.shift();
      if (!x) break;
      r.bytes -= JSON.stringify(x.data).length + 32;
      r.truncated = true;
    }
    for (const l of r.listeners) {
      try { l(e); } catch { /* Zuhörer weg */ }
    }
    return e;
  }

  /** Ereignis vom Gerät einarbeiten (Zustand, Freigaben, Ende). */
  deviceEvent(r: Run, type: string, data: Record<string, unknown>) {
    if (this.ended(r)) return;
    if (type === "init") {
      if (r.state === "starting") r.state = "running";
      if (typeof data.sessionId === "string") r.sessionId = data.sessionId;
    } else if (type === "permission") {
      if (typeof data.id !== "string") return;
      r.permissions.set(data.id, { tool: String(data.tool ?? "") });
    } else if (type === "permissionClosed") {
      // auf dem Gerät erledigt (Abbruch, Frist): keine Antwort mehr möglich
      if (typeof data.id === "string") r.permissions.delete(data.id);
    } else if (type === "end") {
      const reason = data.reason === "cancelled" ? "cancelled" : data.reason === "done" ? "done" : "error";
      this.finish(r, reason, data);
      return;
    }
    this.push(r, type, data);
  }

  finish(r: Run, state: "done" | "error" | "cancelled", data: Record<string, unknown> = {}) {
    if (this.ended(r)) return;
    r.state = state;
    r.endedAt = Date.now();
    r.permissions.clear();
    this.push(r, "end", { ...data, reason: data.reason ?? state });
    this.log("fern sitzung beendet", { userId: r.userId, deviceId: r.deviceId, runId: r.id, state, reason: typeof data.reason === "string" ? data.reason : state, dauerMs: r.endedAt - r.createdAt });
  }

  private sweep() {
    const now = Date.now();
    for (const [id, r] of this.runs) if (r.endedAt && now - r.endedAt > KEEP_ENDED_MS && r.listeners.size === 0) this.runs.delete(id);
  }

  close() {
    clearInterval(this.sweeper);
    for (const c of [...this.conns.values()]) { this.detach(c); c.close(); }
    for (const r of this.runs.values()) for (const l of r.listeners) try { l({ seq: 0, type: "closed", data: {} }); } catch { /* */ }
    this.runs.clear();
  }
}

let relay: FernRelay | undefined;
export const fernRelay = () => (relay ??= new FernRelay());
/** Für Tests: frische Vermittlung */
export function setFernRelay(r: FernRelay | undefined) { relay?.close(); relay = r; }

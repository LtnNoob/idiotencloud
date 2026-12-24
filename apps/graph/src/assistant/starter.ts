// Wer die Fremdprogramme des Assistenten startet (opencode, Claude Code) – eine Schnittstelle, zwei Betriebsarten:
// - LokalerStarter: startet sie als Kindprozess hier (Entwicklung, Attrappen-Tests; und IM Läufer selbst).
// - FernStarter (assistant/laeufer-client.ts): reicht den Auftrag an den Läufer (assistant/laeufer.ts), einen eigenen
//   Container ohne die Geheimnisse der Graph, der je Person unter einem eigenen Betriebssystem-Benutzer startet.
// Die Weiche (hub.ts) und die Claude-Anmeldung (claude-account.ts) kennen nur `Starter`.
//
// Hier liegt alles, was Befehlszeile und Umgebung der Programme bestimmt – der Läufer baut sie mit genau diesem Code
// selbst, über seine Schnittstelle kommen weder Befehle noch Argumente noch Pfade:
// - Umgebung neu aufgebaut (PATH, HOME, XDG, LANG, Abschalter), nichts aus dem startenden Prozess ausser dem, was
//   ausdrücklich durchgereicht wird (CA, Proxy);
// - mit `uids` (nur im Läufer): eigene uid/gid je Person (UidKarte), ihr Verzeichnis gehört ihr (0700), eigene
//   Prozessgruppe, Prozessgrenze je Person (RLIMIT_NPROC zählt je uid), eigenes TMPDIR.
// Nur Node-Bordmittel: diese Datei läuft auch im Läufer, der nichts aus der Graph lädt (keine Einstellungen, kein Tresor).
import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, chown, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { userDir } from "./dirs.js";

/** Was Weiche und Claude-Anmeldung von einem Prozess brauchen (ChildProcess erfüllt es; der FernStarter bildet es nach) */
export interface Prozess {
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly stdin: Writable | null;
  readonly exitCode: number | null;
  readonly pid?: number;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: string, fn: (...a: any[]) => void): unknown;
  off(event: string, fn: (...a: any[]) => void): unknown;
  removeAllListeners(event?: string): unknown;
}

/** Laufendes opencode einer Person: Prozess, Adresse seiner HTTP-API und der Authorization-Kopf dafür */
export interface OpencodeLauf {
  proc: Prozess;
  base: string;
  auth: string;
}

/** Aufrufe von Claude Code ausserhalb einer Antwort: `auth status --json`, `auth logout`, `auth login --claudeai` */
export type ClaudeVorgang = "status" | "logout" | "login";

export interface Starter {
  /** opencode der Person starten; kommt zurück, sobald es lauscht (sonst Fehler, Prozess beendet) */
  opencode(userId: string, cfg: Record<string, unknown>): Promise<OpencodeLauf>;
  /** Claude Code im HOME der Person; bei "login" mit stdin (einmal der Code von Anthropics Seite) */
  claude(userId: string, vorgang: ClaudeVorgang): Promise<Prozess>;
  /** alles beenden, was für die Person läuft (Abmelden, Sperre) */
  beenden(userId: string): Promise<void>;
}

// ---------------------------------------------------------------- Befehlszeile und Umgebung
const PATH = () => process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";

/** Umgebung von opencode: Konfiguration nur hier (OPENCODE_CONFIG_CONTENT), nie als Datei */
export function opencodeEnv(home: string, password: string, cfg: Record<string, unknown>): Record<string, string> {
  return {
    PATH: PATH(),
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
  };
}
export const OPENCODE_ARGS = ["serve", "--port", "0", "--hostname", "127.0.0.1", "--pure"];

/** Umgebung für Claude Code: neu aufgebaut, kein Token, nichts aus dem startenden Prozess */
export function claudeEnv(home: string): Record<string, string> {
  return {
    PATH: PATH(),
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    LANG: "C.UTF-8",
    TERM: "dumb",
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
}

export interface ClaudeProgramm {
  /** Claude-Code-Programm (Betrieb: neueste Version aus npm @anthropic-ai/claude-code) */
  command: string;
  /** Argumente davor (Tests: Skript der Attrappe) */
  preArgs?: string[];
  /** Pseudo-Terminal für die Anmeldung: "script" (util-linux, Betrieb) oder "none" (Tests) */
  pty?: "script" | "none";
  scriptBin?: string;
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** `claude auth login --claudeai`, im Betrieb im Pseudo-Terminal von util-linux `script` (Claude Code erwartet eines) */
export function loginCommand(c: ClaudeProgramm): [string, string[]] {
  const args = [...(c.preArgs ?? []), "auth", "login", "--claudeai"];
  if ((c.pty ?? "script") === "none") return [c.command, args];
  // Pseudo-Terminal mit breiter Zeile, damit die lange Adresse nicht umbricht
  const cmd = `stty cols 4000 rows 40 2>/dev/null; exec ${[c.command, ...args].map(q).join(" ")}`;
  return [c.scriptBin ?? "script", ["-q", "-e", "-f", "-c", cmd, "/dev/null"]];
}

// ---------------------------------------------------------------- uid je Person
/**
 * Stabile Zuordnung Person (Schlüssel u-…) -> uid/gid in einer Datei im Datenverzeichnis des Läufers (root, 0600).
 * Eine uid wird nie neu vergeben (fortlaufender Zähler). Ist die Datei da, aber unlesbar, wird NICHT neu angefangen:
 * sonst bekäme eine Person die uid – und damit das Verzeichnis – einer anderen.
 */
export class UidKarte {
  private karte?: { naechste: number; personen: Record<string, number> };
  private kette: Promise<unknown> = Promise.resolve();

  constructor(private readonly datei: string, private readonly von = 20_000, private readonly bis = 59_999) {}

  private async laden() {
    if (this.karte) return this.karte;
    let text: string | undefined;
    try { text = await readFile(this.datei, "utf8"); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    const k = (text === undefined ? { naechste: this.von, personen: {} } : JSON.parse(text)) as { naechste: number; personen: Record<string, number> };
    const uids = Object.values(k.personen ?? {});
    const ok = Number.isInteger(k.naechste) && k.naechste >= this.von && k.personen && typeof k.personen === "object"
      && uids.every((u) => Number.isInteger(u) && u >= this.von && u <= this.bis && u < k.naechste) && new Set(uids).size === uids.length;
    if (!ok) throw new Error("uid-Zuordnung beschädigt");
    this.karte = k;
    return k;
  }

  /** uid/gid der Person; legt sie beim ersten Mal an (anlegen=false: undefined, wenn es keine gibt) */
  fuer(key: string, anlegen = true): Promise<{ uid: number; gid: number } | undefined> {
    const p = this.kette.then(async () => {
      const k = await this.laden();
      let uid = Object.hasOwn(k.personen, key) ? k.personen[key] : undefined;
      if (uid === undefined) {
        if (!anlegen) return undefined;
        if (k.naechste > this.bis) throw new Error("uid-Bereich erschöpft");
        uid = k.naechste;
        const neu = { naechste: uid + 1, personen: { ...k.personen, [key]: uid } };
        const tmp = `${this.datei}.neu`;
        await writeFile(tmp, JSON.stringify(neu), { mode: 0o600 });
        await rename(tmp, this.datei);
        this.karte = neu;
      }
      return { uid, gid: uid };
    });
    this.kette = p.catch(() => undefined);
    return p;
  }
}

// ---------------------------------------------------------------- lokal starten
export interface LokalOptions {
  /** Wurzel der Benutzerverzeichnisse */
  dataDir: string;
  /** Verzeichnis einer Person (Standard: dataDir/u-<sha256(userId)[:32]>; der Läufer bekommt schon den Schlüssel) */
  ordner?: (id: string) => string;
  opencode?: { command: string; preArgs?: string[] };
  claude?: ClaudeProgramm;
  /** Umgebungsvariablen dieses Prozesses, die weitergegeben werden (z. B. NODE_EXTRA_CA_CERTS, HTTPS_PROXY) */
  passEnv?: string[];
  /** zusätzliche Umgebung für opencode (Tests) */
  extraEnv?: Record<string, string>;
  /** zusätzliche Umgebung für Claude Code (Tests) */
  claudeExtraEnv?: Record<string, string>;
  startTimeoutMs?: number;
  /** eigener Betriebssystem-Benutzer je Person – nur im Läufer (braucht CAP_SETUID, CAP_SETGID, CAP_CHOWN, CAP_KILL) */
  uids?: UidKarte;
  /** Prozesse (Threads zählen mit) je Person, nur mit `uids` */
  maxProzesse?: number;
}

/** Verzeichnisse einer Person */
export interface Ort {
  dir: string;
  home: string;
  work: string;
  claude: string;
  tmp?: string;
  ids?: { uid: number; gid: number };
}

const ENV_BIN = "/usr/bin/env";
const PRLIMIT_BIN = "/usr/bin/prlimit";

export class LokalerStarter implements Starter {
  private readonly laufend = new Map<string, Set<ChildProcess>>();
  private readonly gruppen = new WeakSet<ChildProcess>();
  private kette: Promise<unknown> = Promise.resolve();

  constructor(readonly o: LokalOptions) {}

  /** Pfade einer Person (ohne etwas anzulegen) */
  pfade(id: string): Ort {
    const dir = this.o.ordner ? this.o.ordner(id) : userDir(this.o.dataDir, id);
    return { dir, home: join(dir, "home"), work: join(dir, "work"), claude: join(dir, "claude"), ...(this.o.uids ? { tmp: join(dir, "tmp") } : {}) };
  }

  /** Verzeichnisse anlegen; mit `uids` der Person übergeben. Nacheinander, damit zwei Starts sich nicht überholen. */
  private ort(id: string): Promise<Ort> {
    const p = this.kette.then(async () => {
      const o = this.pfade(id);
      const unter = [o.home, o.work, o.claude, ...(o.tmp ? [o.tmp] : [])];
      if (!this.o.uids) {
        for (const d of unter) await mkdir(d, { recursive: true, mode: 0o700 });
        return o;
      }
      const ids = (await this.o.uids.fuer(id))!;
      const ich = process.getuid!();
      if (ids.uid === ich || ids.uid < 1000) throw new Error("uid der Person unzulässig");
      o.ids = ids;
      const st = await stat(o.dir).catch((e: NodeJS.ErrnoException) => { if (e.code === "ENOENT") return undefined; throw e; });
      if (st && st.uid === ids.uid) return o;
      // Gehört es jemand anderem, fasst der Läufer es nicht an (er hat bewusst kein CAP_DAC_OVERRIDE): erst umziehen
      // (laeufer-main.ts umzug). Sonst läse die Person nach einem Fehler in der Zuordnung fremde Daten.
      if (st && st.uid !== ich) throw new Error("Verzeichnis gehört einem anderen Benutzer (Umzug nötig)");
      // Neu (oder beim letzten Mal nicht fertig geworden): anlegen, solange es noch dem Läufer gehört, dann übergeben.
      await mkdir(o.dir, { recursive: true, mode: 0o700 });
      for (const d of unter) {
        await mkdir(d, { recursive: true, mode: 0o700 });
        await chown(d, ids.uid, ids.gid);
      }
      await chmod(o.dir, 0o700);
      await chown(o.dir, ids.uid, ids.gid);
      return o;
    });
    this.kette = p.catch(() => undefined);
    return p;
  }

  private durchgereicht(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const k of this.o.passEnv ?? []) if (process.env[k]) env[k] = process.env[k]!;
    return env;
  }

  private start(id: string, cmd: string, args: string[], cwd: string, env: Record<string, string>, o: Ort, stdio: StdioOptions): ChildProcess {
    let proc: ChildProcess;
    if (!o.ids) proc = spawn(cmd, args, { cwd, env, stdio });
    else {
      // Eigene uid: Das Verzeichnis gehört der Person (0700) und der Läufer darf selbst nicht hinein – Node wechselt das
      // Arbeitsverzeichnis aber VOR der uid. Deshalb wechselt `env -C` erst als die Person hinein; `prlimit` setzt ihre
      // Prozessgrenze (zählt je uid, gilt also für alles, was die Person hier laufen hat). Beides feste Programme.
      const n = String(this.o.maxProzesse ?? 512);
      proc = spawn(ENV_BIN, ["-C", cwd, PRLIMIT_BIN, `--nproc=${n}:${n}`, "--", cmd, ...args], {
        cwd: "/", env: { ...env, TMPDIR: o.tmp! }, stdio, uid: o.ids.uid, gid: o.ids.gid, detached: true,
      });
      this.gruppen.add(proc);
    }
    // Start gescheitert (Programm fehlt, uid nicht setzbar): Node meldet dann nur "error", kein "exit". Nachreichen,
    // damit Aufrufer, die erst nach einem await zuhören, nicht bis zu ihrer Zeitgrenze warten – und nie ohne Zuhörer.
    proc.on("error", () => { if (proc.pid === undefined) setImmediate(() => proc.emit("exit", -1, null)); });
    const set = this.laufend.get(id) ?? new Set<ChildProcess>();
    this.laufend.set(id, set);
    set.add(proc);
    proc.once("close", () => { set.delete(proc); if (!set.size && this.laufend.get(id) === set) this.laufend.delete(id); });
    return proc;
  }

  /** Signal an den Prozess; mit eigener uid an seine ganze Prozessgruppe (opencode samt der claude-Läufe darunter) */
  toeten(proc: ChildProcess, signal: NodeJS.Signals = "SIGTERM") {
    if (this.gruppen.has(proc) && proc.pid) {
      try { process.kill(-proc.pid, signal); return; } catch { /* Gruppe schon weg */ }
    }
    proc.kill(signal);
  }

  async opencode(id: string, cfg: Record<string, unknown>): Promise<OpencodeLauf & { proc: ChildProcess }> {
    const oc = this.o.opencode;
    if (!oc) throw new Error("opencode nicht eingerichtet");
    const o = await this.ort(id);
    const password = randomBytes(24).toString("base64url");
    const env = { ...opencodeEnv(o.home, password, cfg), ...this.o.extraEnv, ...this.durchgereicht() };
    const proc = this.start(id, oc.command, [...(oc.preArgs ?? []), ...OPENCODE_ARGS], o.work, env, o, ["ignore", "pipe", "pipe"]);
    let base: string;
    try {
      base = await new Promise<string>((resolve, reject) => {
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
      this.toeten(proc, "SIGKILL");
      throw e;
    }
    // Ausgaben nicht weiter puffern (opencode protokolliert in sein eigenes Verzeichnis)
    proc.stdout!.removeAllListeners("data").resume();
    proc.stderr!.removeAllListeners("data").resume();
    proc.removeAllListeners("exit");
    return { proc, base, auth: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` };
  }

  async claude(id: string, vorgang: ClaudeVorgang): Promise<ChildProcess> {
    const c = this.o.claude;
    if (!c) throw new Error("Claude Code nicht eingerichtet");
    const o = await this.ort(id);
    const env = { ...claudeEnv(o.claude), ...this.o.claudeExtraEnv, ...this.durchgereicht() };
    if (vorgang === "login") {
      const [cmd, args] = loginCommand(c);
      return this.start(id, cmd, args, o.claude, { ...env, TERM: "xterm-256color", COLUMNS: "4000" }, o, ["pipe", "pipe", "pipe"]);
    }
    const args = vorgang === "status" ? ["auth", "status", "--json"] : ["auth", "logout"];
    return this.start(id, c.command, [...(c.preArgs ?? []), ...args], o.claude, env, o, ["ignore", "pipe", "pipe"]);
  }

  /** was Claude Code innerhalb von opencode zusätzlich an Umgebung bekommt (claude-provider.ts) */
  claudeZusatz(o: Ort): Record<string, string> {
    return { ...this.o.claudeExtraEnv, ...this.durchgereicht(), ...(o.tmp ? { TMPDIR: o.tmp } : {}) };
  }

  /**
   * Alles beenden, was für die Person läuft. Mit eigener uid zusätzlich jeden Prozess dieser uid – auch solche, die sich
   * aus ihrer Prozessgruppe gelöst haben: ein Helfer nimmt die uid der Person an und schickt SIGKILL an alles, was er
   * erreichen darf (kill -1 trifft dann genau die Prozesse dieser uid, nie den Läufer oder andere Personen).
   */
  async beenden(id: string): Promise<void> {
    for (const p of [...(this.laufend.get(id) ?? [])]) this.toeten(p, "SIGKILL");
    const ids = await this.o.uids?.fuer(id, false).catch(() => undefined);
    if (!ids || ids.uid < 1000 || ids.uid === process.getuid!()) return;
    await new Promise<void>((res) => {
      const k = spawn(process.execPath, ["-e", "try{process.kill(-1,'SIGKILL')}catch{}"], { cwd: "/", env: {}, stdio: "ignore", uid: ids.uid, gid: ids.gid });
      const t = setTimeout(() => { k.kill("SIGKILL"); res(); }, 5000);
      k.once("error", () => { clearTimeout(t); res(); });
      k.once("exit", () => { clearTimeout(t); res(); });
    });
  }

  /** alle Personen, für die etwas läuft */
  personen(): string[] {
    return [...this.laufend.keys()];
  }
}

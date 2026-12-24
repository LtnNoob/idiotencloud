// Claude-Anmeldung je Person für den Anbieter "Claude (eigenes Abo)" – ausschliesslich über das echte, unveränderte
// Claude-Code-Programm und Anthropics eigenen Anmeldeablauf:
// - Anmelden: `claude auth login --claudeai` läuft im eigenen HOME der Person (dataDir/u-…/claude, 0700). Claude Code
//   druckt die Adresse von Anthropics Anmeldeseite; die Graph gibt sie unverändert an die Oberfläche (nur Hosts von
//   Anthropic). Die Person meldet sich dort selbst an und bekommt von Anthropic einen einmaligen Code, den die Oberfläche
//   einmal an stdin genau dieses Prozesses reicht. Den Code tauscht Claude Code selbst gegen seine Anmeldung und legt sie
//   selbst im HOME der Person ab. Der Code wird nicht gespeichert und nie protokolliert.
// - Die Graph liest, speichert, protokolliert oder überträgt NIE das Token: kein setup-token, kein Lesen von
//   ~/.claude/.credentials.json, kein CLAUDE_CODE_OAUTH_TOKEN. Der Status kommt aus `claude auth status --json`, von dem
//   nur ausgewählte Felder (angemeldet, Art, Abo, Konto) weitergehen; Abmelden über `claude auth logout`.
// - Claude Code braucht für die Anmeldung ein Terminal: im Betrieb startet es im Pseudo-Terminal von util-linux `script`
//   (Debian-Grundsystem, keine nativen Zusatzmodule); Tests (Attrappe) laufen ohne.
// - Gestartet wird über einen Starter (assistant/starter.ts): im Betrieb im Läufer (eigener Container, eigener
//   Betriebssystem-Benutzer je Person – die Anmeldung liegt dann gar nicht mehr im Container der Graph), sonst lokal.
// Greppbar: "claude-abo anmeldung gestartet|abgeschlossen|fehlgeschlagen|abgebrochen", "claude-abo abgemeldet",
// "claude-abo fehler".
import { join } from "node:path";
import { BadRequest, GraphError } from "../errors.js";
import { userDir } from "./dirs.js";
import { LokalerStarter, type Prozess, type Starter } from "./starter.js";

type Log = (msg: string, extra?: Record<string, unknown>) => void;

export interface ClaudeAccountOptions {
  /** Claude-Code-Programm (Betrieb: ASSISTANT_CLAUDE_BIN, neueste Version aus npm @anthropic-ai/claude-code) */
  command: string;
  /** Argumente davor (Tests: Skript der Attrappe) */
  preArgs?: string[];
  /** Wurzel der Benutzerverzeichnisse (dieselbe wie die der Weiche) */
  dataDir: string;
  /** wer startet (Betrieb: FernStarter zum Läufer); ohne Angabe lokal als Kindprozess */
  starter?: Starter;
  /** Modelle (Aliase der CLI) für den Modellwähler */
  models?: string[];
  /** Pseudo-Terminal für die Anmeldung: "script" (util-linux, Betrieb) oder "none" (Tests) */
  pty?: "script" | "none";
  scriptBin?: string;
  /** Umgebungsvariablen, die durchgereicht werden (CA, Proxy) */
  passEnv?: string[];
  extraEnv?: Record<string, string>;
  /** Warten auf die Anmeldeadresse */
  urlTimeoutMs?: number;
  /** Warten auf den Abschluss nach dem Code */
  completeTimeoutMs?: number;
  /** so lange bleibt eine angefangene Anmeldung offen */
  loginTtlMs?: number;
  log?: Log;
}

export interface ClaudeStatus {
  loggedIn: boolean;
  authMethod?: string;
  subscriptionType?: string;
  email?: string;
}

interface PendingLogin {
  proc: Prozess;
  url: string;
  expires: number;
  timer: NodeJS.Timeout;
}

const ANTHROPIC_HOST = /(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/i;
const CODE = /^[A-Za-z0-9._~#-]{8,2048}$/;

const str = (v: unknown, max = 200) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);

/** Anmeldeadresse aus der Terminal-Ausgabe von Claude Code (nur Anthropic-Hosts; bevorzugt der Ablauf mit Code zum Einfügen). */
export function pickLoginUrl(out: string): { url: string; manual: boolean } | undefined {
  const clean = out.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\r/g, "");
  const re = /https:\/\/[A-Za-z0-9.-]+\/[^\s\x07\x1b"'<>]*oauth\/authorize\?[^\s\x07\x1b"'<>]+/g;
  const found: { url: string; manual: boolean }[] = [];
  // Umbrüche mitten in der Adresse (schmales Terminal) zur Not zusammenfügen
  for (const text of [clean, clean.replace(/\n/g, "")]) {
    for (const m of text.matchAll(re)) {
      let u: URL;
      try { u = new URL(m[0]); } catch { continue; }
      if (!ANTHROPIC_HOST.test(u.hostname) || !u.searchParams.get("state") || !u.searchParams.get("code_challenge")) continue;
      const redirect = u.searchParams.get("redirect_uri") ?? "";
      found.push({ url: u.toString(), manual: /^https:\/\//.test(redirect) });
    }
    if (found.length) break;
  }
  return found.find((f) => f.manual) ?? found[0];
}

export class ClaudeAccount {
  private readonly log: Log;
  private readonly logins = new Map<string, PendingLogin>();
  private readonly cache = new Map<string, { at: number; st: ClaudeStatus }>();
  private readonly starter: Starter;

  constructor(readonly o: ClaudeAccountOptions) {
    this.log = o.log ?? (() => undefined);
    this.starter = o.starter ?? new LokalerStarter({ dataDir: o.dataDir, claude: { command: o.command, preArgs: o.preArgs, pty: o.pty, scriptBin: o.scriptBin }, passEnv: o.passEnv, claudeExtraEnv: o.extraEnv });
  }

  get models(): string[] {
    return this.o.models?.length ? this.o.models : ["opus", "sonnet", "haiku"];
  }

  /** HOME von Claude Code für diese Person */
  home(userId: string) {
    return join(userDir(this.o.dataDir, userId), "claude");
  }

  /** nur für die Weiche: was der opencode-Anbieter an Umgebung weitergeben darf (CA, Proxy) */
  passedEnv(): Record<string, string> {
    const env: Record<string, string> = { ...this.o.extraEnv };
    for (const k of this.o.passEnv ?? []) if (process.env[k]) env[k] = process.env[k]!;
    return env;
  }

  /** kurzer Aufruf (status, logout): Ausgabe nur an den Aufrufer hier, nie ins Log */
  private async quick(userId: string, vorgang: "status" | "logout", timeoutMs = 20_000): Promise<{ code: number | null; out: string }> {
    let p: Prozess;
    try { p = await this.starter.claude(userId, vorgang); } catch { return { code: null, out: "" }; }
    return new Promise((resolve) => {
      let out = "";
      let done = false;
      const end = (code: number | null) => { if (done) return; done = true; clearTimeout(t); resolve({ code, out }); };
      const t = setTimeout(() => { p.kill("SIGKILL"); end(null); }, timeoutMs);
      p.stdout!.on("data", (b: Buffer) => { if (out.length < 65_536) out += b.toString("utf8"); });
      p.stderr!.resume();
      p.once("error", () => end(null));
      p.once("close", (code) => end(code));
    });
  }
  /** Angemeldet? Aus `claude auth status --json`, nur ausgewählte Felder; kurz zwischengespeichert. */
  async status(userId: string, fresh = false): Promise<ClaudeStatus> {
    const c = this.cache.get(userId);
    if (!fresh && c && Date.now() - c.at < 30_000) return c.st;
    const r = await this.quick(userId, "status");
    let st: ClaudeStatus = { loggedIn: false };
    const i = r.out.indexOf("{");
    try {
      const j = JSON.parse(i >= 0 ? r.out.slice(i) : "") as Record<string, any>;
      st = {
        loggedIn: j.loggedIn === true,
        authMethod: str(j.authMethod, 40),
        subscriptionType: str(j.subscriptionType ?? j.subscription ?? j.plan, 40),
        email: str(j.email ?? j.emailAddress ?? j.account?.email ?? j.account?.emailAddress, 320),
      };
    } catch {
      this.log("claude-abo fehler", { benutzer: userId, grund: `status unlesbar (Code ${r.code})` });
    }
    this.cache.set(userId, { at: Date.now(), st });
    return st;
  }

  /** Anmeldung beginnen: liefert die Adresse von Anthropics Anmeldeseite. */
  async startLogin(userId: string): Promise<{ url: string; expiresDateTime: string }> {
    await this.cancelLogin(userId, "neu begonnen");
    let proc: Prozess;
    try {
      proc = await this.starter.claude(userId, "login");
    } catch (e) {
      this.log("claude-abo anmeldung fehlgeschlagen", { benutzer: userId, grund: `Start: ${(e as Error).message}` });
      throw new GraphError(502, "serviceNotAvailable", "copilot.claudeLoginUnavailable");
    }
    proc.stdin!.on("error", () => undefined);
    let out = "";
    let url: string;
    try {
      url = await new Promise<string>((resolve, reject) => {
        let found: string | undefined;
        let settle: NodeJS.Timeout | undefined;
        const timer = setTimeout(() => (found ? resolve(found) : reject(new Error("keine Anmeldeadresse"))), this.o.urlTimeoutMs ?? 30_000);
        const ok = (u: string) => { clearTimeout(timer); clearTimeout(settle); resolve(u); };
        const onData = (b: Buffer) => {
          out = (out + b.toString("utf8")).slice(-32_000);
          const u = pickLoginUrl(out);
          if (!u) return;
          found = u.url;
          if (u.manual) ok(u.url);
          else settle ??= setTimeout(() => ok(found!), 1500);
        };
        proc.stdout!.on("data", onData);
        proc.stderr!.on("data", onData);
        proc.once("error", (e) => { clearTimeout(timer); reject(e); });
        proc.once("exit", (code) => { clearTimeout(timer); reject(new Error(`beendet (Code ${code})`)); });
      });
    } catch (e) {
      proc.kill("SIGKILL");
      this.log("claude-abo anmeldung fehlgeschlagen", { benutzer: userId, grund: `Start: ${(e as Error).message}` });
      throw new GraphError(502, "serviceNotAvailable", "copilot.claudeLoginUnavailable");
    }
    out = "";
    proc.stdout!.removeAllListeners("data").resume();
    proc.stderr!.removeAllListeners("data").resume();
    proc.removeAllListeners("exit");
    const ttl = this.o.loginTtlMs ?? 10 * 60_000;
    const timer = setTimeout(() => void this.cancelLogin(userId, "zeit abgelaufen"), ttl);
    timer.unref();
    const l: PendingLogin = { proc, url, expires: Date.now() + ttl, timer };
    proc.once("exit", () => { if (this.logins.get(userId) === l) { clearTimeout(timer); this.logins.delete(userId); } });
    this.logins.set(userId, l);
    this.log("claude-abo anmeldung gestartet", { benutzer: userId, host: new URL(url).hostname });
    return { url, expiresDateTime: new Date(l.expires).toISOString() };
  }

  /** Code von Anthropics Seite an den wartenden Claude-Code-Prozess reichen (einmal, nie gespeichert/protokolliert). */
  async completeLogin(userId: string, code: unknown): Promise<ClaudeStatus> {
    const l = this.logins.get(userId);
    if (!l || l.proc.exitCode !== null) throw new GraphError(409, "invalidRequest", "copilot.claudeLoginNotStarted");
    const c = typeof code === "string" ? code.trim() : "";
    if (!CODE.test(c)) throw BadRequest("request.missingOrInvalid", { name: "code" });
    this.logins.delete(userId);
    clearTimeout(l.timer);
    const exited = new Promise<number | null>((r) => { if (l.proc.exitCode !== null) r(l.proc.exitCode); else l.proc.once("exit", (x) => r(x)); });
    l.proc.stdin!.write(`${c}\r`);
    // Abschluss: Prozess endet, oder Claude Code meldet sich als angemeldet (falls es noch auf eine Taste wartet)
    const deadline = Date.now() + (this.o.completeTimeoutMs ?? 90_000);
    let st: ClaudeStatus = { loggedIn: false };
    for (;;) {
      const x = await Promise.race([exited.then(() => "exit" as const), new Promise<"tick">((r) => setTimeout(() => r("tick"), 2000).unref())]);
      st = await this.status(userId, true);
      if (st.loggedIn || x === "exit" || Date.now() > deadline) break;
    }
    if (l.proc.exitCode === null) {
      await Promise.race([exited, new Promise((r) => setTimeout(r, 2000).unref())]);
      if (l.proc.exitCode === null) l.proc.kill("SIGTERM");
    }
    if (!st.loggedIn) {
      this.log("claude-abo anmeldung fehlgeschlagen", { benutzer: userId, grund: "nicht angemeldet nach dem Code" });
      throw new GraphError(400, "invalidRequest", "copilot.claudeLoginFailed");
    }
    this.log("claude-abo anmeldung abgeschlossen", { benutzer: userId, art: st.authMethod, abo: st.subscriptionType });
    return st;
  }

  /** angefangene Anmeldung verwerfen */
  async cancelLogin(userId: string, anlass = "abgebrochen"): Promise<boolean> {
    const l = this.logins.get(userId);
    if (!l) return false;
    this.logins.delete(userId);
    clearTimeout(l.timer);
    if (l.proc.exitCode === null) l.proc.kill("SIGKILL");
    this.log("claude-abo anmeldung abgebrochen", { benutzer: userId, anlass });
    return true;
  }

  /** Abmelden über Claude Code selbst */
  async logout(userId: string): Promise<ClaudeStatus> {
    await this.cancelLogin(userId, "abmelden");
    await this.quick(userId, "logout");
    const st = await this.status(userId, true);
    if (st.loggedIn) this.log("claude-abo fehler", { benutzer: userId, grund: "nach dem Abmelden noch angemeldet" });
    else this.log("claude-abo abgemeldet", { benutzer: userId });
    return st;
  }

  close() {
    for (const u of [...this.logins.keys()]) void this.cancelLogin(u, "graph beendet");
  }
}

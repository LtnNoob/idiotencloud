// Der Läufer: kleiner Dienst im eigenen Container, der die Fremdprogramme des Assistenten (opencode, Claude Code) für die
// Graph startet – je Person unter einem eigenen Betriebssystem-Benutzer. Er hält keine Geheimnisse der Graph (kein Tresor,
// kein LDAP-, Mailcow-, Keycloak-Zugang, keine Datenbank) und lädt nichts aus ihr; sein einziges Geheimnis ist das der
// Schnittstelle. Ein vollständig übernommener Prozess einer Person erreicht damit weder die Umgebung der Graph noch
// die Verzeichnisse oder Prozesse anderer Personen (docs/ASSISTENT.md).
//
// Schnittstelle (nur im internen Netz Graph<->Läufer; Kopf `Authorization: Bearer <Geheimnis>`, zeitkonstant verglichen):
//   POST /v1/person/{u}/opencode            { config }  opencode starten; Antwort ist ein Strom aus JSON-Zeilen:
//                                           {"bereit":true,"pid":…} … {"ende":code}. Schliesst die Graph den Strom,
//                                           wird opencode samt Prozessgruppe beendet.
//   *    /v1/person/{u}/oc/…                Durchgang zur HTTP-API dieses opencode – nur die Aufrufe, die die Graph macht
//   POST /v1/person/{u}/claude/{status|logout|login}   Claude Code im HOME der Person; Strom wie oben, dazu die Ausgabe
//                                           ({"o":base64} stdout, {"e":base64} stderr)
//   POST /v1/person/{u}/claude/login/code   { code }  einmal an stdin der wartenden Anmeldung
//   POST /v1/person/{u}/beenden             alles der Person beenden (Abmelden, Sperre)
//   GET  /healthz                           ohne Geheimnis, ohne Inhalt
// {u} ist der Schlüssel der Person (u-<32 hex>, dirs.ts). Über die Schnittstelle kommen keine Befehle, Argumente oder
// Pfade: Befehlszeile, Umgebung, Verzeichnis und uid bildet der Läufer selbst (assistant/starter.ts). Aus der
// opencode-Konfiguration der Graph übernimmt er für "Claude (eigenes Abo)" nur fachliche Werte; Programm, Modul, HOME,
// Arbeitsverzeichnis und Umgebung setzt er selbst, und ein anderer Anbieter darf kein lokales Modul laden.
// Greppbar: "laeufer gestartet|beendet|abgelehnt|fehler".
import type { ChildProcess } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { USER_KEY } from "./dirs.js";
import type { LokalerStarter } from "./starter.js";

type Log = (msg: string, extra?: Record<string, unknown>) => void;

export interface LaeuferOptions {
  /** gemeinsames Geheimnis der Schnittstelle (mindestens 32 Zeichen) */
  secret: string;
  /** startet die Programme (im Betrieb mit `uids`) */
  starter: LokalerStarter;
  /** file://-Adresse des Anbieter-Moduls für opencode (claude-provider.js im Image des Läufers) */
  claudeModule: string;
  /** gleichzeitig laufende opencode-Prozesse (Rückhalt; die Graph begrenzt selbst) */
  maxProcesses?: number;
  /** Höchstgrösse eines Anfragekörpers */
  maxBody?: number;
  /** Höchstdauer eines Aufrufs an opencode (ausser dem Ereignisstrom) */
  callTimeoutMs?: number;
  /** Höchstdauer von `claude auth status|logout` und einer angefangenen Anmeldung */
  quickTimeoutMs?: number;
  loginTimeoutMs?: number;
  log?: Log;
}

/** Anbieter-Kennung von "Claude (eigenes Abo)" in opencode (wie assistant/config.ts CLAUDE_ABO) */
const CLAUDE_ABO = "claude-abo";
/** Anbieter-Modul anderer Anbieter: nur ein npm-Paketname, nie eine Datei oder Adresse */
const PAKET = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
/** Code von Anthropics Anmeldeseite (wie claude-account.ts) */
const CODE = /^[A-Za-z0-9._~#-]{8,2048}$/;
const SES = "ses[A-Za-z0-9_-]{1,120}";
/** Aufrufe der Graph an opencode (assistant/routes.ts) – alles andere von opencodes API bleibt zu (Shell, Dateien, PTY …) */
const DURCHGANG: [RegExp, RegExp][] = [
  [/^GET$/, /^\/(event|mcp|config\/providers|session)$/],
  [/^POST$/, /^\/session$/],
  [/^(GET|PATCH|DELETE)$/, new RegExp(`^/session/${SES}$`)],
  [/^(GET|POST)$/, new RegExp(`^/session/${SES}/message$`)],
  [/^POST$/, new RegExp(`^/session/${SES}/(prompt_async|abort)$`)],
  [/^POST$/, /^\/permission\/per[A-Za-z0-9_-]{1,120}\/reply$/],
];
const MAX_AUSGABE = 1024 * 1024;

class Abgelehnt extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

interface Oc { proc: ChildProcess; base: string; auth: string; beendet: Promise<void> }

const sha = (s: string) => createHash("sha256").update(s).digest();

export function createLaeufer(o: LaeuferOptions): Server & { schliessen(): Promise<void> } {
  if (o.secret.length < 32) throw new Error("Geheimnis der Läufer-Schnittstelle fehlt oder ist zu kurz (mindestens 32 Zeichen)");
  const log = o.log ?? (() => undefined);
  const soll = sha(`Bearer ${o.secret}`);
  const maxBody = o.maxBody ?? 2 * 1024 * 1024;
  const starter = o.starter;
  const oc = new Map<string, Oc>();
  const startend = new Map<string, Promise<unknown>>();
  const logins = new Map<string, ChildProcess>();

  const json = (res: ServerResponse, status: number, v?: unknown) => {
    if (res.headersSent) return void res.end();
    res.writeHead(status, v === undefined ? {} : { "content-type": "application/json" });
    res.end(v === undefined ? undefined : JSON.stringify(v));
  };

  async function lesen(req: IncomingMessage): Promise<Buffer> {
    if (Number(req.headers["content-length"] ?? 0) > maxBody) throw new Abgelehnt(413, "zu gross");
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of req) {
      n += (c as Buffer).length;
      if (n > maxBody) throw new Abgelehnt(413, "zu gross");
      chunks.push(c as Buffer);
    }
    return Buffer.concat(chunks);
  }
  async function objekt(req: IncomingMessage): Promise<Record<string, unknown>> {
    const b = await lesen(req);
    if (!b.length) return {};
    let v: unknown;
    try { v = JSON.parse(b.toString("utf8")); } catch { throw new Abgelehnt(400, "kein JSON"); }
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Abgelehnt(400, "kein Objekt");
    return v as Record<string, unknown>;
  }

  /**
   * Konfiguration der Graph für opencode prüfen und alles, was auf diesem Rechner etwas startet oder lädt, selbst
   * setzen: beim Claude-Abo Programm, Modul, HOME, Arbeitsverzeichnis, Umgebung; bei anderen Anbietern kein lokales Modul.
   */
  function konfiguration(key: string, v: unknown): Record<string, unknown> {
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Abgelehnt(400, "config fehlt");
    const cfg = v as Record<string, unknown>;
    const provider = cfg.provider;
    if (provider === undefined) return cfg;
    if (!provider || typeof provider !== "object" || Array.isArray(provider)) throw new Abgelehnt(400, "provider ungültig");
    const neu: Record<string, unknown> = {};
    for (const [id, p] of Object.entries(provider as Record<string, unknown>)) {
      if (!p || typeof p !== "object" || Array.isArray(p)) throw new Abgelehnt(400, "provider ungültig");
      const e = p as Record<string, unknown>;
      if (id !== CLAUDE_ABO) {
        if (e.npm !== undefined && (typeof e.npm !== "string" || !PAKET.test(e.npm))) throw new Abgelehnt(400, "anbieter-modul nicht erlaubt");
        neu[id] = e;
        continue;
      }
      const c = starter.o.claude;
      if (!c) throw new Abgelehnt(400, "Claude Code nicht eingerichtet");
      const ort = starter.pfade(key);
      const opt = (e.options && typeof e.options === "object" && !Array.isArray(e.options) ? e.options : {}) as Record<string, unknown>;
      neu[id] = { ...e, npm: o.claudeModule, options: { ...opt, claudeBin: c.command, preArgs: c.preArgs, home: ort.claude, cwd: ort.work, env: starter.claudeZusatz(ort) } };
    }
    return { ...cfg, provider: neu };
  }

  /** opencode der Person beenden: erst SIGTERM an die Gruppe, nach 3 s SIGKILL; kommt zurück, wenn es weg ist */
  async function stoppen(key: string, anlass: string) {
    const i = oc.get(key);
    if (!i) return;
    oc.delete(key);
    if (i.proc.exitCode === null && i.proc.signalCode === null) {
      starter.toeten(i.proc, "SIGTERM");
      const t = setTimeout(() => starter.toeten(i.proc, "SIGKILL"), 3000);
      await i.beendet;
      clearTimeout(t);
      // was aus der Gruppe noch übrig ist (claude-Läufe, die SIGTERM überlebt haben)
      starter.toeten(i.proc, "SIGKILL");
    }
    log("laeufer beendet", { person: key, anlass });
  }

  /** Strom aus JSON-Zeilen; hält die Verbindung mit Leerzeilen am Leben */
  function strom(res: ServerResponse) {
    res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-accel-buffering": "no" });
    res.flushHeaders();
    const leben = setInterval(() => { if (!res.writableEnded) res.write("\n"); }, 20_000);
    leben.unref();
    return {
      zeile: (v: unknown) => { if (!res.writableEnded) res.write(`${JSON.stringify(v)}\n`); },
      ende: (v?: unknown) => { clearInterval(leben); if (!res.writableEnded) res.end(v === undefined ? undefined : `${JSON.stringify(v)}\n`); },
    };
  }

  async function opencode(key: string, req: IncomingMessage, res: ServerResponse) {
    const body = await objekt(req);
    const cfg = konfiguration(key, body.config);
    // ein opencode je Person: ein laufendes zuerst beenden (die Graph startet nur neu, wenn sie das alte aufgegeben hat)
    await startend.get(key)?.catch(() => undefined);
    await stoppen(key, "neu gestartet");
    if (oc.size + startend.size >= (o.maxProcesses ?? 40)) throw new Abgelehnt(503, "ausgelastet");
    const s = strom(res);
    let weg = false;
    res.on("close", () => { weg = true; });
    const t0 = Date.now();
    const p = starter.opencode(key, cfg);
    startend.set(key, p);
    let lauf: Awaited<typeof p>;
    try {
      lauf = await p;
    } catch (e) {
      log("laeufer fehler", { person: key, grund: `Start: ${(e as Error).message}` });
      return s.ende({ fehler: "start fehlgeschlagen" });
    } finally {
      startend.delete(key);
    }
    const proc = lauf.proc;
    const i: Oc = { proc, base: lauf.base, auth: lauf.auth, beendet: new Promise<void>((r) => proc.once("exit", () => r())) };
    oc.set(key, i);
    proc.once("exit", (code, signal) => {
      if (oc.get(key) === i) { oc.delete(key); log("laeufer beendet", { person: key, anlass: `opencode beendet (Code ${code ?? signal})` }); }
      s.ende({ ende: code, signal });
    });
    log("laeufer gestartet", { person: key, pid: proc.pid, uid: (await starter.o.uids?.fuer(key, false))?.uid, ms: Date.now() - t0 });
    s.zeile({ bereit: true, pid: proc.pid });
    // Graph weg (Strom geschlossen, Graph neu gestartet): kein opencode ohne Aufsicht
    const zu = () => { if (oc.get(key) === i) void stoppen(key, "strom geschlossen"); };
    if (weg) zu(); else res.on("close", zu);
  }

  function durchgang(key: string, pfad: string, req: IncomingMessage, res: ServerResponse) {
    const i = oc.get(key);
    if (!i) throw new Abgelehnt(503, "kein opencode");
    const m = req.method ?? "GET";
    if (pfad.includes("?") || !DURCHGANG.some(([me, pa]) => me.test(m) && pa.test(pfad))) throw new Abgelehnt(403, "aufruf nicht erlaubt");
    if (Number(req.headers["content-length"] ?? 0) > maxBody) throw new Abgelehnt(413, "zu gross");
    const headers: Record<string, string> = { authorization: i.auth };
    for (const h of ["accept", "content-type", "content-length"]) if (typeof req.headers[h] === "string") headers[h] = req.headers[h] as string;
    const strom = pfad === "/event";
    const up = httpRequest(`${i.base}${pfad}`, { method: m, headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, { ...(r.headers["content-type"] ? { "content-type": r.headers["content-type"] } : {}), "cache-control": "no-store", "x-accel-buffering": "no" });
      if (strom) res.flushHeaders();
      r.pipe(res);
    });
    const timer = strom ? undefined : setTimeout(() => up.destroy(new Error("zeit")), o.callTimeoutMs ?? 21 * 60_000);
    up.on("error", () => { if (!res.headersSent) json(res, 502, { fehler: "opencode nicht erreichbar" }); else res.destroy(); });
    up.on("close", () => clearTimeout(timer));
    res.on("close", () => up.destroy());
    let n = 0;
    req.on("data", (c: Buffer) => { n += c.length; if (n > maxBody) { up.destroy(); req.destroy(); } });
    req.pipe(up);
  }

  async function claude(key: string, vorgang: "status" | "logout" | "login", res: ServerResponse) {
    if (!starter.o.claude) throw new Abgelehnt(503, "Claude Code nicht eingerichtet");
    if (vorgang === "login") {
      const alt = logins.get(key);
      if (alt) { logins.delete(key); starter.toeten(alt, "SIGKILL"); }
    }
    const s = strom(res);
    let proc: ChildProcess;
    try {
      proc = await starter.claude(key, vorgang);
    } catch (e) {
      log("laeufer fehler", { person: key, grund: `claude ${vorgang}: ${(e as Error).message}` });
      return s.ende({ fehler: "start fehlgeschlagen" });
    }
    if (vorgang === "login") {
      logins.set(key, proc);
      proc.stdin?.on("error", () => undefined);
    }
    let n = 0;
    const aus = (k: "o" | "e") => (b: Buffer) => { if ((n += b.length) <= MAX_AUSGABE) s.zeile({ [k]: b.toString("base64") }); };
    proc.stdout!.on("data", aus("o"));
    proc.stderr!.on("data", aus("e"));
    const timer = setTimeout(() => starter.toeten(proc, "SIGKILL"), vorgang === "login" ? o.loginTimeoutMs ?? 15 * 60_000 : o.quickTimeoutMs ?? 60_000);
    const fertig = (code: number | null, signal: string | null) => {
      clearTimeout(timer);
      if (logins.get(key) === proc) logins.delete(key);
      s.ende({ ende: code, signal });
    };
    // "close" statt "exit": erst wenn die Ausgabe ganz durch ist. Ist der Start gescheitert, gibt es nur "exit".
    proc.once("close", fertig);
    proc.once("exit", (code, signal) => { if (proc.pid === undefined) fertig(code, signal); });
    s.zeile({ bereit: true, pid: proc.pid });
    // Graph hört nicht mehr zu (Zeitgrenze dort, Anmeldung verworfen): beenden
    res.on("close", () => { if (proc.exitCode === null && proc.signalCode === null) starter.toeten(proc, "SIGKILL"); });
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = req.url ?? "/";
    if (req.method === "GET" && url === "/healthz") return json(res, 200, { ok: true });
    const ist = sha(typeof req.headers.authorization === "string" ? req.headers.authorization : "");
    if (!timingSafeEqual(ist, soll)) {
      log("laeufer abgelehnt", { grund: "geheimnis", von: req.socket.remoteAddress });
      throw new Abgelehnt(401, "nicht angemeldet");
    }
    const m = /^\/v1\/person\/([^/]+)\/(.*)$/.exec(url);
    if (!m || !USER_KEY.test(m[1])) throw new Abgelehnt(404, "unbekannt");
    const [, key, rest] = m;
    if (rest === "oc" || rest.startsWith("oc/")) return durchgang(key, rest.slice(2), req, res);
    if (req.method !== "POST") throw new Abgelehnt(404, "unbekannt");
    if (rest === "opencode") return opencode(key, req, res);
    if (rest === "claude/status" || rest === "claude/logout" || rest === "claude/login") {
      await lesen(req);
      return claude(key, rest.slice(7) as "status" | "logout" | "login", res);
    }
    if (rest === "claude/login/code") {
      const code = (await objekt(req)).code;
      const proc = logins.get(key);
      if (!proc || proc.exitCode !== null || proc.signalCode !== null) throw new Abgelehnt(409, "keine Anmeldung offen");
      if (typeof code !== "string" || !CODE.test(code)) throw new Abgelehnt(400, "code ungültig");
      logins.delete(key); // genau einmal
      proc.stdin!.write(`${code}\r`);
      return json(res, 204);
    }
    if (rest === "beenden") {
      await lesen(req);
      const l = logins.get(key);
      if (l) { logins.delete(key); starter.toeten(l, "SIGKILL"); }
      await stoppen(key, "beenden");
      await starter.beenden(key);
      return json(res, 204);
    }
    throw new Abgelehnt(404, "unbekannt");
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (e instanceof Abgelehnt) return json(res, e.status, { fehler: e.message });
      log("laeufer fehler", { grund: (e as Error).message });
      json(res, 500, { fehler: "fehler" });
    });
  }) as Server & { schliessen(): Promise<void> };
  // Ströme bleiben lange offen; Anfragen selbst sind klein und kommen sofort
  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;
  server.schliessen = async () => {
    for (const p of logins.values()) starter.toeten(p, "SIGKILL");
    logins.clear();
    await Promise.all([...oc.keys()].map((k) => stoppen(k, "läufer beendet")));
    for (const k of starter.personen()) await starter.beenden(k);
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return server;
}

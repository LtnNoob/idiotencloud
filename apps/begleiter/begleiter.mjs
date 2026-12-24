#!/usr/bin/env node
// IdiotenCloud-Begleiter für "Meine Sitzungen": läuft als die Person auf ihrem eigenen Rechner (Linux, Windows, macOS),
// verbindet sich von sich aus mit der IdiotenCloud Graph und setzt dort ausgewählte Claude-Code-Sitzungen fort.
// Er startet ausschliesslich das lokal installierte, unveränderte `claude` mit dem Login der Person; Claude-Zugangsdaten
// werden nie gelesen, kopiert oder übertragen. Die Graph kann: Projekte/Sitzungen auflisten, einen Verlauf lesen,
// claude mit einer Nachricht in einem bekannten Projekt starten, Freigaben beantworten, abbrechen.
// WICHTIG (Sicherheit): Das ist Fernsteuerung dieses Rechners. Die Nachricht ist freier Text, den Freigabe-Modus wählt
// die Gegenseite (aus "erlaubteModi"), und auch die Antwort auf jede Freigabe-Frage kommt über denselben Kanal. Wer die
// Graph übernimmt oder ein gültiges Benutzer-Token eines vertrauten Clients der freigeschalteten Person besitzt,
// könnte hier sonst Befehle mit den Rechten der Person ausführen lassen.
// Deshalb gilt die ENDE-ZU-ENDE-BESTÄTIGUNG (lib/vertrauen.mjs, lib/signatur.mjs): alles, was hier etwas auslöst oder
// erlaubt (Lauf starten, Freigabe beantworten, abbrechen, umbenennen, Schlüssel ändern), führt der Begleiter nur aus,
// wenn es ein Browser unterschrieben hat, dessen öffentlichen Schlüssel der Mensch an DIESEM Rechner eingetragen oder
// über einen schon vertrauten Browser freigegeben hat. Die Graph reicht Unterschriften nur durch; wer nur die Graph
// übernimmt, kann lesen (Listen, Verläufe) und stören (abweisen, trennen), aber nichts starten und nichts erlauben.
// Abschalten nur in der Konfigurationsdatei ("signaturPflicht": false). Dazu weiterhin: engere "erlaubteModi" (nur
// "default" und "plan": jedes Werkzeug fragt), "nurListe" mit "projekte" – siehe docs/FERN-SITZUNGEN.md.
//
//   node begleiter.mjs koppeln --code ABCDE-FGHIJ [--server https://graph.wolke.example] [--name rechner1]
//                              [--schluessel <öffentlicher Schlüssel des Browsers> [--schluessel-name NAME]]
//   node begleiter.mjs schluessel hinzufuegen <öffentlicher Schlüssel> [--name NAME]
//   node begleiter.mjs schluessel liste
//   node begleiter.mjs schluessel entfernen <Kennung oder Fingerabdruck>
//   node begleiter.mjs lauf          (Dienst: Verbindung halten, Aufträge ausführen)
//   node begleiter.mjs status
//   node begleiter.mjs entkoppeln    (Token lokal löschen; in der Oberfläche zusätzlich entfernen)
//   Gemeinsam: --konfig <pfad>
// Greppbar: "begleiter verbunden|offline|getrennt|abgelehnt|sitzung gestartet|sitzung beendet|freigabe|schluessel|fehler".
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { claudeUmgebung, claudeVersion, EFFORTS, findeClaude, laufArgs, offeneSitzungen, starteLauf, streamNachricht } from "./lib/claude.mjs";
import { FreigabeServer, WERKZEUG_VOLL } from "./lib/freigabe.mjs";
import { konfigPfad, ladeKonfig, schuetzeDatei, speichereKonfig } from "./lib/konfig.mjs";
import { aufgabeAusgabe, bild, BILDTYPEN, findeProjekt, listeProjekte, setzeTitel, sitzungsDatei, UUID, verlauf } from "./lib/sitzungen.mjs";
import { fingerabdruck, frageHash, schluesselKennung } from "./lib/signatur.mjs";
import { koppeln, Verbindung } from "./lib/verbindung.mjs";
import { nimmHeraus, trageEin, Vertrauen } from "./lib/vertrauen.mjs";

/** ab 1.1.0: Ende-zu-Ende-Bestätigung; der Begleiter beantwortet auch Freigabe-Antworten und Abbrüche (die Graph erkennt das an der Version) */
export const VERSION = "1.1.0";
const MODEL = /^[a-z0-9][a-z0-9.\-[\]]{0,79}$/i;
/** Sitzung gilt als "am Rechner in Benutzung", wenn ihre Datei so kurz vor dem Start geändert wurde (und nicht durch uns) */
const AKTIV_MS = 15_000;

const log = (msg, extra = {}) => console.log(`${new Date().toISOString()} ${msg}${Object.keys(extra).length ? " " + JSON.stringify(extra) : ""}`);

function argumente(argv) {
  const [befehl, ...rest] = argv;
  const o = { befehl, _: [] };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith("--")) o[a.slice(2)] = rest[i + 1] && !rest[i + 1].startsWith("--") ? rest[++i] : true;
    else o._.push(a);
  }
  return o;
}

// ---------------------------------------------------------------- Dienst

export class Begleiter {
  constructor(konfig, { pfad, fetchImpl } = {}) {
    this.k = konfig;
    this.pfad = pfad;
    this.laeufe = new Map();
    this.zuletzt = new Map(); // Sitzung -> Ende unseres letzten Laufs (ms)
    this.immer = new Map(); // Sitzung -> Set der "immer erlaubt"-Regeln (Werkzeug bzw. Bash:<genauer Befehl>)
    this.vertrauen = new Vertrauen(konfig, { pfad });
    this.freigabe = new FreigabeServer();
    this.laufDir = join(dirname(pfad ?? konfigPfad()), "laeufe");
    this.fetchImpl = fetchImpl;
  }

  async start() {
    await this.freigabe.start();
    mkdirSync(this.laufDir, { recursive: true, mode: 0o700 });
    this.v = new Verbindung({
      server: this.k.server, token: this.k.token, version: VERSION, log, fetchImpl: this.fetchImpl ?? fetch,
      onCommand: (c) => this.auftrag(c),
      onHello: (d) => {
        if (typeof d?.deviceId === "string") this.vertrauen.helloId = d.deviceId;
        this.v.report({ kind: "active", runs: [...this.laeufe.keys()] });
      },
      onRevoked: () => { this.widerrufen = true; this.stop(); },
    });
    // Läufe, die die Graph nicht (mehr) kennt (z. B. nach ihrem Neustart), werden beendet: niemand sieht ihre Fragen
    this.v.unknownRuns = (ids) => { for (const id of ids) { const l = this.laeufe.get(id); if (l) { log("begleiter sitzung abgebrochen", { runId: id, grund: "graph kennt den lauf nicht" }); this.abbrechen(l); } } };
    this.laufend = this.v.run();
    return this;
  }

  async stop() {
    for (const l of this.laeufe.values()) this.abbrechen(l);
    this.v?.stop();
    await this.freigabe.close().catch(() => undefined);
  }

  antwort(id, ok, data, error) { this.v.report({ kind: "reply", id, ok, ...(ok ? { data } : { error }) }); }
  ereignis(runId, type, data) { this.v.report({ kind: "run", runId, type, data }); }

  /**
   * Unterschrift eines Befehls prüfen (Ende-zu-Ende-Bestätigung). Abgelehntes wird protokolliert (greppbar
   * "begleiter abgelehnt" mit grund "signatur") und der Oberfläche als Fehler gemeldet; ausgeführt wird dann nichts.
   */
  async geprueft(op, c, zusatz, optionen) {
    const r = await this.vertrauen.pruefe(op, c, zusatz, optionen);
    if (r.ok) return r;
    log("begleiter abgelehnt", { grund: "signatur", code: r.code, op, ...(r.detail ?? {}) });
    if (typeof c.id === "string") this.antwort(c.id, false, undefined, r.code);
    return undefined;
  }

  async auftrag(c) {
    switch (c.op) {
      // ---- vertraute Browser: lesen ohne Unterschrift; ändern nur mit der Unterschrift eines vertrauten Browsers,
      //      auch wenn die Signaturpflicht lokal abgeschaltet ist (die Graph kann keinen eigenen Schlüssel einschmuggeln)
      case "keys": {
        this.vertrauen.frisch();
        return this.antwort(c.id, true, {
          required: this.vertrauen.pflicht, deviceId: this.vertrauen.geraet, windowSeconds: this.vertrauen.fensterMs / 1000,
          keys: this.vertrauen.liste().map((e) => ({ kid: e.kennung, name: typeof e.name === "string" ? e.name : "", addedDateTime: typeof e.seit === "string" ? e.seit : null })),
        });
      }
      case "keyAdd": {
        const ok = await this.geprueft("keyAdd", c, {}, { immer: true });
        if (!ok) return;
        try {
          const e = await this.vertrauen.hinzufuegen(c.key, c.name);
          log("begleiter schluessel hinzugefuegt", { schluessel: fingerabdruck(e.kennung), durch: fingerabdruck(ok.kid) });
          return this.antwort(c.id, true, { kid: e.kennung });
        } catch (e) { return this.antwort(c.id, false, undefined, e?.message === "tooManyKeys" ? "tooManyKeys" : "keyInvalid"); }
      }
      case "keyRemove": {
        const ok = await this.geprueft("keyRemove", c, {}, { immer: true });
        if (!ok) return;
        const e = typeof c.kid === "string" ? this.vertrauen.entfernen(c.kid) : undefined;
        if (!e) return this.antwort(c.id, false, undefined, "keyUnknown");
        log("begleiter schluessel entfernt", { schluessel: fingerabdruck(e.kennung), durch: fingerabdruck(ok.kid) });
        return this.antwort(c.id, true, { ok: true });
      }
      case "list": {
        const befehl = findeClaude(this.k);
        const projekte = listeProjekte(this.k);
        // "am Rechner offen": ein anderes claude hat die Sitzung in der Befehlszeile oder sie wurde gerade (nicht von uns) geändert
        const offen = offeneSitzungen();
        const unsere = new Set([...this.laeufe.values()].map((l) => l.sessionId));
        const jetzt = Date.now();
        for (const p of projekte) for (const s of p.sessions) {
          if (unsere.has(s.id)) continue;
          const geaendert = Date.parse(s.lastModifiedDateTime);
          const vonUns = (this.zuletzt.get(s.id) ?? 0) >= geaendert - 2000;
          if (offen.has(s.id) || (jetzt - geaendert < 60_000 && !vonUns)) s.openOnComputer = true;
        }
        return this.antwort(c.id, true, { projects: projekte, claude: { available: !!befehl, version: befehl ? claudeVersion(befehl) ?? null : null } });
      }
      case "history": {
        const p = findeProjekt(this.k, c.projectId);
        if (!p) return this.antwort(c.id, false, undefined, "projectUnknown");
        const datei = typeof c.sessionId === "string" ? sitzungsDatei(this.k, p.id, c.sessionId) : undefined;
        if (!datei) return this.antwort(c.id, false, undefined, "sessionUnknown");
        const standard = Number(this.k.verlaufMax) || 400;
        const max = Math.min(Math.max(Number(c.max) || standard, 50), 5000);
        return this.antwort(c.id, true, await verlauf(datei, max));
      }
      case "taskOutput": {
        const p = findeProjekt(this.k, c.projectId);
        if (!p) return this.antwort(c.id, false, undefined, "projectUnknown");
        const sid = typeof c.sessionId === "string" ? c.sessionId.toLowerCase() : "";
        if (!sid || !sitzungsDatei(this.k, p.id, sid)) return this.antwort(c.id, false, undefined, "sessionUnknown");
        const a = aufgabeAusgabe(sid, c.taskId);
        return a ? this.antwort(c.id, true, a) : this.antwort(c.id, false, undefined, "taskUnknown");
      }
      case "rename": {
        if (!(await this.geprueft("rename", c))) return;
        const p = findeProjekt(this.k, c.projectId);
        if (!p) return this.antwort(c.id, false, undefined, "projectUnknown");
        const sid = typeof c.sessionId === "string" ? c.sessionId.toLowerCase() : "";
        const datei = sid ? sitzungsDatei(this.k, p.id, sid) : undefined;
        if (!datei) return this.antwort(c.id, false, undefined, "sessionUnknown");
        if ([...this.laeufe.values()].some((l) => l.sessionId === sid)) return this.antwort(c.id, false, undefined, "sessionBusy");
        if (!setzeTitel(datei, sid, c.title)) return this.antwort(c.id, false, undefined, "invalid");
        log("begleiter sitzung umbenannt", { sessionId: sid });
        return this.antwort(c.id, true, { ok: true });
      }
      case "image": {
        const p = findeProjekt(this.k, c.projectId);
        if (!p) return this.antwort(c.id, false, undefined, "projectUnknown");
        const datei = typeof c.sessionId === "string" ? sitzungsDatei(this.k, p.id, c.sessionId) : undefined;
        if (!datei) return this.antwort(c.id, false, undefined, "sessionUnknown");
        const b = bild(datei, c.ref);
        // Grenze der Graph für Antworten (16 MB): Bilder bis ~11 MB
        if (!b || b.data.length > 15_000_000) return this.antwort(c.id, false, undefined, "imageUnknown");
        return this.antwort(c.id, true, b);
      }
      case "start": return this.starte(c);
      case "permission": {
        const l = this.laeufe.get(c.runId);
        const f = l?.fragen.get(c.permissionId);
        const melde = (ok, fehler) => { if (typeof c.id === "string") this.antwort(c.id, ok, ok ? { ok: true } : undefined, fehler); };
        if (!f) return melde(false, "permissionUnknown");
        // die Unterschrift gilt für GENAU diese Frage: ihre ID und der Hash dessen, was der Oberfläche gezeigt wurde
        if (!(await this.geprueft("permission", c, { frage: await frageHash(f.daten) }))) return;
        if (!["allow", "allowAlways", "deny"].includes(c.decision)) return melde(false, "invalid");
        // zwischenzeitlich erledigt (Frist, Abbruch, zweite Antwort)?
        if (l.fragen.get(c.permissionId) !== f) return melde(false, "permissionUnknown");
        l.fragen.delete(c.permissionId);
        melde(true);
        const erlaubt = c.decision === "allow" || c.decision === "allowAlways";
        // "immer erlauben": gilt für diese Sitzung, solange der Begleiter läuft (nie für Rückfragen und Pläne)
        if (c.decision === "allowAlways" && f.regel) {
          if (!this.immer.has(l.sessionId)) this.immer.set(l.sessionId, new Set());
          this.immer.get(l.sessionId).add(f.regel);
        }
        log("begleiter freigabe", { runId: l.id, entscheidung: c.decision === "allowAlways" ? "immer erlaubt" : erlaubt ? "erlaubt" : "abgelehnt" });
        const notiz = typeof c.message === "string" && c.message.trim() ? c.message.trim().slice(0, 2000) : undefined;
        if (!erlaubt) { f.resolve({ allow: false, message: notiz ? `In der IdiotenCloud abgelehnt mit Rückmeldung: ${notiz}` : "In der IdiotenCloud-Oberfläche abgelehnt." }); return; }
        const answers = antworten(c.answers);
        f.resolve(answers ? { allow: true, updatedInput: { ...f.input, answers } } : { allow: true });
        return;
      }
      case "cancel": {
        if (!(await this.geprueft("cancel", c))) return;
        const l = this.laeufe.get(c.runId);
        if (l) this.abbrechen(l);
        if (typeof c.id === "string") this.antwort(c.id, true, { ok: true });
        return;
      }
    }
  }

  async starte(c) {
    const fehler = (code) => this.antwort(c.id, false, undefined, code);
    // zuerst die Unterschrift: ohne sie wird nichts geprüft, nichts verraten und nichts gestartet
    if (!(await this.geprueft("start", c))) return;
    if (typeof c.runId !== "string" || !UUID.test(c.runId) || typeof c.text !== "string" || !c.text.trim()) return fehler("invalid");
    const modi = Array.isArray(this.k.erlaubteModi) ? this.k.erlaubteModi : ["default"];
    const mode = typeof c.permissionMode === "string" ? c.permissionMode : "default";
    if (!modi.includes(mode) || mode === "bypassPermissions") return fehler("modeNotAllowed");
    if (c.model !== undefined && c.model !== null && (typeof c.model !== "string" || !MODEL.test(c.model))) return fehler("invalid");
    if (c.effort !== undefined && c.effort !== null && !EFFORTS.has(c.effort)) return fehler("invalid");
    // Bilder (höchstens 4, nur PNG/JPEG/GIF/WebP, je höchstens ~5 MB) gehen als stream-json mit der Nachricht
    let bilder = [];
    if (c.images !== undefined && c.images !== null) {
      if (!Array.isArray(c.images) || c.images.length > 4) return fehler("invalid");
      for (const b of c.images) {
        if (!b || !BILDTYPEN.has(b.mediaType) || typeof b.data !== "string" || b.data.length > 7_000_000 || !/^[A-Za-z0-9+/]+=*$/.test(b.data)) return fehler("invalid");
      }
      bilder = c.images.map((b) => ({ mediaType: b.mediaType, data: b.data }));
    }
    if (this.laeufe.size >= (Number(this.k.maxLaeufe) || 4)) return fehler("tooManyRuns");
    const befehl = findeClaude(this.k);
    if (!befehl) return fehler("claudeMissing");
    const p = findeProjekt(this.k, c.projectId);
    if (!p) return fehler("projectUnknown");
    let sessionId;
    const neu = !c.sessionId;
    if (neu) sessionId = randomUUID();
    else {
      if (typeof c.sessionId !== "string" || !UUID.test(c.sessionId)) return fehler("sessionUnknown");
      sessionId = c.sessionId.toLowerCase();
      const datei = sitzungsDatei(this.k, p.id, sessionId);
      if (!datei) return fehler("sessionUnknown");
      if ([...this.laeufe.values()].some((l) => l.sessionId === sessionId)) return fehler("sessionBusy");
      const geaendert = statSync(datei).mtimeMs;
      const unser = this.zuletzt.get(sessionId) ?? 0;
      if (Date.now() - geaendert < AKTIV_MS && geaendert > unser + 2000) return fehler("sessionActive");
    }
    const id = c.runId;
    const l = { id, sessionId, fragen: new Map(), handle: undefined, mcpDatei: join(this.laufDir, `${id}.json`) };
    const frist = (Number(this.k.freigabeMinuten) || 30) * 60_000;
    const mcp = this.freigabe.anmelden(id, (tool, input, toolUseId) => new Promise((resolve) => {
      const regel = freigabeRegel(tool, input);
      if (regel && this.immer.get(sessionId)?.has(regel)) {
        log("begleiter freigabe", { runId: id, entscheidung: "automatisch (immer erlaubt)" });
        resolve({ allow: true });
        return;
      }
      const pid = `p-${randomBytes(16).toString("base64url")}`;
      const timer = setTimeout(() => {
        if (!l.fragen.delete(pid)) return;
        this.ereignis(id, "permissionClosed", { id: pid, reason: "timeout" });
        resolve({ allow: false, message: "Keine Antwort auf die Freigabe-Frage (Frist abgelaufen)." });
      }, frist);
      // daten = genau das, was die Oberfläche zeigt; die Antwort muss den Hash davon mit unterschreiben (frageHash)
      const daten = { id: pid, tool: tool.slice(0, 200), input: eingabe(input), toolUseId: toolUseId ?? null, rule: regel ?? null, ...extras(tool, input) };
      l.fragen.set(pid, { input, regel, daten, resolve: (d) => { clearTimeout(timer); resolve(d); } });
      this.ereignis(id, "permission", daten);
    }));
    writeFileSync(l.mcpDatei, JSON.stringify(mcp), { mode: 0o600 });
    this.laeufe.set(id, l);
    const args = laufArgs({ sessionId, neu, mode, model: c.model || undefined, effort: c.effort || undefined, mcpDatei: l.mcpDatei, werkzeug: WERKZEUG_VOLL, streamIn: bilder.length > 0 });
    l.handle = starteLauf({
      befehl, cwd: p.path, args, text: c.text, stdin: bilder.length ? streamNachricht(c.text, bilder, sessionId) : undefined, env: claudeUmgebung(),
      onEvent: (t, d) => this.ereignis(id, t, d),
      onEnd: ({ reason, exitCode, stderr }) => {
        for (const f of l.fragen.values()) f.resolve({ allow: false, message: "Lauf beendet." });
        l.fragen.clear();
        this.freigabe.abmelden(id);
        rmSync(l.mcpDatei, { force: true });
        this.laeufe.delete(id);
        this.zuletzt.set(sessionId, Date.now());
        if (reason === "error") this.ereignis(id, "error", { code: exitCode === null ? "spawn" : "claude", message: stderr || `claude endete mit Code ${exitCode}` });
        this.ereignis(id, "end", { reason, exitCode });
        log("begleiter sitzung beendet", { runId: id, grund: reason, code: exitCode });
      },
    });
    log("begleiter sitzung gestartet", { runId: id, neu, modus: mode, ...(c.effort ? { tiefe: c.effort } : {}), ...(bilder.length ? { bilder: bilder.length } : {}) });
    this.antwort(c.id, true, { sessionId });
  }

  abbrechen(l) {
    for (const [pid, f] of l.fragen) { f.resolve({ allow: false, message: "Abgebrochen." }); this.ereignis(l.id, "permissionClosed", { id: pid, reason: "cancelled" }); }
    l.fragen.clear();
    l.handle?.cancel();
  }
}

const eingabe = (input) => {
  const out = {};
  let n = 0;
  for (const [k, v] of Object.entries(input ?? {})) {
    let s = typeof v === "string" ? v : JSON.stringify(v);
    if (s === undefined) continue;
    if (s.length > 4000) s = `${s.slice(0, 4000)}…`;
    out[k] = s;
    if ((n += s.length) > 8000) break;
  }
  return out;
};

/** Werkzeuge, die nie "immer erlaubt" werden: Rückfragen und Pläne brauchen jedes Mal eine Antwort. */
const NIE_IMMER = new Set(["AskUserQuestion", "ExitPlanMode"]);

/**
 * Zeichen, mit denen eine Shell aus einem Befehl mehrere macht oder etwas anderes ausführt als das erste Wort:
 * Verkettung (; & |), Umleitung (< >), Ersetzung ($ ( ) `), Blöcke ({ }) und Zeilenumbrüche.
 */
const ZUSAMMENGESETZT = /[;&|<>$()`{}\r\n]/;

/** längster Befehl, den "immer erlauben" sich merkt */
const REGEL_MAX = 2000;

/**
 * Regel für "immer erlauben" in dieser Sitzung.
 * Bash/PowerShell: der GENAUE Befehl (ganze Zeichenkette, Gross/klein und Leerzeichen wie geschrieben) – nur ein exakt
 * gleicher Befehl läuft später ohne Frage. Die frühere Regel je Programm (`Bash:git`) erlaubte über die Argumente
 * beliebigen Code (`git -c core.sshCommand=…`, `node -e`, `npm run`, `python -c`, `powershell -c`).
 * Weiterhin nur für EINFACHE Befehle: enthält der Befehl eines der Zeichen aus ZUSAMMENGESETZT, gibt es keine Regel –
 * solche Befehle fragen jedes Mal nach und "immer erlauben" legt für sie nichts an.
 * Andere Werkzeuge (Edit, Write, Read …): je Werkzeugname.
 */
export function freigabeRegel(tool, input) {
  if (!tool || NIE_IMMER.has(tool)) return undefined;
  if (tool === "Bash" || tool === "PowerShell") {
    const cmd = typeof input?.command === "string" ? input.command.trim() : "";
    if (!cmd || cmd.length > REGEL_MAX || ZUSAMMENGESETZT.test(cmd)) return undefined;
    return `${tool}:${cmd}`;
  }
  return tool.slice(0, 200);
}

/** Zusätze für die Oberfläche: Rückfragen strukturiert, Pläne ungekürzt (bis 60 000 Zeichen). */
export function extras(tool, input) {
  if (tool === "AskUserQuestion" && Array.isArray(input?.questions)) {
    const s = (v, n) => (typeof v === "string" ? v.slice(0, n) : "");
    const questions = input.questions.slice(0, 8).map((q) => ({
      question: s(q?.question, 2000),
      header: s(q?.header, 60),
      multiSelect: q?.multiSelect === true,
      options: Array.isArray(q?.options) ? q.options.slice(0, 8).map((o) => ({ label: s(o?.label, 200), description: s(o?.description, 1000) })) : [],
    })).filter((q) => q.question);
    return questions.length ? { questions } : {};
  }
  if (tool === "ExitPlanMode" && typeof input?.plan === "string") return { plan: input.plan.slice(0, 60_000) };
  return {};
}

/** Antworten der Oberfläche auf eine Rückfrage: { Fragetext: "Antwort" } (Mehrfachauswahl mit Komma), streng geprüft. */
export function antworten(a) {
  if (!a || typeof a !== "object" || Array.isArray(a)) return undefined;
  const out = {};
  let n = 0;
  for (const [k, v] of Object.entries(a)) {
    if (typeof k !== "string" || typeof v !== "string" || !k || k.length > 2000 || v.length > 4000) continue;
    out[k] = v;
    if (++n >= 8) break;
  }
  return n ? out : undefined;
}

// ---------------------------------------------------------------- Befehlszeile

/** Server-Adresse: nur https; http ausschliesslich zum eigenen Rechner (Entwicklung, Tests). */
export const serverErlaubt = (server) =>
  typeof server === "string" && (/^https:\/\/[^/\s@]/.test(server) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(server));

/** Schlüssel von der Befehlszeile prüfen, mit verständlicher Meldung */
async function schluesselPruefen(schluessel) {
  try { await schluesselKennung(schluessel); } catch {
    throw new Error("das ist kein Schlüssel aus der Oberfläche (erwartet: 87 Zeichen aus A–Z, a–z, 0–9, - und _; vollständig kopieren)");
  }
}

async function main() {
  const a = argumente(process.argv.slice(2));
  const pfad = konfigPfad(typeof a.konfig === "string" ? a.konfig : undefined);
  const k = ladeKonfig(pfad);
  switch (a.befehl) {
    case "koppeln": {
      if (typeof a.code !== "string") throw new Error("--code fehlt (in der Oberfläche unter Meine Sitzungen › Rechner koppeln erzeugen)");
      const server = typeof a.server === "string" ? a.server : k.server;
      if (!serverErlaubt(server)) throw new Error("Server muss https sein");
      const name = typeof a.name === "string" ? a.name : k.name || hostname();
      // Schlüssel des Browsers VOR dem Koppeln prüfen (ein Tippfehler soll keinen Code verbrauchen)
      if (a.schluessel === true) throw new Error("--schluessel ohne Wert");
      const mit = typeof a.schluessel === "string" ? a.schluessel : undefined;
      if (mit) await schluesselPruefen(mit);
      const r = await koppeln({ server, code: a.code, name, platform: process.platform, version: VERSION });
      speichereKonfig(pfad, { ...k, server, name, geraetId: r.deviceId, token: r.token });
      console.log(`Gekoppelt als "${r.displayName}" (Gerät ${r.deviceId}). Konfiguration: ${pfad}`);
      if (mit) {
        const { eintrag } = await trageEin(pfad, mit, typeof a["schluessel-name"] === "string" ? a["schluessel-name"] : undefined);
        console.log(`Browser "${eintrag.name}" ist bestätigt. Fingerabdruck ${fingerabdruck(eintrag.kennung)} – er muss in der Oberfläche genauso stehen.`);
      } else if (k.signaturPflicht !== false && !(Array.isArray(k.schluessel) && k.schluessel.length)) {
        console.log("Noch kein Browser bestätigt. Dieser Rechner nimmt Befehle erst an nach:\n  node begleiter.mjs schluessel hinzufuegen <Schlüssel aus der Oberfläche>");
      }
      return;
    }
    case "schluessel": {
      const [was, wert] = a._;
      if (was === "hinzufuegen" || was === "hinzufügen") {
        if (!wert) throw new Error("Schlüssel fehlt: node begleiter.mjs schluessel hinzufuegen <Schlüssel aus der Oberfläche> [--name NAME]");
        await schluesselPruefen(wert);
        const { eintrag, neu } = await trageEin(pfad, wert, typeof a.name === "string" ? a.name : undefined);
        console.log(`${neu ? "Bestätigt" : "War schon bestätigt"}: "${eintrag.name}", Fingerabdruck ${fingerabdruck(eintrag.kennung)} – er muss in der Oberfläche genauso stehen. Ein laufender Begleiter übernimmt das ohne Neustart.`);
        return;
      }
      if (was === "liste" || was === undefined) {
        const liste = Array.isArray(k.schluessel) ? k.schluessel : [];
        console.log(k.signaturPflicht === false ? "ACHTUNG: signaturPflicht ist aus – dieser Rechner nimmt Befehle ohne Unterschrift an." : "Signaturpflicht: an");
        if (!liste.length) console.log("Kein Browser bestätigt.");
        for (const e of liste) console.log(`${fingerabdruck(e.kennung)}  ${e.name ?? ""}  (seit ${e.seit ?? "?"})  Kennung ${e.kennung}`);
        return;
      }
      if (was === "entfernen") {
        const e = wert ? nimmHeraus(pfad, wert) : undefined;
        if (!e) throw new Error("kein (eindeutiger) Schlüssel zu dieser Kennung – siehe: node begleiter.mjs schluessel liste");
        console.log(`Entfernt: "${e.name}", Fingerabdruck ${fingerabdruck(e.kennung)}.`);
        return;
      }
      throw new Error("Aufruf: schluessel hinzufuegen <Schlüssel> [--name NAME] | schluessel liste | schluessel entfernen <Kennung oder Fingerabdruck>");
    }
    case "entkoppeln":
      speichereKonfig(pfad, { ...k, geraetId: null, token: null });
      console.log("Token gelöscht. Entferne das Gerät zusätzlich in der Oberfläche (Meine Sitzungen › Rechner).");
      return;
    case "status": {
      const b = findeClaude(k);
      console.log(JSON.stringify({ konfig: pfad, server: k.server, gekoppelt: !!k.token, geraetId: k.geraetId, signaturPflicht: k.signaturPflicht !== false, bestaetigteBrowser: (Array.isArray(k.schluessel) ? k.schluessel : []).map((e) => `${fingerabdruck(e.kennung)} ${e.name ?? ""}`.trim()), claude: b ? { befehl: [b.cmd, ...b.preArgs].join(" "), version: claudeVersion(b) ?? null } : null, projekte: listeProjekte(k).length }, null, 2));
      return;
    }
    case "lauf": {
      if (!k.token) throw new Error(`nicht gekoppelt (${pfad}); zuerst: node begleiter.mjs koppeln --code …`);
      // wie beim Koppeln: das Geräte-Token und die Aufträge gehen nie unverschlüsselt über das Netz (auch nicht nach
      // einer von Hand geänderten Konfiguration)
      if (!serverErlaubt(k.server)) throw new Error("Server muss https sein");
      schuetzeDatei(pfad);
      if (k.signaturPflicht === false) console.error("begleiter warnung: signaturPflicht ist aus – Befehle werden ohne Unterschrift eines bestätigten Browsers angenommen");
      else if (!(Array.isArray(k.schluessel) && k.schluessel.length)) console.error("begleiter warnung: kein Browser bestätigt – Befehle werden abgelehnt, bis ein Schlüssel eingetragen ist (node begleiter.mjs schluessel hinzufuegen <Schlüssel aus der Oberfläche>)");
      const b = await new Begleiter(k, { pfad }).start();
      const ende = async () => { await b.stop(); process.exit(0); };
      process.on("SIGINT", ende);
      process.on("SIGTERM", ende);
      await b.laufend;
      if (b.widerrufen) {
        console.error("begleiter getrennt: das Gerät ist nicht mehr berechtigt (entfernt oder nicht freigeschaltet). Neu koppeln.");
        process.exit(3);
      }
      return;
    }
    default:
      console.log("Aufruf: node begleiter.mjs koppeln --code CODE [--server URL] [--name NAME] [--schluessel SCHLÜSSEL] | schluessel hinzufuegen SCHLÜSSEL [--name NAME] | schluessel liste | schluessel entfernen KENNUNG | lauf | status | entkoppeln  [--konfig PFAD]");
      process.exit(a.befehl ? 2 : 0);
  }
}

const direkt = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop());
if (direkt) main().catch((e) => { console.error(`begleiter fehler: ${e.message}`); process.exit(1); });

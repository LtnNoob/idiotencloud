// Sitzungen von Claude Code auf diesem Rechner: <claude-Ordner>/projects/<kodierter Projektpfad>/<Sitzungs-ID>.jsonl
// (je Zeile ein JSON-Objekt; Felder geprüft an Claude Code 2.1.x: type user|assistant|custom-title|ai-title|summary|
// last-prompt|…, cwd, sessionId, timestamp, isSidechain, isMeta, isCompactSummary, message{id,role,content}).
// Gelesen wird ausschliesslich unter projects/ – nie .credentials.json oder andere Dateien des Claude-Ordners.
// Für die Liste nur Metadaten (Titel, erste Nutzerzeile, Ordner, Zeit); den Verlauf erst auf Anforderung.
// Die Dateien wachsen nur hinten: der Zwischenspeicher liest beim nächsten Mal ab der letzten Stelle weiter.
import { appendFileSync, createReadStream, existsSync, openSync, readSync, closeSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { claudeDir } from "./konfig.mjs";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const PROJEKT = /^[A-Za-z0-9._-]{1,255}$/;
const GROSS = 256 * 1024;

/** Projektordner-Name wie Claude Code ihn bildet (jedes Zeichen ausser Buchstaben/Ziffern wird "-"). */
export const kodiere = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, "-");

const projekteDir = (k) => join(claudeDir(k), "projects");

/** Text einer Nutzer-Nachricht (ohne Werkzeug-Ergebnisse und eingeschobene Systemteile). */
export function nutzerText(content) {
  const teile = typeof content === "string" ? [content] : Array.isArray(content) ? content.filter((p) => p?.type === "text").map((p) => String(p.text ?? "")) : [];
  return teile.filter((t) => !/^\s*<(system-reminder|local-command|command-|user-memory|bash-|task-notification)/.test(t)).join("\n").trim();
}

const kurz = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

// ---------------------------------------------------------------- Metadaten mit Weiterlesen

const cache = new Map();

function leseAb(pfad, start, ende) {
  const fd = openSync(pfad, "r");
  try {
    const len = ende - start;
    const buf = Buffer.alloc(Math.min(len, 64 * 1024 * 1024));
    const n = readSync(fd, buf, 0, buf.length, start);
    return buf.subarray(0, n);
  } finally { closeSync(fd); }
}

function verarbeiteZeile(z, m) {
  if (!z) return;
  const klein = z.length < GROSS;
  if (klein && /"type":"(custom-title|ai-title|summary|last-prompt)"/.test(z)) {
    try {
      const o = JSON.parse(z);
      if (o.type === "custom-title" && o.customTitle) m.customTitle = String(o.customTitle);
      else if (o.type === "ai-title" && o.aiTitle) m.aiTitle = String(o.aiTitle);
      else if (o.type === "summary" && o.summary) m.summary = String(o.summary);
      else if (o.type === "last-prompt" && o.lastPrompt) m.lastPrompt = String(o.lastPrompt);
    } catch { /* unvollständige Zeile */ }
    return;
  }
  if ((!m.cwd || !m.firstPrompt) && klein && /"type":"user"/.test(z)) {
    try {
      const o = JSON.parse(z);
      if (o.type !== "user" || o.isSidechain) return;
      if (!m.cwd && typeof o.cwd === "string") m.cwd = o.cwd;
      if (!m.gitBranch && typeof o.gitBranch === "string") m.gitBranch = o.gitBranch;
      if (!m.firstPrompt && !o.isMeta && !o.isCompactSummary) {
        const t = nutzerText(o.message?.content);
        if (t) m.firstPrompt = kurz(t.replace(/\s+/g, " "), 200);
      }
    } catch { /* */ }
  } else if (!m.cwd && klein && /"cwd":"/.test(z)) {
    try { const o = JSON.parse(z); if (typeof o.cwd === "string" && !o.isSidechain) m.cwd = o.cwd; } catch { /* */ }
  }
}

/** Metadaten einer Sitzungsdatei (mit Weiterlesen ab der letzten Stelle). */
export function sitzungsMeta(pfad, st = statSync(pfad)) {
  let c = cache.get(pfad);
  if (!c || st.size < c.offset) c = { offset: 0, meta: {} };
  if (st.size > c.offset) {
    let pos = c.offset;
    while (pos < st.size) {
      const buf = leseAb(pfad, pos, st.size);
      if (!buf.length) break;
      const nl = buf.lastIndexOf(0x0a);
      if (nl < 0) {
        // eine einzige riesige Zeile ohne Ende: überspringen, sobald sie fertig geschrieben ist
        if (buf.length >= 64 * 1024 * 1024) pos += buf.length;
        break;
      }
      for (const z of buf.subarray(0, nl).toString("utf8").split("\n")) verarbeiteZeile(z, c.meta);
      pos += nl + 1;
    }
    c.offset = pos;
  }
  c.size = st.size;
  c.mtimeMs = st.mtimeMs;
  cache.set(pfad, c);
  if (cache.size > 5000) cache.delete(cache.keys().next().value);
  return c.meta;
}

const titelVon = (m) => m.customTitle || m.aiTitle || m.summary || m.firstPrompt || "";

/** Projekte mit ihren Sitzungen (neueste zuerst); nur Metadaten. */
export function listeProjekte(k) {
  const wurzel = projekteDir(k);
  const erlaubt = erlaubteOrdner(k);
  const projekte = new Map();
  let namen = [];
  try { namen = readdirSync(wurzel, { withFileTypes: true }).filter((d) => d.isDirectory() && PROJEKT.test(d.name)).map((d) => d.name); } catch { /* noch keine Sitzungen */ }
  for (const id of namen) {
    const dir = join(wurzel, id);
    const sitzungen = [];
    let cwd;
    let dateien = [];
    try { dateien = readdirSync(dir).filter((f) => f.endsWith(".jsonl") && UUID.test(f.slice(0, -6))); } catch { continue; }
    for (const f of dateien) {
      const p = join(dir, f);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (!st.isFile()) continue;
      const m = sitzungsMeta(p, st);
      if (!m.cwd && !m.firstPrompt && !m.customTitle && !m.aiTitle) continue; // leere Hülle (z. B. nur Warteschlange)
      if (m.cwd && !cwd) cwd = m.cwd;
      sitzungen.push({ id: f.slice(0, -6).toLowerCase(), title: kurz(titelVon(m), 200), firstPrompt: m.firstPrompt ?? null, gitBranch: m.gitBranch ?? null, lastModifiedDateTime: new Date(st.mtimeMs).toISOString(), sizeBytes: st.size, _cwd: m.cwd });
    }
    sitzungen.sort((a, b) => b.lastModifiedDateTime.localeCompare(a.lastModifiedDateTime));
    // Ordner aus der neuesten Sitzung mit cwd
    cwd = sitzungen.find((s) => s._cwd)?._cwd ?? cwd;
    for (const s of sitzungen) delete s._cwd;
    if (!cwd) continue;
    if (!ordnerErlaubt(k, erlaubt, cwd)) continue;
    projekte.set(id, { id, name: basename(cwd) || cwd, path: cwd, sessions: sitzungen, lastModifiedDateTime: sitzungen[0]?.lastModifiedDateTime ?? null });
  }
  // Ordner aus der Konfiguration ohne bisherige Sitzungen
  for (const cwd of erlaubt) {
    const id = kodiere(cwd);
    if (!projekte.has(id) && existsSync(cwd)) projekte.set(id, { id, name: basename(cwd) || cwd, path: cwd, sessions: [], lastModifiedDateTime: null });
  }
  return [...projekte.values()].sort((a, b) => String(b.lastModifiedDateTime ?? "").localeCompare(String(a.lastModifiedDateTime ?? "")));
}

const erlaubteOrdner = (k) => (Array.isArray(k.projekte) ? k.projekte : []).filter((p) => typeof p === "string" && p).map((p) => resolve(p));

function ordnerErlaubt(k, erlaubt, cwd) {
  if (!k.nurListe) return true;
  const r = resolve(cwd);
  return erlaubt.includes(r);
}

/** Projekt zum Kennzeichen; nur aus der eigenen Liste (bekannte Projekte bzw. Konfiguration). */
export function findeProjekt(k, id) {
  if (typeof id !== "string" || !PROJEKT.test(id)) return undefined;
  const p = listeProjekte(k).find((x) => x.id === id);
  if (!p) return undefined;
  try { if (!statSync(p.path).isDirectory()) return undefined; } catch { return undefined; }
  return p;
}

/** Pfad der Sitzungsdatei, nur wenn sie zum Projekt gehört. */
export function sitzungsDatei(k, projektId, sessionId) {
  if (!PROJEKT.test(projektId) || !UUID.test(sessionId)) return undefined;
  const p = join(projekteDir(k), projektId, `${sessionId.toLowerCase()}.jsonl`);
  return existsSync(p) ? p : undefined;
}

// ---------------------------------------------------------------- Verlauf

const MAX_TEXT = 20_000;
/** Werkzeug-Eingaben: genug für lesbare Dateiänderungen (Edit/Write) im Verlauf */
const MAX_TOOL = 12_000;
const MAX_OUT = 6_000;
/** Bildtypen, die die Oberfläche zeigen darf */
export const BILDTYPEN = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/** Verweis auf ein Bild: <Byte-Stelle der Zeile>-<Teil>[-<Unterteil>] */
export const BILD_REF = /^(\d{1,13})-(\d{1,3})(?:-(\d{1,3}))?$/;

/**
 * Meldung einer Hintergrundaufgabe (Claude Code schreibt sie als Nutzer-Nachricht):
 * <task-notification><task-id>…</task-id><tool-use-id>…</tool-use-id><output-file>…</output-file><status>…</status><summary>…</summary>
 */
export function aufgabeMeldung(text) {
  if (typeof text !== "string" || !text.includes("<task-notification>")) return undefined;
  const feld = (n) => new RegExp(`<${n}>([\\s\\S]*?)</${n}>`).exec(text)?.[1]?.trim();
  const taskId = feld("task-id");
  if (!taskId || !/^[A-Za-z0-9_-]{3,60}$/.test(taskId)) return undefined;
  const status = feld("status") ?? "completed";
  return { taskId, toolUseId: feld("tool-use-id") ?? null, status: /^[a-z_]{2,20}$/.test(status) ? status : "completed", summary: (feld("summary") ?? "").slice(0, 500) };
}

/** Kennung einer gestarteten Hintergrundaufgabe aus dem Werkzeug-Ergebnis */
export function hintergrundId(toolUseResult, content) {
  const id = toolUseResult && typeof toolUseResult === "object" ? toolUseResult.backgroundTaskId ?? toolUseResult.agentId : undefined;
  if (typeof id === "string" && /^[A-Za-z0-9_-]{3,60}$/.test(id)) return id;
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((p) => (p?.type === "text" ? String(p.text ?? "") : "")).join("\n") : "";
  return /running in background with ID: ([A-Za-z0-9_-]{3,60})/.exec(text)?.[1] ?? /agentId: ([A-Za-z0-9_-]{3,60})/.exec(text)?.[1];
}

/** Text einer Nutzer-Nachricht ohne Filter (für Meldungen) */
const rohText = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.filter((p) => p?.type === "text").map((p) => String(p.text ?? "")).join("\n") : "");

const bildTeil = (p) => (p?.type === "image" && p.source?.type === "base64" && BILDTYPEN.has(p.source.media_type) ? p.source.media_type : undefined);

/** Werkzeug-Eingabe kurz und lesbar (Befehl, Datei …), höchstens MAX_TOOL Zeichen. */
export function eingabeKurz(input) {
  if (!input || typeof input !== "object") return {};
  const out = {};
  let n = 0;
  for (const [k, v] of Object.entries(input)) {
    let s = typeof v === "string" ? v : JSON.stringify(v);
    if (s === undefined) continue;
    s = kurz(s, Math.max(200, MAX_TOOL - n));
    out[k] = s;
    n += s.length;
    if (n >= MAX_TOOL) break;
  }
  return out;
}

/** Werkzeug-Ergebnis als Text (gekürzt). */
export function ergebnisText(content) {
  if (typeof content === "string") return kurz(content, MAX_OUT);
  if (Array.isArray(content)) return kurz(content.map((p) => (p?.type === "text" ? String(p.text ?? "") : "")).filter(Boolean).join("\n"), MAX_OUT);
  return "";
}

/** Verlauf einer Sitzung: die neuesten `max` Nachrichten, Werkzeug-Schritte mit Ergebnis, Bilder als Verweis. */
export async function verlauf(pfad, max = 400) {
  const msgs = [];
  const tools = new Map();
  let dropped = 0;
  let lastAssistant;
  let pos = 0;
  let context = null;
  const rl = createInterface({ input: createReadStream(pfad, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const z of rl) {
    const off = pos;
    pos += Buffer.byteLength(z, "utf8") + 1;
    if (!z || !/"type":"(user|assistant)"/.test(z)) continue;
    let o;
    try { o = JSON.parse(z); } catch { continue; }
    if ((o.type !== "user" && o.type !== "assistant") || o.isSidechain || o.isMeta) continue;
    const c = o.message?.content;
    if (o.type === "user") {
      if (Array.isArray(c)) {
        c.forEach((p, ci) => {
          if (p?.type !== "tool_result") return;
          const t = tools.get(p.tool_use_id);
          if (!t) return;
          t.output = ergebnisText(p.content);
          t.ok = !p.is_error;
          const bg = !p.is_error ? hintergrundId(o.toolUseResult, p.content) : undefined;
          if (bg) t.background = { taskId: bg, status: "running", summary: "" };
          const bilder = Array.isArray(p.content) ? p.content.map((q, qi) => (bildTeil(q) ? { ref: `${off}-${ci}-${qi}`, mediaType: bildTeil(q) } : undefined)).filter(Boolean).slice(0, 8) : [];
          if (bilder.length) t.images = bilder;
        });
      }
      if (o.isCompactSummary) continue;
      // Meldung einer Hintergrundaufgabe: Status am Werkzeug-Schritt und als eigene Zeile im Verlauf
      const meldung = aufgabeMeldung(rohText(c));
      if (meldung) {
        const t = meldung.toolUseId ? tools.get(meldung.toolUseId) : [...tools.values()].find((x) => x.background?.taskId === meldung.taskId);
        if (t) t.background = { taskId: meldung.taskId, status: meldung.status, summary: meldung.summary };
        msgs.push({ role: "assistant", time: o.timestamp ?? null, parts: [{ type: "task", ...meldung }] });
        lastAssistant = undefined;
        continue;
      }
      const text = nutzerText(c);
      const bilder = Array.isArray(c) ? c.map((p, i) => (bildTeil(p) ? { type: "image", ref: `${off}-${i}`, mediaType: bildTeil(p) } : undefined)).filter(Boolean).slice(0, 8) : [];
      if (!text && !bilder.length) continue;
      msgs.push({ role: "user", time: o.timestamp ?? null, parts: [...(text ? [{ type: "text", text: kurz(text, MAX_TEXT) }] : []), ...bilder] });
      lastAssistant = undefined;
    } else {
      const u = o.message?.usage;
      if (u && typeof u === "object") {
        const n = (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0);
        if (n) context = { tokens: n, model: typeof o.message.model === "string" ? o.message.model.slice(0, 80) : null };
      }
      const mid = o.message?.id ?? o.uuid;
      let m = lastAssistant && lastAssistant._id === mid ? lastAssistant : undefined;
      if (!m) { m = { role: "assistant", time: o.timestamp ?? null, parts: [], _id: mid }; msgs.push(m); lastAssistant = m; }
      for (const p of Array.isArray(c) ? c : []) {
        if (p?.type === "text" && p.text) m.parts.push({ type: "text", text: kurz(String(p.text), MAX_TEXT) });
        else if (p?.type === "tool_use") {
          const t = { type: "tool", id: String(p.id ?? ""), name: String(p.name ?? ""), input: eingabeKurz(p.input) };
          m.parts.push(t);
          tools.set(t.id, t);
        }
      }
    }
    while (msgs.length > max) {
      const x = msgs.shift();
      dropped++;
      for (const p of x.parts) if (p.type === "tool") tools.delete(p.id);
    }
  }
  for (const m of msgs) delete m._id;
  return { messages: msgs.filter((m) => m.parts.length), truncated: dropped > 0, context };
}

/**
 * Ausgabe einer Hintergrundaufgabe (Zwischenstand): Claude Code schreibt sie nach
 * <tmp>/claude/<…>/<Sitzungs-ID>/tasks/<Aufgabe>.output. Nur genau dieser Ort, nur das Ende (64 KB).
 */
export function aufgabeAusgabe(sessionId, taskId, max = 64 * 1024) {
  if (!UUID.test(sessionId) || typeof taskId !== "string" || !/^[A-Za-z0-9_-]{3,60}$/.test(taskId)) return undefined;
  const wurzel = join(tmpdir(), "claude");
  let dirs = [];
  try { dirs = readdirSync(wurzel, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return undefined; }
  for (const d of dirs) {
    const p = join(wurzel, d, sessionId.toLowerCase(), "tasks", `${taskId}.output`);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (!st.isFile()) continue;
    const start = Math.max(0, st.size - max);
    const buf = st.size ? leseAb(p, start, st.size) : Buffer.alloc(0);
    return { text: buf.toString("utf8"), size: st.size, truncated: start > 0, lastModifiedDateTime: new Date(st.mtimeMs).toISOString() };
  }
  return undefined;
}

/** Eigener Titel (wie /rename in Claude Code: Zeile "custom-title" anhängen). Steuerzeichen werden entfernt. */
export function setzeTitel(pfad, sessionId, titel) {
  const t = String(titel ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200);
  if (!t) return false;
  appendFileSync(pfad, JSON.stringify({ type: "custom-title", customTitle: t, sessionId }) + "\n", "utf8");
  return true;
}

/**
 * Ein Bild aus der Sitzungsdatei: Zeile ab Byte-Stelle lesen (höchstens 48 MB), Teil heraussuchen.
 * Nur Bilder in Nutzer-Nachrichten oder Werkzeug-Ergebnissen, nur erlaubte Typen; sonst undefined.
 */
export function bild(pfad, ref) {
  const m = typeof ref === "string" ? BILD_REF.exec(ref) : null;
  if (!m) return undefined;
  const off = Number(m[1]), i = Number(m[2]), j = m[3] === undefined ? undefined : Number(m[3]);
  let size;
  try { size = statSync(pfad).size; } catch { return undefined; }
  if (!Number.isSafeInteger(off) || off >= size) return undefined;
  const fd = openSync(pfad, "r");
  const teile = [];
  try {
    let pos = off, gesamt = 0;
    for (;;) {
      const buf = Buffer.alloc(1024 * 1024);
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      const nl = buf.subarray(0, n).indexOf(0x0a);
      teile.push(buf.subarray(0, nl >= 0 ? nl : n));
      gesamt += nl >= 0 ? nl : n;
      if (nl >= 0 || gesamt > 48 * 1024 * 1024) break;
      pos += n;
    }
  } finally { closeSync(fd); }
  let o;
  try { o = JSON.parse(Buffer.concat(teile).toString("utf8")); } catch { return undefined; }
  if (o?.type !== "user" || o.isSidechain || !Array.isArray(o.message?.content)) return undefined;
  let p = o.message.content[i];
  if (j !== undefined) p = p?.type === "tool_result" && Array.isArray(p.content) ? p.content[j] : undefined;
  const typ = bildTeil(p);
  if (!typ || typeof p.source.data !== "string") return undefined;
  return { mediaType: typ, data: p.source.data };
}

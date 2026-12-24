// Das lokal installierte, unveränderte `claude` starten – mit dem Login der Person auf diesem Rechner.
// Geprüfte Schalter (Claude Code 2.1.39, `claude --help` und Programmtext; Doku code.claude.com/docs/en/cli-reference):
//   -p/--print, --output-format stream-json, --verbose, --include-partial-messages ("only works with --print and
//   --output-format=stream-json"), --resume <id>, --session-id <uuid>, --permission-mode <default|acceptEdits|plan>,
//   --mcp-config <datei>, --permission-prompt-tool <mcp__server__werkzeug> (versteckt, "only works with --print").
// Die Nachricht geht über stdin (Textmodus), nie über die Befehlszeile; es wird nie eine Shell benutzt.
// Kein --dangerously-skip-permissions, kein bypassPermissions: was Claude Code bestätigen lässt, fragt der Begleiter
// über das Freigabe-Werkzeug (freigabe.mjs) in der Oberfläche nach.
import { spawn, spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { aufgabeMeldung, eingabeKurz, ergebnisText, hintergrundId } from "./sitzungen.mjs";

const istDatei = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

/**
 * Befehl für claude finden: Konfiguration (Pfad oder Liste), sonst PATH und die üblichen Orte.
 * Windows: claude.exe (nativ) direkt; bei npm (claude.cmd) das cli.js daneben mit diesem node – ohne Shell.
 */
export function findeClaude(k) {
  if (Array.isArray(k.claudeBefehl) && k.claudeBefehl.length && k.claudeBefehl.every((x) => typeof x === "string" && x)) {
    return { cmd: k.claudeBefehl[0], preArgs: k.claudeBefehl.slice(1) };
  }
  if (typeof k.claudeBefehl === "string" && k.claudeBefehl) return { cmd: k.claudeBefehl, preArgs: [] };
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  if (process.platform === "win32") {
    dirs.push(join(homedir(), ".local", "bin"));
    for (const d of dirs) {
      const exe = join(d, "claude.exe");
      if (istDatei(exe)) return { cmd: exe, preArgs: [] };
    }
    for (const d of dirs) {
      if (!istDatei(join(d, "claude.cmd"))) continue;
      const cli = join(d, "node_modules", "@anthropic-ai", "claude-code", "cli.js");
      if (istDatei(cli)) return { cmd: process.execPath, preArgs: [cli] };
    }
    return undefined;
  }
  dirs.push(join(homedir(), ".local", "bin"), join(homedir(), ".claude", "local"), "/usr/local/bin", "/usr/bin");
  for (const d of dirs) {
    const p = join(d, "claude");
    if (istDatei(p)) return { cmd: p, preArgs: [] };
  }
  return undefined;
}

let versionCache;
/** Version von claude (`claude --version`, z. B. "2.1.322 (Claude Code)"), nur die Nummer; ohne Anmeldung und ohne Abo-Nutzung. */
export function claudeVersion(befehl) {
  if (!befehl) return undefined;
  const key = JSON.stringify(befehl);
  if (versionCache?.key === key) return versionCache.v;
  const r = spawnSync(befehl.cmd, [...befehl.preArgs, "--version"], { encoding: "utf8", timeout: 20_000, windowsHide: true });
  // der Programmname in Klammern entfällt, die Oberfläche schreibt selbst "Claude Code {version}"
  const v = r.status === 0 ? String(r.stdout).trim().split("\n")[0].replace(/\s*\([^)]*\)\s*$/, "").slice(0, 60) : undefined;
  versionCache = { key, v };
  return v;
}

/** Denktiefe (claude --effort) */
export const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

/** Befehlszeile eines Laufs (nur feste Schalter und geprüfte Werte). Mit Bildern: Nachricht als stream-json über stdin. */
export function laufArgs({ sessionId, neu, mode, model, effort, mcpDatei, werkzeug, streamIn }) {
  const a = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-mode", mode];
  if (streamIn) a.push("--input-format", "stream-json");
  if (neu) a.push("--session-id", sessionId);
  else a.push("--resume", sessionId);
  if (model) a.push("--model", model);
  if (effort && EFFORTS.has(effort)) a.push("--effort", effort);
  a.push("--mcp-config", mcpDatei, "--permission-prompt-tool", werkzeug);
  return a;
}

/** Nachricht mit Bildern im Format von --input-format stream-json (eine Zeile, wie beim Agent SDK) */
export function streamNachricht(text, bilder, sessionId) {
  const content = [
    ...bilder.map((b) => ({ type: "image", source: { type: "base64", media_type: b.mediaType, data: b.data } })),
    { type: "text", text },
  ];
  return JSON.stringify({ type: "user", message: { role: "user", content }, parent_tool_use_id: null, session_id: sessionId }) + "\n";
}

/** Kontextgrösse einer Antwort: alle Eingabe-Tokens (neu + aus dem Zwischenspeicher gelesen + hineingeschrieben) */
export const kontextTokens = (u) => (u && typeof u === "object" ? (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0) : 0);

let offenCache;
/**
 * Sitzungen, die gerade ein anderes claude auf diesem Rechner offen hat (Befehlszeilen mit --resume/--session-id).
 * Nur ein Hinweis: VS Code kann in einem Prozess später eine andere Sitzung laden. 15 s zwischengespeichert.
 */
export function offeneSitzungen() {
  if (offenCache && Date.now() - offenCache.t < 15_000) return offenCache.ids;
  const ids = new Set();
  try {
    const r = process.platform === "win32"
      ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process -Filter \"Name='claude.exe' or Name='node.exe'\" | ForEach-Object { $_.CommandLine }"], { encoding: "utf8", timeout: 8000, windowsHide: true })
      : spawnSync("ps", ["-eo", "args"], { encoding: "utf8", timeout: 5000 });
    for (const m of String(r.stdout ?? "").matchAll(/(?:--resume|--session-id|-r)[ =]"?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi)) ids.add(m[1].toLowerCase());
  } catch { /* ohne Prozessliste */ }
  offenCache = { t: Date.now(), ids };
  return ids;
}

/**
 * stream-json von claude in die Ereignisse der Oberfläche übersetzen. Zustand je Lauf (st) merkt die aktuelle
 * Nachricht für Text-Stücke. Formate: system/init, system/api_retry, stream_event (message_start,
 * content_block_start, content_block_delta mit text_delta/thinking_delta), assistant, user (tool_result), result.
 */
export function uebersetze(o, st) {
  const out = [];
  if (!o || typeof o !== "object") return out;
  const sub = typeof o.parent_tool_use_id === "string" && o.parent_tool_use_id ? o.parent_tool_use_id : undefined;
  switch (o.type) {
    case "system":
      if (o.subtype === "init") {
        out.push(["init", { sessionId: o.session_id ?? null, model: o.model ?? null, cwd: o.cwd ?? null, permissionMode: o.permissionMode ?? null, version: o.claude_code_version ?? null }]);
      } else if (o.subtype === "api_retry") {
        out.push(["retry", { attempt: o.attempt ?? null, error: typeof o.error === "string" ? o.error : null }]);
      }
      break;
    case "stream_event": {
      if (sub) break; // Unteragenten nur als fertige Schritte
      const e = o.event ?? {};
      if (e.type === "message_start") st.messageId = e.message?.id ?? st.messageId;
      else if (e.type === "content_block_delta") {
        const d = e.delta ?? {};
        if (d.type === "text_delta" && d.text) out.push(["delta", { messageId: st.messageId ?? null, index: e.index ?? 0, kind: "text", text: d.text }]);
        else if (d.type === "thinking_delta" && d.thinking) out.push(["delta", { messageId: st.messageId ?? null, index: e.index ?? 0, kind: "thinking", text: d.thinking }]);
      }
      break;
    }
    case "assistant": {
      const m = o.message ?? {};
      const c = Array.isArray(m.content) ? m.content : [];
      // Kontext je Antwort einmal melden (Teile einer Antwort tragen dieselbe usage)
      if (!sub && m.usage && m.id !== st.usageId) {
        st.usageId = m.id;
        const n = kontextTokens(m.usage);
        if (n) out.push(["usage", { context: n, model: typeof m.model === "string" ? m.model.slice(0, 80) : null }]);
      }
      c.forEach((p, i) => {
        if (p?.type === "text" && p.text && !sub) out.push(["text", { messageId: m.id ?? null, index: i, text: String(p.text).slice(0, 100_000) }]);
        else if (p?.type === "thinking" && p.thinking && !sub) out.push(["thinking", { messageId: m.id ?? null, index: i, text: String(p.thinking).slice(0, 50_000) }]);
        else if (p?.type === "tool_use") out.push(["tool", { id: String(p.id ?? ""), name: String(p.name ?? ""), input: eingabeKurz(p.input), ...(sub ? { parent: sub } : {}) }]);
      });
      break;
    }
    case "user": {
      const c = o.message?.content;
      // Meldung einer Hintergrundaufgabe (fertig/fehlgeschlagen): kommt als Nutzer-Nachricht, danach arbeitet Claude weiter
      const text = typeof c === "string" ? c : Array.isArray(c) ? c.filter((p) => p?.type === "text").map((p) => String(p.text ?? "")).join("\n") : "";
      const meldung = !sub ? aufgabeMeldung(text) : undefined;
      if (meldung) out.push(["task", meldung]);
      if (Array.isArray(c)) for (const p of c) {
        if (p?.type === "tool_result") {
          // Bilder gehen nicht live mit (Grösse); nach dem Lauf lädt die Oberfläche sie aus dem Verlauf
          const bilder = Array.isArray(p.content) ? p.content.filter((q) => q?.type === "image").length : 0;
          const bg = !p.is_error ? hintergrundId(o.tool_use_result ?? o.toolUseResult, p.content) : undefined;
          out.push(["toolResult", { id: String(p.tool_use_id ?? ""), ok: !p.is_error, output: ergebnisText(p.content), ...(bilder ? { images: bilder } : {}), ...(bg ? { taskId: bg } : {}), ...(sub ? { parent: sub } : {}) }]);
        }
      }
      break;
    }
    case "result":
      out.push(["result", {
        ok: o.subtype === "success" && !o.is_error,
        subtype: typeof o.subtype === "string" ? o.subtype : null,
        text: typeof o.result === "string" && (o.is_error || o.subtype !== "success") ? o.result.slice(0, 4000) : null,
        sessionId: o.session_id ?? null,
        durationMs: typeof o.duration_ms === "number" ? o.duration_ms : null,
        turns: typeof o.num_turns === "number" ? o.num_turns : null,
        denials: Array.isArray(o.permission_denials) ? o.permission_denials.length : 0,
        // Grösse des Kontextfensters (modelUsage, falls Claude Code sie liefert)
        contextWindow: o.modelUsage && typeof o.modelUsage === "object" ? (Object.values(o.modelUsage).map((x) => Number(x?.contextWindow) || 0).find((x) => x > 0) ?? null) : null,
      }]);
      break;
  }
  return out;
}

/**
 * Einen Lauf starten. onEvent(typ, daten) für jedes Ereignis, onEnd({reason, exitCode, stderr}) genau einmal.
 * Rückgabe: { cancel() } – erst SIGINT (Claude beendet den Zug sauber), dann SIGTERM, zuletzt SIGKILL
 * (Windows: taskkill /T für den ganzen Prozessbaum).
 */
export function starteLauf({ befehl, cwd, args, text, stdin, env, onEvent, onEnd }) {
  const child = spawn(befehl.cmd, [...befehl.preArgs, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false });
  let abgebrochen = false;
  let ende = false;
  let stderr = "";
  const st = {};
  const timers = [];
  child.stdin.on("error", () => undefined);
  child.stdin.end(stdin ?? text, "utf8");
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (z) => {
    if (!z.trim()) return;
    let o;
    try { o = JSON.parse(z); } catch { return; }
    for (const [t, d] of uebersetze(o, st)) onEvent(t, d);
  });
  child.stderr.on("data", (b) => { stderr = (stderr + b.toString("utf8")).slice(-4000); });
  const fertig = (reason, exitCode) => {
    if (ende) return;
    ende = true;
    for (const t of timers) clearTimeout(t);
    onEnd({ reason, exitCode, stderr: stderr.trim().slice(-2000) });
  };
  child.on("error", (e) => {
    stderr += `\n${e.code ?? e.message}`;
    fertig("error", null);
  });
  child.on("close", (code) => {
    // stdout ganz lesen, bevor das Ende gemeldet wird
    rl.close();
    fertig(abgebrochen ? "cancelled" : code === 0 ? "done" : "error", code);
  });
  return {
    pid: child.pid,
    cancel() {
      if (ende || abgebrochen) return;
      abgebrochen = true;
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
        return;
      }
      child.kill("SIGINT");
      timers.push(setTimeout(() => { if (!ende) child.kill("SIGTERM"); }, 8000));
      timers.push(setTimeout(() => { if (!ende) child.kill("SIGKILL"); }, 20000));
    },
  };
}

/** Umgebung für claude: die eigene, ohne Variablen des Begleiters. */
export function claudeUmgebung() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("IC_BEGLEITER")) delete env[k];
  return env;
}

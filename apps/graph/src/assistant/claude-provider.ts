// Anbieter "Claude (eigenes Abo)" für opencode: ein AI-SDK-Sprachmodell (Spezifikation v3), das je Anfrage das echte,
// unveränderte Claude-Code-Programm (`claude -p`) im eigenen HOME der Person startet und dessen stream-json-Ausgabe in
// Text-Stücke für opencode übersetzt. Claude Code meldet sich selbst an (Anthropics eigener Ablauf, assistant/claude-account.ts)
// und hält seine Anmeldung allein in diesem HOME – dieses Modul liest, kopiert oder übergibt sie nie.
//
// Läuft IM opencode-Prozess (opencode 1.19.x lädt `npm: "file://…"` direkt per import() und ruft den ersten Export
// "create…" mit { name, ...options } auf). Deshalb nur Node-Bordmittel, nichts aus der Graph importieren, und genau EIN
// Export, dessen Name mit "create" beginnt.
//
// - Umgebung des claude-Prozesses: neu aufgebaut (PATH, HOME, LANG, XDG, Abschalter für Selbst-Update/Telemetrie und was
//   die Graph ausdrücklich weitergibt) – nichts aus opencode (dort liegen Konfiguration mit Schlüsseln und Passwort).
// - Werkzeuge: eingebaute Claude-Code-Werkzeuge aus (--tools ""), einziger MCP-Server ist die Graph mit dem an die Sitzung
//   gebundenen Zugang (Datei 0600 im Benutzerverzeichnis, nach dem Lauf gelöscht – nicht in der Befehlszeile, die jeder
//   Prozess sehen kann). Erlaubt sind genau die Graph-Werkzeuge, die opencode diesem Agenten anbietet (Plan-Modus: nur
//   lesende); alle übrigen Graph-Werkzeuge stehen in --disallowedTools.
// - Werkzeuge, die nach außen senden: nicht vorab erlaubt; Claude Code fragt über --permission-prompt-tool das
//   Freigabe-Werkzeug der Graph, das die Freigabe in der Oberfläche auslöst (mcp/approval.ts). Ohne Freigabe nichts.
// - Verlauf: Zuordnung opencode-Sitzung -> Claude-Sitzung in HOME/.igraph/sitzungen.json; Folgefragen mit --resume,
//   sonst neue Sitzung mit dem bisherigen Verlauf als Kontext.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web";

/** Name des MCP-Servers der Graph in der Claude-Code-Konfiguration (Werkzeuge heißen dort mcp__graph__<name>) */
const MCP = "graph";
/** Werkzeugnamen in opencode: graph_<name> */
const OC_PREFIX = `${MCP}_`;
const SES = /^ses[A-Za-z0-9_-]{1,120}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ClaudeAboOptions {
  name?: string;
  /** Claude-Code-Programm (Betrieb: ASSISTANT_CLAUDE_BIN) */
  claudeBin: string;
  /** Argumente vor den eigenen (Tests: Skript der Attrappe) */
  preArgs?: string[];
  /** HOME von Claude Code (Anmeldung und Verlauf der Person) */
  home: string;
  /** Arbeitsverzeichnis */
  cwd: string;
  /** MCP-Adresse der Graph */
  mcpUrl: string;
  /** sitzungsgebundener MCP-Zugang (icmcp_…) – nur in die 0600-Datei, nie in Befehlszeile oder Log */
  grant: string;
  /** alle Graph-Werkzeuge (für --disallowedTools) */
  allTools: string[];
  /** Graph-Werkzeuge, die nach außen senden (nur mit Freigabe) */
  outwardTools: string[];
  /** Freigabe-Werkzeug der Graph (für --permission-prompt-tool) */
  approvalTool: string;
  /** Erkennungszeichen im Systemprompt einer Assistenten-Unterhaltung (sonst: Nebenaufgabe wie Titel, ohne Werkzeuge) */
  marker: string;
  /** zusätzliche Umgebung, von der Graph ausgewählt (CA, Proxy) */
  env?: Record<string, string>;
  language?: string;
  /** Höchstdauer eines Laufs */
  timeoutMs?: number;
  /** eingerichtete Modelle (ASSISTANT_CLAUDE_MODELS): nur diese gehen als --model an claude */
  models?: string[];
}

/** Modell-Kennung als Wert eines Schalters: nie mit "-" am Anfang (wäre für claude ein eigener Schalter) */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/;

// ---------------------------------------------------------------- AI-SDK-Typen (v3, nur was hier gebraucht wird)
type Part = { type: string; [k: string]: unknown };
interface PromptMessage { role: "system" | "user" | "assistant" | "tool"; content: string | Part[] }
interface CallOptions {
  prompt: PromptMessage[];
  tools?: { type: string; name: string }[];
  headers?: Record<string, string | undefined>;
  abortSignal?: AbortSignal;
}
type StreamPart = Record<string, unknown> & { type: string };

const textOf = (c: PromptMessage["content"]): string =>
  typeof c === "string" ? c : c.filter((p) => p.type === "text" && typeof p.text === "string").map((p) => p.text as string).join("\n");

// ---------------------------------------------------------------- Zuordnung opencode-Sitzung -> Claude-Sitzung
interface MapEntry { claude: string; turns: number; updated: string }
function mapFile(home: string) { return join(home, ".igraph", "sitzungen.json"); }
function loadMap(home: string): Record<string, MapEntry> {
  try { return JSON.parse(readFileSync(mapFile(home), "utf8")) as Record<string, MapEntry>; } catch { return {}; }
}
function saveMap(home: string, ses: string, e: MapEntry | undefined) {
  const m = loadMap(home);
  if (e) m[ses] = e; else delete m[ses];
  mkdirSync(join(home, ".igraph"), { recursive: true, mode: 0o700 });
  const tmp = `${mapFile(home)}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify(m), { mode: 0o600 });
  renameSync(tmp, mapFile(home));
}

/** bisheriger Verlauf als Kontext für eine neue Claude-Sitzung */
function transcript(msgs: PromptMessage[], lang: string): string {
  const lines = msgs.filter((m) => m.role === "user" || m.role === "assistant").map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${textOf(m.content)}`).filter((l) => !/:\s*$/.test(l));
  if (!lines.length) return "";
  const head = lang.startsWith("de") ? "Bisheriger Verlauf dieser Unterhaltung (zur Orientierung):" : "Earlier messages of this conversation (for context):";
  return `${head}\n${lines.join("\n")}\n\n`;
}

// ---------------------------------------------------------------- Lauf
interface Plan {
  args: string[];
  input: string;
  mcpFile?: string;
  session?: { ses: string; claude: string; turns: number };
  resumed: boolean;
}

function msg(lang: string, key: "auth" | "exit" | "timeout"): string {
  const de = lang.startsWith("de");
  if (key === "auth") return de ? "Claude ist nicht angemeldet. Bitte in den Einstellungen bei „Claude (eigenes Abo)“ anmelden." : "Claude is not signed in. Please sign in under “Claude (own subscription)” in the settings.";
  if (key === "timeout") return de ? "Claude hat zu lange gebraucht." : "Claude took too long.";
  return de ? "Claude Code wurde unerwartet beendet." : "Claude Code exited unexpectedly.";
}

class ClaudeAboModel {
  readonly specificationVersion = "v3";
  readonly supportedUrls = {};
  readonly provider: string;

  constructor(readonly modelId: string, private readonly o: ClaudeAboOptions) {
    this.provider = o.name ?? "claude-abo";
  }

  private env(): Record<string, string> {
    const h = this.o.home;
    return {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: h,
      XDG_CONFIG_HOME: join(h, ".config"),
      XDG_DATA_HOME: join(h, ".local", "share"),
      XDG_CACHE_HOME: join(h, ".cache"),
      XDG_STATE_HOME: join(h, ".local", "state"),
      LANG: "C.UTF-8",
      TERM: "dumb",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      ...this.o.env,
    };
  }

  private plan(opts: CallOptions, forceNew = false): Plan {
    const o = this.o;
    if (!MODEL_ID.test(this.modelId) || (o.models?.length && !o.models.includes(this.modelId))) throw new Error("claude-abo: unknown model");
    const lang = o.language ?? "en";
    const system = opts.prompt.filter((m) => m.role === "system").map((m) => textOf(m.content)).join("\n\n");
    const msgs = opts.prompt.filter((m) => m.role !== "system");
    const users = msgs.filter((m) => m.role === "user");
    const last = users.at(-1);
    const lastText = last ? textOf(last.content) : "";
    const sesRaw = opts.headers?.["x-opencode-session-id"];
    const ses = typeof sesRaw === "string" && SES.test(sesRaw) ? sesRaw : undefined;
    const conversation = !!ses && system.includes(o.marker);
    const args = [
      ...(o.preArgs ?? []), "-p",
      "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--model", this.modelId,
      "--tools", "",
      "--strict-mcp-config",
      "--setting-sources", "",
      "--disable-slash-commands",
    ];
    if (system) args.push("--system-prompt", system);
    const userLine = (text: string) => `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } })}\n`;

    if (!conversation) {
      // Nebenaufgabe (Titel, Zusammenfassung): ohne Werkzeuge, ohne gespeicherten Verlauf, alles im Text
      args.push("--permission-mode", "dontAsk", "--no-session-persistence");
      const before = msgs.slice(0, msgs.lastIndexOf(last!));
      return { args, input: userLine(`${transcript(before, lang)}${lastText}`), resumed: false };
    }

    // Werkzeuge: genau die, die opencode diesem Agenten anbietet
    const offered = new Set((opts.tools ?? []).filter((t) => t.type === "function" && t.name.startsWith(OC_PREFIX)).map((t) => t.name.slice(OC_PREFIX.length)));
    const cc = (t: string) => `mcp__${MCP}__${t}`;
    const outward = new Set(o.outwardTools);
    const allowed = [...offered].filter((t) => o.allTools.includes(t) && !outward.has(t));
    const ask = [...offered].filter((t) => outward.has(t));
    const denied = o.allTools.filter((t) => !offered.has(t));
    // Freigabe-Werkzeug selbst ist harmlos (fragt nur die Person) und darf nicht seinerseits nachfragen
    if (ask.length) allowed.push(o.approvalTool);
    mkdirSync(join(o.home, ".igraph"), { recursive: true, mode: 0o700 });
    const mcpFile = join(o.home, ".igraph", `mcp-${randomBytes(8).toString("hex")}.json`);
    writeFileSync(mcpFile, JSON.stringify({
      mcpServers: { [MCP]: { type: "http", url: o.mcpUrl, headers: { Authorization: `Bearer ${o.grant}`, "X-Igraph-Conversation": ses } } },
    }), { mode: 0o600 });
    args.push("--mcp-config", mcpFile);
    if (allowed.length) args.push("--allowedTools", allowed.map(cc).join(","));
    if (denied.length) args.push("--disallowedTools", denied.map(cc).join(","));
    if (ask.length) args.push("--permission-mode", "default", "--permission-prompt-tool", cc(o.approvalTool));
    else args.push("--permission-mode", "dontAsk");

    // Verlauf: weiterführen, wenn die Zuordnung zur Zahl der Fragen passt; sonst neu mit Kontext
    const entry = forceNew ? undefined : loadMap(o.home)[ses];
    if (entry && UUID.test(entry.claude) && entry.turns === users.length - 1) {
      args.push("--resume", entry.claude);
      return { args, input: userLine(lastText), mcpFile, session: { ses, claude: entry.claude, turns: users.length }, resumed: true };
    }
    const id = randomUUID();
    args.push("--session-id", id);
    const before = msgs.slice(0, msgs.lastIndexOf(last!));
    return { args, input: userLine(`${transcript(before, lang)}${lastText}`), mcpFile, session: { ses, claude: id, turns: users.length }, resumed: false };
  }

  async doStream(opts: CallOptions) {
    const self = this;
    const lang = this.o.language ?? "en";
    const stream = new ReadableStream<StreamPart>({
      async start(ctl) {
        ctl.enqueue({ type: "stream-start", warnings: [] });
        let r = await self.run(opts, ctl, false, lang);
        // Claude-Sitzung fehlt (z. B. Verzeichnis neu): einmal neu mit Verlauf als Kontext
        if (r === "retry") r = await self.run(opts, ctl, true, lang);
        ctl.close();
      },
    });
    return { stream, request: {}, response: { headers: {} } };
  }

  async doGenerate(opts: CallOptions) {
    const { stream } = await this.doStream(opts);
    const content: Part[] = [];
    let text = "";
    let finish: StreamPart | undefined;
    const reader = stream.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.type === "text-delta") text += String(value.delta ?? "");
      else if (value.type === "finish") finish = value;
      else if (value.type === "error") throw value.error;
    }
    if (text) content.push({ type: "text", text });
    return {
      content,
      finishReason: finish?.finishReason ?? { unified: "stop", raw: undefined },
      usage: finish?.usage ?? { inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: undefined, text: undefined, reasoning: undefined } },
      warnings: [],
      request: {},
      response: { headers: {} },
    };
  }

  /** Ein claude-Lauf; "retry", wenn eine fortgesetzte Sitzung fehlt und noch nichts ausgegeben wurde. */
  private run(opts: CallOptions, ctl: ReadableStreamDefaultController<StreamPart>, forceNew: boolean, lang: string): Promise<"ok" | "retry"> {
    const o = this.o;
    let p: Plan;
    try { p = this.plan(opts, forceNew); } catch (e) {
      ctl.enqueue({ type: "error", error: e });
      return Promise.resolve("ok");
    }
    return new Promise((resolve) => {
      let child: ChildProcess;
      try {
        child = spawn(o.claudeBin, p.args, { cwd: o.cwd, env: this.env(), stdio: ["pipe", "pipe", "pipe"] });
      } catch (e) {
        if (p.mcpFile) rmSync(p.mcpFile, { force: true });
        ctl.enqueue({ type: "error", error: e });
        return resolve("ok");
      }
      let emitted = false;
      let finished = false;
      let errText: string | undefined;
      let authError = false;
      let sessionId: string | undefined;
      let curMsg = "m";
      const open = new Map<number, { kind: "text" | "reasoning" | "tool"; id: string; name?: string }>();
      const streamed = new Set<string>();
      let buf = "";
      let n = 0;
      const nid = (k: string) => `${k}-${(++n).toString(36)}`;

      const kill = () => {
        if (child.exitCode !== null) return;
        child.kill("SIGTERM");
        setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, 3000).unref();
      };
      const onAbort = () => kill();
      opts.abortSignal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => { errText = msg(lang, "timeout"); kill(); }, o.timeoutMs ?? 20 * 60_000);
      timer.unref();

      const reasoningLine = (t: string) => {
        const id = nid("tool");
        ctl.enqueue({ type: "reasoning-start", id });
        ctl.enqueue({ type: "reasoning-delta", id, delta: t });
        ctl.enqueue({ type: "reasoning-end", id });
      };
      const toolLabel = (name: string) => (name.startsWith(`mcp__${MCP}__`) ? name.slice(MCP.length + 7) : name);

      const handle = (ev: Record<string, any>) => {
        switch (ev.type) {
          case "system":
            if (ev.subtype === "init" && typeof ev.session_id === "string") sessionId = ev.session_id;
            return;
          case "stream_event": {
            const e = ev.event ?? {};
            if (e.type === "message_start") { curMsg = String(e.message?.id ?? nid("m")); streamed.add(curMsg); return; }
            if (e.type === "content_block_start") {
              const b = e.content_block ?? {};
              const kind = b.type === "text" ? "text" : b.type === "thinking" ? "reasoning" : b.type === "tool_use" ? "tool" : undefined;
              if (!kind) return;
              const id = `${curMsg}-${e.index}`;
              open.set(e.index, { kind, id, name: b.name });
              if (kind !== "tool") ctl.enqueue({ type: `${kind}-start`, id });
              return;
            }
            if (e.type === "content_block_delta") {
              const b = open.get(e.index);
              if (!b) return;
              if (b.kind === "text" && e.delta?.type === "text_delta" && e.delta.text) { emitted = true; ctl.enqueue({ type: "text-delta", id: b.id, delta: e.delta.text }); }
              else if (b.kind === "reasoning" && e.delta?.type === "thinking_delta" && e.delta.thinking) ctl.enqueue({ type: "reasoning-delta", id: b.id, delta: e.delta.thinking });
              return;
            }
            if (e.type === "content_block_stop") {
              const b = open.get(e.index);
              if (!b) return;
              open.delete(e.index);
              if (b.kind === "tool") { emitted = true; reasoningLine(`→ ${toolLabel(String(b.name ?? ""))}`); }
              else ctl.enqueue({ type: `${b.kind}-end`, id: b.id });
            }
            return;
          }
          case "assistant": {
            const m = ev.message ?? {};
            if (ev.error === "authentication_failed") authError = true;
            if (ev.is_api_error_message || ev.error) { errText = textOf((m.content ?? []) as Part[]) || String(ev.error); return; }
            // ohne Teilnachrichten: ganze Nachricht ausgeben
            if (streamed.has(String(m.id))) return;
            for (const c of (m.content ?? []) as Part[]) {
              if (c.type === "text" && c.text) { const id = nid("t"); emitted = true; ctl.enqueue({ type: "text-start", id }); ctl.enqueue({ type: "text-delta", id, delta: c.text }); ctl.enqueue({ type: "text-end", id }); }
              else if (c.type === "tool_use") { emitted = true; reasoningLine(`→ ${toolLabel(String(c.name ?? ""))}`); }
            }
            return;
          }
          case "result": {
            finished = true;
            if (ev.is_error) {
              if (!errText) errText = typeof ev.result === "string" ? ev.result : String(ev.subtype ?? "error");
              return;
            }
            const u = ev.usage ?? {};
            const input = Number(u.input_tokens ?? 0), read = Number(u.cache_read_input_tokens ?? 0), write = Number(u.cache_creation_input_tokens ?? 0), out = Number(u.output_tokens ?? 0);
            for (const b of open.values()) if (b.kind !== "tool") ctl.enqueue({ type: `${b.kind}-end`, id: b.id });
            open.clear();
            ctl.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: String(ev.stop_reason ?? ev.subtype ?? "end_turn") },
              usage: { inputTokens: { total: input + read + write, noCache: input, cacheRead: read, cacheWrite: write }, outputTokens: { total: out, text: out, reasoning: undefined } },
              providerMetadata: { "claude-abo": { sessionId: String(ev.session_id ?? sessionId ?? ""), costUsd: Number(ev.total_cost_usd ?? 0) } },
            });
            errText = undefined;
            return;
          }
        }
      };

      child.stdout!.setEncoding("utf8");
      child.stdout!.on("data", (d: string) => {
        buf += d;
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith("{")) continue;
          try { handle(JSON.parse(line)); } catch { /* keine JSON-Zeile */ }
        }
      });
      child.stderr!.resume(); // Meldungen von Claude Code nicht weiterreichen (könnten Pfade/Kontext enthalten)
      child.stdin!.on("error", () => undefined);
      child.stdin!.end(p.input);
      child.once("error", (e) => { errText = errText ?? `${msg(lang, "exit")} (${(e as NodeJS.ErrnoException).code ?? e.name})`; });
      child.once("close", (code) => {
        clearTimeout(timer);
        opts.abortSignal?.removeEventListener("abort", onAbort);
        if (p.mcpFile) rmSync(p.mcpFile, { force: true });
        const ok = finished && !errText;
        if (ok && p.session) {
          saveMap(o.home, p.session.ses, { claude: sessionId && UUID.test(sessionId) ? sessionId : p.session.claude, turns: p.session.turns, updated: new Date().toISOString() });
        }
        if (!ok && p.resumed && !emitted && !authError && !opts.abortSignal?.aborted) {
          if (p.session) saveMap(o.home, p.session.ses, undefined);
          return resolve("retry");
        }
        if (!ok && !opts.abortSignal?.aborted) {
          const text = authError || /not logged in|\/login/i.test(errText ?? "") ? msg(lang, "auth") : errText ?? `${msg(lang, "exit")} (Code ${code})`;
          ctl.enqueue({ type: "error", error: new Error(text) });
        }
        resolve("ok");
      });
    });
  }
}

/** Fabrik für opencode (erster Export "create…"). */
export function createClaudeAbo(options: ClaudeAboOptions) {
  const lm = (id: string) => new ClaudeAboModel(id, options);
  const p = Object.assign(lm, {
    specificationVersion: "v3" as const,
    languageModel: lm,
    chat: lm,
    embeddingModel: () => { throw new Error("claude-abo: keine Embeddings"); },
    textEmbeddingModel: () => { throw new Error("claude-abo: keine Embeddings"); },
    imageModel: () => { throw new Error("claude-abo: keine Bilder"); },
  });
  return p;
}

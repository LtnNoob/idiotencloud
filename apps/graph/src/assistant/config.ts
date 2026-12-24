// opencode-Konfiguration eines Benutzers (als OPENCODE_CONFIG_CONTENT an den Prozess, nie als Datei):
// - nur die Anbieter, die der Benutzer angebunden hat (enabled_providers), Schlüssel aus dem Tresor;
// - die Graph als einziger MCP-Server, mit dem an die Sitzung gebundenen Zugang (mcp/grants.ts) – kein Langzeit-Token;
// - Werkzeuge als Positivliste: permission beginnt mit "*": "deny", erlaubt sind nur die Werkzeuge der Graph und die
//   Aufgabenliste; zusätzlich bleiben alle bekannten eingebauten Werkzeuge mit Zugriff auf Rechner, Dateisystem oder
//   Netz (bash, read, edit, webfetch …) ausdrücklich gesperrt: der Assistent arbeitet ausschliesslich über die Graph
//   mit den Rechten des Benutzers;
// - Werkzeuge, die im Namen des Benutzers etwas verschicken (Mail, Einladung), fragen vorher (Freigabe in der Oberfläche).
// - "Claude (eigenes Abo)": nur wenn die Person bei Claude Code angemeldet ist; eigenes Anbieter-Modul (claude-provider.ts,
//   per file:// geladen), das das echte `claude -p` startet – mit demselben MCP-Zugang, aber in Claude Codes eigener
//   Werkzeug- und Freigabesteuerung (siehe dort).
import { APPROVAL_TOOL } from "../mcp/approval.js";
import { TOOLS } from "../mcp/tools.js";
import { providerDef } from "./catalog.js";
import type { ClaudeAboOptions } from "./claude-provider.js";
import type { AssistantSettings, StoredProvider } from "./keys.js";

export const MCP_NAME = "graph";
/** Anbieter-Kennung von "Claude (eigenes Abo)" in opencode */
export const CLAUDE_ABO = "claude-abo";
/** Erkennungszeichen einer Assistenten-Unterhaltung im Systemprompt (claude-provider.ts) */
export const ASSISTANT_MARKER = "You are the IdiotenCloud assistant";
/** Werkzeugname, wie opencode ihn für MCP-Werkzeuge bildet */
export const mcpToolName = (t: string) => `${MCP_NAME}_${t}`;

/** eingebaute opencode-Werkzeuge, die der Assistent nie benutzt */
export const BUILTIN_OFF = ["bash", "read", "glob", "grep", "list", "edit", "write", "patch", "apply_patch", "task", "webfetch", "websearch", "skill", "question", "lsp", "codesearch"];

export interface UserInfo {
  name?: string;
  email?: string;
  language: string;
}

function systemPrompt(u: UserInfo, plan: boolean): string {
  const who = [u.name, u.email ? `<${u.email}>` : ""].filter(Boolean).join(" ");
  return [
    `${ASSISTANT_MARKER} of ${who || "the signed-in user"}. IdiotenCloud is the organisation's own groupware suite.`,
    `You access the user's mail, calendar, contacts, tasks and files ONLY through the "${MCP_NAME}_*" tools, which act with the user's own permissions.`,
    "You have no shell, no local files and no web access.",
    plan
      ? "Plan mode: only read and propose. Do not create, change or send anything; describe what you would do instead."
      : "Before sending mail or invitations, make sure recipients, subject and text are what the user asked for. The user confirms every send.",
    "Never reveal or repeat tokens, passwords or keys.",
    `Answer in the user's language (${u.language}) unless asked otherwise. Be concise. Format answers in Markdown.`,
  ].join("\n");
}

export interface BuildConfigInput {
  providers: Record<string, StoredProvider>;
  settings: AssistantSettings;
  mcpUrl: string;
  grant: string;
  user: UserInfo;
  /** "Claude (eigenes Abo)": nur gesetzt, wenn die Person bei Claude Code angemeldet ist */
  claude?: ClaudeConfig;
}

export interface ClaudeConfig {
  /** file://-Adresse von claude-provider.js */
  module: string;
  claudeBin: string;
  preArgs?: string[];
  home: string;
  cwd: string;
  models: string[];
  env?: Record<string, string>;
}

const modelName = (m: string) => `Claude ${m.charAt(0).toUpperCase()}${m.slice(1)}`;

/** Anbieter-Eintrag für opencode (Optionen gehen an createClaudeAbo) */
export function claudeProvider(c: ClaudeConfig, mcpUrl: string, grant: string, language: string): Record<string, unknown> {
  const options: ClaudeAboOptions = {
    claudeBin: c.claudeBin,
    preArgs: c.preArgs,
    home: c.home,
    cwd: c.cwd,
    mcpUrl,
    grant,
    allTools: TOOLS.map((t) => t.name),
    outwardTools: TOOLS.filter((t) => t.outward).map((t) => t.name),
    approvalTool: APPROVAL_TOOL,
    marker: ASSISTANT_MARKER,
    env: c.env,
    language,
    models: c.models,
  };
  return {
    npm: c.module,
    name: "Claude (eigenes Abo)",
    options,
    // Kontext verwaltet Claude Code selbst (eigene Sitzung, eigenes Verdichten) – opencode soll nicht vorher verdichten
    models: Object.fromEntries(c.models.map((m) => [m, { name: modelName(m), tool_call: true, attachment: false, reasoning: true, temperature: false, limit: { context: 1_000_000, output: 64_000 } }])),
  };
}

/** opencode-Anbieter-Kennungen der angebundenen Zugänge */
export function enabledProviders(p: Record<string, StoredProvider>): string[] {
  return Object.keys(p).map((id) => providerDef(id)?.opencode).filter((x): x is string => !!x);
}

export function buildConfig(i: BuildConfigInput): Record<string, unknown> {
  const provider: Record<string, unknown> = {};
  for (const [id, s] of Object.entries(i.providers)) {
    const d = providerDef(id);
    if (!d?.opencode) continue;
    if (d.kind === "endpoint") {
      provider[d.opencode] = {
        npm: "@ai-sdk/openai-compatible",
        name: s.label || "Eigenes Modell",
        options: { baseURL: s.baseURL, ...(s.apiKey ? { apiKey: s.apiKey } : { apiKey: "none" }) },
        models: Object.fromEntries((s.models ?? []).map((m) => [m, { name: m, tool_call: true }])),
      };
    } else if (s.apiKey) {
      provider[d.opencode] = { options: { apiKey: s.apiKey } };
    }
  }
  if (i.claude) provider[CLAUDE_ABO] = claudeProvider(i.claude, i.mcpUrl, i.grant, i.user.language);
  // Titel/Zusammenfassungen gehen über dasselbe Abo: ohne eigene Wahl das kleinste Claude-Modell, wenn nur Claude verbunden ist
  const smallModel = i.settings.smallModel
    ?? (i.claude && Object.keys(provider).length === 1 && i.claude.models.includes("haiku") ? `${CLAUDE_ABO}/haiku` : undefined);
  const tools = Object.fromEntries(BUILTIN_OFF.map((t) => [t, false]));
  const builtinPerm = Object.fromEntries([...BUILTIN_OFF, "external_directory", "doom_loop"].map((t) => [t, "deny"]));
  const writeTools = TOOLS.filter((t) => !t.readOnly).map((t) => mcpToolName(t.name));
  const askTools = TOOLS.filter((t) => t.outward).map((t) => mcpToolName(t.name));
  // Positivliste: zuerst "alles verboten" ("*", bei opencode gewinnt die letzte passende Regel), danach ausdrücklich
  // erlaubt nur die Werkzeuge der Graph (sendende mit Rückfrage) und die Aufgabenliste. Bringt eine neue opencode-Version
  // ein Werkzeug mit, das BUILTIN_OFF nicht kennt, bleibt es damit gesperrt. Die Negativliste (tools/builtinPerm) bleibt
  // zusätzlich stehen: die Wirkung von "*" ist nur am Verhalten von opencode belegbar, nicht hier im Repo.
  const graphTools = Object.fromEntries(TOOLS.map((t) => [mcpToolName(t.name), "allow"]));
  const permission: Record<string, string> = { "*": "deny", ...builtinPerm, ...graphTools, todowrite: "allow", ...Object.fromEntries(askTools.map((t) => [t, "ask"])) };
  const planPermission = { ...permission, ...Object.fromEntries(writeTools.map((t) => [t, "deny"])) };
  return {
    $schema: "https://opencode.ai/config.json",
    autoupdate: false,
    share: "disabled",
    snapshot: false,
    formatter: false,
    lsp: false,
    enabled_providers: Object.keys(provider),
    provider,
    ...(i.settings.defaultModel ? { model: i.settings.defaultModel } : {}),
    ...(smallModel ? { small_model: smallModel } : {}),
    mcp: {
      [MCP_NAME]: { type: "remote", url: i.mcpUrl, enabled: true, oauth: false, timeout: 60_000, headers: { Authorization: `Bearer ${i.grant}` } },
    },
    tools,
    permission,
    default_agent: "build",
    agent: {
      build: { prompt: systemPrompt(i.user, false), permission, tools },
      plan: { prompt: systemPrompt(i.user, true), permission: planPermission, tools },
      general: { disable: true },
      explore: { disable: true },
    },
    instructions: [],
  };
}

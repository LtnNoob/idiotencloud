// Anbieter, die ein Benutzer für seinen Assistenten anbinden kann (opencode als Weiche).
// - API-Schlüssel: der Benutzer bringt seinen eigenen Schlüssel mit; er wird einmal geprüft und dann verschlüsselt
//   abgelegt (assistant/keys.ts). Abgerechnet wird beim Anbieter auf den Schlüssel des Benutzers.
// - Eigenes Modell: OpenAI-kompatibler Endpunkt (z. B. Ollama, vLLM, LiteLLM), optional mit Schlüssel.
// - Anmeldung mit Abo: nur, wo die Nutzungsbedingungen des Anbieters die Nutzung in Fremdprogrammen wie opencode erlauben.
//   Stand der Prüfung (Quellen in den Feldern source/terms):
//   * Claude (eigenes Abo), geprüft 11.11.2026: erlaubt in der Form, dass jede Person sich selbst am echten, UNVERÄNDERTEN
//     Claude-Code-Programm mit ihrem eigenen Abo anmeldet – auch wenn eine Plattform es betreibt. Help Center (Update
//     15.06.2026): „Claude Agent SDK, `claude -p`, and third-party app usage still draw from your subscription limits.“
//     Legal and compliance: Anmeldung nur über Anthropics eigenen Ablauf; verboten sind Veränderungen am Programm, das
//     Sammeln/Speichern/Vermitteln von Zugangsdaten oder Sitzungs-Tokens und Nutzung für andere. Gebaut als eigener Anbieter
//     (assistant/claude-account.ts, claude-provider.ts): die Graph fasst das Token nie an. Die frühere Sperre (03.11.)
//     betraf Fremdprogramme, die selbst die Claude.ai-Anmeldung anbieten – das tut dieser Weg nicht.
//   * ChatGPT Plus/Pro (OpenAI): OpenAI nennt OpenCode ausdrücklich als Werkzeug für die Arbeit mit dem ChatGPT-Abo
//     (Codex for Open Source); die Nutzungsbedingungen verbieten nur das Teilen von Konten – jeder Benutzer meldet sich mit
//     seinem eigenen Konto an. Erlaubt, aber noch nicht gebaut (Anmeldung im Browser über opencode, Ablage im Tresor).

export type ProviderKind = "apiKey" | "endpoint" | "subscription";

export interface KeyTest {
  url: string;
  headers: Record<string, string>;
}

export interface ProviderDef {
  /** eigene Kennung (Pfad /copilot/providers/{id}) */
  id: string;
  name: string;
  kind: ProviderKind;
  /** Anbieter-Kennung in opencode (models.dev) */
  opencode?: string;
  /** Prüfung des Schlüssels (ein günstiger Lese-Aufruf); ohne Angabe nur Formatprüfung */
  test?: (key: string) => KeyTest;
  /** Anmeldung mit Abo: erlaubt? Sonst Grund + Quelle */
  subscription?: { allowed: boolean; built: boolean; reason: "termsProhibit" | "notBuilt" | "ok"; source: string; terms?: string; checked: string; via?: string };
  /** Hinweis, wo der Benutzer seinen Schlüssel bekommt */
  keyUrl?: string;
}

const bearer = (url: string) => (key: string): KeyTest => ({ url, headers: { authorization: `Bearer ${key}` } });

export const CATALOG: ProviderDef[] = [
  {
    id: "anthropic", name: "Anthropic", kind: "apiKey", opencode: "anthropic", keyUrl: "https://platform.claude.com/settings/keys",
    test: (key) => ({ url: "https://api.anthropic.com/v1/models?limit=1", headers: { "x-api-key": key, "anthropic-version": "2023-06-01" } }),
  },
  { id: "openai", name: "OpenAI", kind: "apiKey", opencode: "openai", keyUrl: "https://platform.openai.com/api-keys", test: bearer("https://api.openai.com/v1/models") },
  {
    id: "google", name: "Google", kind: "apiKey", opencode: "google", keyUrl: "https://aistudio.google.com/apikey",
    test: (key) => ({ url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", headers: { "x-goog-api-key": key } }),
  },
  { id: "mistral", name: "Mistral", kind: "apiKey", opencode: "mistral", keyUrl: "https://console.mistral.ai/api-keys", test: bearer("https://api.mistral.ai/v1/models") },
  { id: "openrouter", name: "OpenRouter", kind: "apiKey", opencode: "openrouter", keyUrl: "https://openrouter.ai/settings/keys", test: bearer("https://openrouter.ai/api/v1/key") },
  { id: "deepseek", name: "DeepSeek", kind: "apiKey", opencode: "deepseek", keyUrl: "https://platform.deepseek.com/api_keys", test: bearer("https://api.deepseek.com/models") },
  { id: "groq", name: "Groq", kind: "apiKey", opencode: "groq", keyUrl: "https://console.groq.com/keys", test: bearer("https://api.groq.com/openai/v1/models") },
  { id: "xai", name: "xAI", kind: "apiKey", opencode: "xai", keyUrl: "https://console.x.ai", test: bearer("https://api.x.ai/v1/models") },
  { id: "zai", name: "Z.AI", kind: "apiKey", opencode: "zai", keyUrl: "https://z.ai/manage-apikey/apikey-list" },
  { id: "zai-coding-plan", name: "Z.AI Coding Plan", kind: "apiKey", opencode: "zai-coding-plan", keyUrl: "https://z.ai/manage-apikey/apikey-list" },
  { id: "compatible", name: "OpenAI-compatible endpoint", kind: "endpoint", opencode: "eigenes-modell" },
  {
    id: "claude-subscription", name: "Claude (eigenes Abo)", kind: "subscription", opencode: "claude-abo",
    subscription: {
      allowed: true, built: true, reason: "ok", via: "Claude Code",
      source: "https://support.claude.com/en/articles/15036540", terms: "https://code.claude.com/docs/en/legal-and-compliance", checked: "2026-11-11",
    },
  },
  {
    id: "chatgpt-subscription", name: "ChatGPT Plus/Pro", kind: "subscription",
    subscription: { allowed: true, built: false, reason: "notBuilt", source: "https://developers.openai.com/community/codex-for-oss", checked: "2026-11-03" },
  },
];

export const providerDef = (id: string) => CATALOG.find((p) => p.id === id);

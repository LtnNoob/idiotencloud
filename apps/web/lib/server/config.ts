// Laufzeit-Konfiguration des Web-Servers (BFF). Nur serverseitig importieren.
import "server-only";
import { devAuth, secureCookies, testLogin } from "@/lib/betrieb";

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") throw new Error(`Umgebungsvariable ${name} fehlt.`);
  return v;
}

export const serverConfig = {
  /** "oidc" (Keycloak) oder "dev" (Attrappe ohne Anmeldung, nur zum Entwickeln) */
  get authMode(): "oidc" | "dev" {
    return devAuth() ? "dev" : "oidc";
  },
  /** Erlaubte öffentliche Ursprünge (Redirect-URIs); der erste ist der Standard. */
  get appOrigins(): string[] {
    return env("APP_ORIGINS", "http://localhost:3000").split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean);
  },
  get issuer() { return env("OIDC_ISSUER", "https://auth.wolke.example/realms/idiotencloud").replace(/\/$/, ""); },
  get clientId() { return env("WEB_OIDC_CLIENT_ID", "idiotencloud-web"); },
  get clientSecret() { return env("WEB_OIDC_CLIENT_SECRET"); },
  // Kein offline_access: die Graph nimmt nur normale Refresh-Tokens (Sitzung nur solange angemeldet, je Gerät)
  get scope() { return process.env.WEB_OIDC_SCOPE ?? "openid profile email"; },
  /** Testzugang (Password-Grant) nur auf der Entwicklungsinstanz */
  get testLogin() { return testLogin(); },
  get testClientId() { return env("GRAPH_TEST_CLIENT_ID"); },
  get testClientSecret() { return env("GRAPH_TEST_CLIENT_SECRET"); },
  /** Gemeinsames Geheimnis für die internen Graph-Endpunkte (/internal/v1/…) */
  get internalSecret() { return process.env.GRAPH_INTERNAL_SECRET; },
  get internalHeader() { return process.env.GRAPH_INTERNAL_HEADER ?? "x-graph-internal-secret"; },
  get sessionSecret() {
    const v = env("WEB_SESSION_SECRET");
    if (v.length < 32) throw new Error("WEB_SESSION_SECRET ist zu kurz (mindestens 32 Zeichen, z. B. openssl rand -hex 32).");
    return v;
  },
  /** Interne Adresse der IdiotenCloud Graph */
  get graphUrl() { return env("GRAPH_URL", "http://127.0.0.1:8091").replace(/\/$/, ""); },
  /** Zusätzliche Ursprünge für eingebettete Office-Editoren (frame-src/form-action), kommagetrennt */
  get officeOrigins(): string[] {
    return (process.env.OFFICE_ORIGINS ?? "https://office.wolke.example,https://cloud.wolke.example").split(",").map((s) => s.trim()).filter(Boolean);
  },
  get secureCookies() { return secureCookies(); },
};

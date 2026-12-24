// Einstellungen ausschliesslich aus Umgebungsvariablen (Geheimnisse nie im Code).

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Umgebungsvariable ${name} fehlt`);
  return v;
}
const env = (name: string, fallback = "") => process.env[name] ?? fallback;
const num = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
const strip = (u: string) => u.replace(/\/+$/, "");

/**
 * TRUST_PROXY: welchen vorgelagerten Proxys (Tunnel, WAF) X-Forwarded-For geglaubt wird – deren Adressen oder Netze,
 * mit Komma getrennt ("10.20.30.10, 10.0.0.0/8"). Leer/false: niemandem (nur die Gegenstelle der TCP-Verbindung zählt).
 * Pauschales Vertrauen ("true") gibt es nicht – jeder könnte seine Adresse frei wählen – und auch keine blosse Anzahl
 * von Sprüngen: die prüft die Gegenstelle nicht (Fastify wertet eine Zahl deshalb gar nicht aus).
 */
function trustProxy(v: string): false | string {
  const s = v.trim();
  if (!s || /^(false|0|off|no)$/i.test(s)) return false;
  if (/^(\d+|true|on|yes|\*)$/i.test(s)) throw new Error("TRUST_PROXY: bitte die Adressen oder Netze der vorgelagerten Proxys angeben (kein true, keine Anzahl)");
  return s;
}

export const config = {
  port: num("PORT", 8080),
  host: env("HOST", "0.0.0.0"),
  /** Proxys, deren X-Forwarded-For gilt (siehe trustProxy oben); bestimmt req.ip für Drosselung und Protokoll */
  trustProxy: trustProxy(env("TRUST_PROXY")),
  /** Öffentliche Basis-URL der API, z. B. https://wolke.example/graph */
  publicUrl: env("PUBLIC_URL", "http://localhost:8080"),
  oidc: {
    /** Issuer des Realms, dessen Tokens die API annimmt */
    issuer: need("OIDC_ISSUER"),
    /** Erwartete Audience im Token (Keycloak-Client der API); zugleich Client, dessen Rollen Anwendungsrechte sind */
    audience: env("OIDC_AUDIENCE", "idiotencloud-graph"),
  },
  keycloak: {
    /** Admin-REST-Basis, z. B. https://keycloak.wolke.internal/admin/realms/idiotencloud */
    adminUrl: env("KEYCLOAK_ADMIN_URL"),
    clientId: env("KEYCLOAK_CLIENT_ID", "idiotencloud-graph"),
    clientSecret: env("KEYCLOAK_CLIENT_SECRET"),
    /** Token-Endpunkt fürs Dienstkonto (ohne Angabe: der des Issuers) */
    tokenUrl: env("KEYCLOAK_TOKEN_URL"),
    /**
     * Profil aus dem AD (jobTitle, department, Telefone, manager, Foto): Realm mit der LDAP-Föderation, nur lesen
     * (tools/keycloak/profil-mapper-anlegen.sh). Ohne Angabe bleiben diese Felder leer.
     */
    profile: {
      /** z. B. https://keycloak.wolke.internal/admin/realms/ad-verzeichnis */
      adminUrl: env("KEYCLOAK_PROFILE_ADMIN_URL"),
      clientId: env("KEYCLOAK_PROFILE_CLIENT_ID", "idiotencloud-graph-profil"),
      clientSecret: env("KEYCLOAK_PROFILE_CLIENT_SECRET"),
      /** ohne Angabe: aus der Admin-Adresse abgeleitet (…/realms/<realm>/protocol/openid-connect/token) */
      tokenUrl: env("KEYCLOAK_PROFILE_TOKEN_URL"),
    },
  },
  mailcow: {
    /** z. B. https://mail.wolke.example */
    url: strip(env("MAILCOW_URL")),
    /** API-Schlüssel (rw); nur für App-Passwörter und Postfach-Abfragen */
    apiKey: env("MAILCOW_API_KEY"),
    /** Name der App-Passwörter, die die Graph je Postfach anlegt */
    appPasswordName: env("MAILCOW_APP_PASSWORD_NAME", "IdiotenCloud Graph"),
  },
  mail: {
    host: env("MAIL_HOST"),
    imapPort: num("MAIL_IMAP_PORT", 993),
    smtpPort: num("MAIL_SMTP_PORT", 587),
    sievePort: num("MAIL_SIEVE_PORT", 4190),
  },
  /** SOGo-DAV-Basis ohne Postfach, z. B. https://mail.wolke.example/SOGo/dav */
  sogoDavUrl: strip(env("SOGO_DAV_URL")),
  /** OpenCloud, z. B. https://cloud.wolke.example */
  opencloudUrl: strip(env("OPENCLOUD_URL")),
  /** SQL Server für die gemeinsame Ablage (ohne Angabe: Arbeitsspeicher, nur Entwicklung) */
  mssql: {
    /** Verbindungszeichenfolge; hat Vorrang vor den Einzelwerten */
    url: env("MSSQL_URL"),
    host: env("MSSQL_HOST"),
    port: num("MSSQL_PORT", 1433),
    database: env("MSSQL_DATABASE", "igraph"),
    user: env("MSSQL_USER"),
    password: env("MSSQL_PASSWORD"),
    /** TLS immer an; Zertifikat nur ohne eigenes (internes) Zertifikat ungeprüft annehmen */
    encrypt: env("MSSQL_ENCRYPT", "true") !== "false",
    trustServerCertificate: env("MSSQL_TRUST_SERVER_CERTIFICATE", "false") === "true",
  },
  /** Schlüssel des Zugangsdaten-Tresors: 32 Byte, base64 oder hex */
  vaultKey: env("GRAPH_VAULT_KEY"),
  /**
   * Benutzer-Sitzungen (lib/sessions.ts, routes/internal.ts): die Graph handelt im Namen eines Benutzers nur, solange er
   * angemeldet ist. Ablauf der Tokens bestimmt der Realm (aus den Tokens gelesen).
   */
  sessions: {
    /** Vertraulicher Client der Web-Oberfläche: nur er (und der Zusatz-Client) darf Refresh-Tokens übergeben */
    webClientId: env("WEB_OIDC_CLIENT_ID", "idiotencloud-web"),
    webClientSecret: env("WEB_OIDC_CLIENT_SECRET"),
    /** Optional ein weiterer vertraulicher Client (z. B. Test-Client der Echt-Tests); Refresh-Tokens gelten nur beim ausstellenden Client */
    extraClientId: env("GRAPH_SESSION_EXTRA_CLIENT_ID"),
    extraClientSecret: env("GRAPH_SESSION_EXTRA_CLIENT_SECRET"),
    /** Gemeinsames Geheimnis für /internal/v1/sessions… (Kopf X-Graph-Internal-Secret) */
    internalSecret: env("GRAPH_INTERNAL_SECRET"),
    /**
     * Leerlaufzeit in Sekunden – muss zur Keycloak-Leerlaufzeit (SSO Session Idle) passen. Liegt die letzte eigene
     * Aktivität des Benutzers länger zurück, frischen Hintergrund- und App-Zugriffe nicht mehr auf (sie verlängern die
     * Sitzung nie). Standard 1800 = Realm-Wert.
     */
    idleSeconds: num("SESSION_IDLE_SECONDS", 1800),
  },
  /**
   * Assistent (opencode-Weiche, assistant/hub.ts): je Benutzer ein opencode-Prozess auf 127.0.0.1, MCP-Zugang an die
   * Sitzung gebunden. Ohne ASSISTANT_OPENCODE_BIN ist der Assistent aus (503).
   */
  assistant: {
    /** Pfad zu opencode (neueste Version, z. B. aus npm opencode-ai) */
    opencodeBin: env("ASSISTANT_OPENCODE_BIN"),
    /** Wurzel der Benutzerverzeichnisse (Verlauf, Arbeitsverzeichnis); bei mehreren Instanzen nicht teilen (offen) */
    dataDir: env("ASSISTANT_DATA_DIR", "./data/assistant"),
    /** MCP-Adresse der Graph, wie opencode sie erreicht (Standard: diese Instanz auf 127.0.0.1) */
    mcpUrl: env("ASSISTANT_MCP_URL"),
    /** Leerlauf, nach dem der Prozess eines Benutzers beendet wird */
    idleSeconds: num("ASSISTANT_IDLE_SECONDS", 900),
    maxProcesses: num("ASSISTANT_MAX_PROCESSES", 20),
    /** Eigene Endpunkte in privaten Netzen nur für diese Hosts (Komma-Liste, z. B. ollama.lan) */
    allowedHosts: env("ASSISTANT_ALLOWED_HOSTS").split(",").map((s) => s.trim()).filter(Boolean),
    /**
     * "Claude (eigenes Abo)": Pfad zum echten Claude-Code-Programm (neueste Version aus npm @anthropic-ai/claude-code).
     * Ohne Angabe ist der Anbieter aus. Jede Person meldet sich selbst über Anthropics eigenen Ablauf an; die Graph fasst
     * das Token nie an (assistant/claude-account.ts).
     */
    claudeBin: env("ASSISTANT_CLAUDE_BIN"),
    /** Modelle für den Modellwähler (Aliase der CLI, Komma-Liste) */
    claudeModels: env("ASSISTANT_CLAUDE_MODELS", "opus,sonnet,haiku").split(",").map((s) => s.trim()).filter(Boolean),
    /** Pseudo-Terminal für `claude auth login`: script (util-linux, Standard) oder none */
    claudePty: env("ASSISTANT_CLAUDE_PTY", "script") === "none" ? ("none" as const) : ("script" as const),
    /**
     * Läufer (assistant/laeufer.ts): eigener Container ohne die Geheimnisse der Graph, der opencode und Claude Code je
     * Person unter eigenem Betriebssystem-Benutzer startet. Mit Adresse (z. B. http://laeufer:8090) startet die Graph
     * selbst kein Fremdprogramm mehr; ohne startet sie lokal (Entwicklung, Tests). Das Geheimnis gilt nur für diese
     * Schnittstelle (mindestens 32 Zeichen).
     */
    runnerUrl: strip(env("ASSISTANT_RUNNER_URL")),
    runnerSecret: env("ASSISTANT_RUNNER_SECRET"),
  },
  /**
   * MCP-Clients mit eigener Anmeldung (Claude Code, claude.ai-Connector): Scopes, die sie bei Keycloak anfordern sollen
   * (OAuth Protected Resource Metadata, mcp/route.ts). Der Client-Scope idiotencloud-graph trägt die Audience der Graph.
   * Ohne "openid": Keycloaks Selbstregistrierung (Richtlinie Allowed Client Scopes) lehnt es als unbekannten Scope ab.
   */
  mcpScopes: env("MCP_OAUTH_SCOPES", "idiotencloud-graph").split(" ").filter(Boolean),
  /** Öffentlicher Keycloak-Client für den claude.ai-Connector (tools/keycloak/claude-connector.sh) */
  mcpClaudeClientId: env("MCP_CLAUDE_CLIENT_ID", "idiotencloud-claude"),
  /** Zwischendateien grosser Mail-Anhänge (mail/upload.ts); bei mehreren Instanzen ein gemeinsames Volume */
  mailUploadDir: env("MAIL_UPLOAD_DIR"),
  /** Webhook-Abos (gelesen in lib/subscription-watcher.ts und lib/subscriptions.ts; hier zur Übersicht) */
  subscriptions: {
    /** Abstand der Abgleich-Runden in Sekunden */
    pollSeconds: num("SUBSCRIPTION_POLL_SECONDS", 60),
    /** so lange werden fehlgeschlagene Zustellungen wiederholt */
    retryHours: num("SUBSCRIPTION_RETRY_HOURS", 4),
    /** Zeitlimit je Zustellung an die notificationUrl */
    deliveryTimeoutMs: num("SUBSCRIPTION_DELIVERY_TIMEOUT_MS", 10_000),
  },
};

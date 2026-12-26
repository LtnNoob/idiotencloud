// Betrieb: echte Dienstzugänge + SQL-Server-Ablage verdrahten, dann lauschen. Tests nutzen buildApp() mit Attrappen.
import { buildApp } from "./app.js";
import { realmKeys, verifyAccessToken } from "./auth.js";
import { config } from "./config.js";
import { SESSION_NS, UserSessions, onUserSessionEnded, setUserSessions } from "./lib/sessions.js";
import { mailDauerZugang } from "./lib/einstellungen.js";
import { setMailZugangBetrieb } from "./backend/mailzugang.js";
import { Vault } from "./lib/vault.js";
import { RealServices, missingConfig } from "./backend/real.js";
import { registerServiceProbes } from "./backend/probes.js";
import { addReadinessCheck } from "./lib/health.js";
import { MssqlKv, hasMssql } from "./lib/mssqlstore.js";
import { setServices } from "./lib/services.js";
import { setKvStore } from "./lib/store.js";
import { startSubscriptionWatcher } from "./lib/subscription-watcher.js";
import { startLifecycle } from "./lifecycle/runtime.js";
import { resolve } from "node:path";
import { AssistantHub, setAssistantHub } from "./assistant/hub.js";
import { AssistantKeys } from "./assistant/keys.js";
import { ClaudeAccount } from "./assistant/claude-account.js";
import { FernStarter } from "./assistant/laeufer-client.js";
import { setGrantLog } from "./mcp/grants.js";

const missing = missingConfig();
if (missing.length) {
  console.error(`Einstellungen fehlen: ${missing.join(", ")}`);
  process.exit(1);
}

const app = await buildApp();

let store: MssqlKv | undefined;
if (hasMssql(config.mssql)) {
  store = await MssqlKv.connect(config.mssql);
  setKvStore(store); // auch Webhook-Abos (KvSubscriptionStore ist Standard) liegen damit in SQL Server
  addReadinessCheck("mssql", () => store!.ping());
} else {
  app.log.warn("MSSQL_URL/MSSQL_HOST fehlt: Ablage im Arbeitsspeicher (nur Entwicklung, Upload-Sitzungen/Abos gehen bei Neustart verloren)");
}

const real = new RealServices(config, { log: (msg, extra) => (/fehler/.test(msg) ? app.log.warn(extra ?? {}, msg) : app.log.info(extra ?? {}, msg)) });
setServices(real);

// Mail-Zugang je Anmeldung (backend/mailzugang.ts): Passwörter beendeter Anmeldungen löschen – sofort beim Abmelden
// über die Graph, sonst im Takt; ist der Dauer-Zugang aus, liegen auch keine Dauer-Passwörter mehr herum.
setMailZugangBetrieb({ zugaenge: real.zugaenge, dauerPasswoerterEntfernen: (anlass) => real.dauerPasswoerterEntfernen(anlass) });
onUserSessionEnded(async (userId, sid, anlass) => { await real.zugaenge.beendeSitzung(userId, sid, anlass); });
const mailZugangTakt = setInterval(() => { void real.zugaenge.raeumeAuf().catch((e: Error) => app.log.warn({ grund: e.message }, "mail-zugang fehler")); }, 5 * 60_000);
mailZugangTakt.unref();
void (async () => {
  if (!(await mailDauerZugang())) await real.dauerPasswoerterEntfernen("start, dauer-zugang aus");
  await real.zugaenge.raeumeAuf();
})().catch((e: Error) => app.log.warn({ grund: e.message }, "mail-zugang fehler"));

// Benutzer-Sitzungen: im Namen eines Benutzers nur, solange er angemeldet ist (Web-Client und optional ein weiterer
// Client); kein Hintergrundjob – aufgefrischt wird nur bei Bedarf
const s = config.sessions;
setUserSessions(new UserSessions({
  issuer: config.oidc.issuer,
  audience: config.oidc.audience,
  clients: [
    { id: s.webClientId, secret: s.webClientSecret },
    ...(s.extraClientId && s.extraClientSecret ? [{ id: s.extraClientId, secret: s.extraClientSecret }] : []),
  ],
  vault: new Vault(config.vaultKey, SESSION_NS),
  verify: verifyAccessToken,
  keys: realmKeys,
  idleMs: s.idleSeconds * 1000,
  log: (msg, extra) => (/verworfen|fehler/.test(msg) ? app.log.warn(extra ?? {}, msg) : app.log.info(extra ?? {}, msg)),
}));

// Assistent: opencode-Weiche (je Benutzer ein Prozess) und MCP-Zugänge; ohne ASSISTANT_OPENCODE_BIN aus
const logInfoWarn = (msg: string, extra?: Record<string, unknown>) => (/fehler|verweigert|abgelehnt/.test(msg) ? app.log.warn(extra ?? {}, msg) : app.log.info(extra ?? {}, msg));
setGrantLog(logInfoWarn);
let hub: AssistantHub | undefined;
if (config.assistant.opencodeBin && config.vaultKey) {
  const passEnv = ["NODE_EXTRA_CA_CERTS", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy"];
  // Betrieb: Fremdprogramme startet der Läufer (eigener Container, eigener Benutzer je Person), nie die Graph selbst.
  // Adresse ohne brauchbares Geheimnis ist ein Einrichtungsfehler: dann lieber nicht starten als unbemerkt lokal.
  if (config.assistant.runnerUrl && config.assistant.runnerSecret.length < 32) {
    console.error("ASSISTANT_RUNNER_URL ist gesetzt, aber ASSISTANT_RUNNER_SECRET fehlt oder ist zu kurz (mindestens 32 Zeichen)");
    process.exit(1);
  }
  const starter = config.assistant.runnerUrl ? new FernStarter({ url: config.assistant.runnerUrl, secret: config.assistant.runnerSecret }) : undefined;
  app.log.info(starter ? `Assistent: Programme laufen im Läufer (${config.assistant.runnerUrl})` : "ASSISTANT_RUNNER_URL fehlt: Assistent startet Programme lokal im eigenen Prozessraum (nur Entwicklung)");
  // "Claude (eigenes Abo)": nur mit ASSISTANT_CLAUDE_BIN
  const claude = config.assistant.claudeBin
    ? new ClaudeAccount({ command: config.assistant.claudeBin, dataDir: resolve(config.assistant.dataDir), models: config.assistant.claudeModels, pty: config.assistant.claudePty, passEnv, starter, log: logInfoWarn })
    : undefined;
  if (!claude) app.log.info("ASSISTANT_CLAUDE_BIN fehlt: Claude (eigenes Abo) aus");
  hub = new AssistantHub({
    claude,
    starter,
    command: config.assistant.opencodeBin,
    dataDir: resolve(config.assistant.dataDir),
    mcpUrl: config.assistant.mcpUrl || `http://127.0.0.1:${config.port}/mcp`,
    keys: new AssistantKeys({ vaultKey: config.vaultKey, allowedHosts: config.assistant.allowedHosts, log: logInfoWarn }),
    idleMs: config.assistant.idleSeconds * 1000,
    maxProcesses: config.assistant.maxProcesses,
    passEnv,
    log: logInfoWarn,
  });
  setAssistantHub(hub);
} else {
  app.log.info("ASSISTANT_OPENCODE_BIN oder GRAPH_VAULT_KEY fehlt: Assistent aus");
}

// Abgleich der Webhook-Abos (Änderungen von außen); mehrere Instanzen sperren sich über putIfAbsent im KvStore
const stopWatcher = startSubscriptionWatcher({ log: (m, x) => app.log.info(x ?? {}, m) });

// Benutzer-Lebenszyklus (AD -> Mailcow); ohne LDAP-Zugang aus, Standard LIFECYCLE_MODE=trocken (nur Plan)
const lifecycle = startLifecycle({ log: (l) => app.log.info(l) });

// Dienstzustand fürs Admin Center (je Dienst eine Probe, lib/health.ts)
registerServiceProbes(config, { services: real, ping: store ? () => store!.ping() : undefined, writer: () => lifecycle.runtime?.writer });

// JWKS: ein Erfolg gilt eine Minute. Der Abruf über auth.wolke.example hing im RZ gelegentlich > 4 s (1808 von ~29.000
// Prüfungen in 5 Tagen, gemessen 25.11.2026) – das machte /readyz rot, obwohl die Anmeldung mit den zwischengespeicherten
// Schlüsseln lief. Ohne Erfolg innerhalb einer Minute wird wieder abgerufen (8 s).
const jwksUrl = `${config.oidc.issuer.replace(/\/$/, "")}/protocol/openid-connect/certs`;
let jwksOkAt = 0;
addReadinessCheck("jwks", async () => {
  if (Date.now() - jwksOkAt < 60_000) return;
  const r = await fetch(jwksUrl, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`JWKS HTTP ${r.status}`);
  const j = (await r.json()) as { keys?: unknown[] };
  if (!j.keys?.length) throw new Error("JWKS ohne Schlüssel");
  jwksOkAt = Date.now();
});

await app.listen({ port: config.port, host: config.host });

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  // Auch wenn das Schließen scheitert, endet der Prozess (sonst hinge er bis zum SIGKILL).
  process.on(sig, () => {
    stopWatcher();
    lifecycle.stop();
    void (async () => {
      await hub?.close().catch(() => {});
      await app.close().catch(() => {});
      await store?.close().catch(() => {});
    })().finally(() => process.exit(0));
  });
}

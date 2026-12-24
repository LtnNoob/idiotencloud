import Fastify from "fastify";
import swagger from "@fastify/swagger";
import { randomUUID } from "node:crypto";
import { config } from "./config.js";
import { sendError, NotFound } from "./errors.js";
import { routeModules } from "./routes/index.js";
import { installThrottle } from "./lib/throttle.js";
import { installPermissions } from "./lib/permissions.js";
import { readiness } from "./lib/health.js";
import { touchUserActivity } from "./lib/sessions.js";
import { batchRoutes } from "./routes/batch.js";
import { searchRoutes } from "./routes/search.js";
import { subscriptionRoutes } from "./routes/subscriptions.js";
import { internalRoutes } from "./routes/internal.js";
import { copilotRoutes } from "./assistant/routes.js";
import { mcpRoutes } from "./mcp/route.js";
import { isInnerRequest, setInnerApp } from "./mcp/inner.js";
import { setExternalMailLog } from "./mail/external.js";
import { fernRoutes } from "./fern/routes.js";
import { tunnelRoutes } from "./tunnel/routes.js";

export async function buildApp() {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? "info", redact: ["req.headers.authorization"] },
    genReqId: (req) => (req.headers["client-request-id"] as string) || randomUUID(),
    requestIdHeader: false,
    maxParamLength: 1000, // lange Laufwerks-, Element- und Nachrichten-IDs
    // X-Forwarded-For nur von den benannten Proxys (TRUST_PROXY); ohne Angabe gilt die Gegenstelle der Verbindung
    trustProxy: config.trustProxy,
  });

  // Prüfprotokoll der weiteren E-Mail-Konten (greppbar "fremdkonto …", nie mit Zugangsdaten)
  setExternalMailLog((msg, extra) => (/abgelehnt|fehler|gedrosselt/.test(msg) ? app.log.warn(extra ?? {}, msg) : app.log.info(extra ?? {}, msg)));

  app.addHook("onSend", async (req, reply) => {
    reply.header("request-id", req.id);
    // Inhalte aus fremder Hand (Anhänge, Dateien) tragen einen fremdbestimmten Content-Type: nie erraten lassen
    reply.header("x-content-type-options", "nosniff");
  });
  // eigene Aktivität des Benutzers (delegiertes Token, auch über die Web-Oberfläche) für seine Sitzung vermerken;
  // Anwendungen, Webhook-Abgleiche und Upload-Fragmente ohne Anmeldung haben keinen solchen Aufrufer.
  // Innere Anfragen der MCP-Werkzeuge (Assistent) zählen NICHT: sie dürfen die Sitzung nicht am Leben halten.
  app.addHook("onResponse", async (req) => {
    if (req.caller && !isInnerRequest(req)) void touchUserActivity(req.caller);
  });

  await app.register(swagger, {
    openapi: {
      info: {
        title: "IdiotenCloud Graph",
        version: "0.1.0",
        description: "One API for all IdiotenCloud services (paths and resource shapes follow Microsoft Graph for interoperability). Independent project: not a Microsoft product and not affiliated with or endorsed by Microsoft.",
      },
      servers: [{ url: config.publicUrl }],
      components: { securitySchemes: { bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" } } },
    },
  });

  app.setErrorHandler((err, req, reply) => sendError(req, reply, err));
  // Drosselung: ohne Authorization-Kopf je Adresse (vor der Anmeldung), sonst nach der Token-Prüfung je Aufrufer
  const throttle = installThrottle(app);
  installPermissions(app, throttle);
  app.setNotFoundHandler((req, reply) => sendError(req, reply, NotFound()));

  // lebt (ohne Abhängigkeiten) / bereit (Postgres, JWKS … laut lib/health.ts)
  app.get("/healthz", { schema: { hide: true } }, async () => ({ status: "ok" }));
  // /readyz ist öffentlich: nach aussen je Prüfung nur "ok"/"nicht bereit"; die Fehlertexte (interne Hostnamen …) gehen
  // ins Log. Das Ergebnis gilt einige Sekunden (lib/health.ts), damit nicht jeder Aufruf die Prüfungen auslöst.
  app.get("/readyz", { schema: { hide: true } }, async (req, reply) => {
    const r = await readiness();
    if (r.fresh) for (const [pruefung, grund] of Object.entries(r.details)) req.log.warn({ pruefung, grund }, "readyz: Prüfung fehlgeschlagen");
    return reply.code(r.ok ? 200 : 503).send({ status: r.ok ? "ok" : "nicht bereit", checks: r.checks });
  });
  app.get("/openapi.json", { schema: { hide: true } }, async () => app.swagger());

  for (const m of routeModules) await app.register(m);
  await app.register(batchRoutes);
  await app.register(searchRoutes);
  await app.register(subscriptionRoutes);
  // Assistent (opencode-Weiche, /v1.0/copilot/…) und die Graph als MCP-Server (/mcp)
  await app.register(copilotRoutes);
  await app.register(mcpRoutes);
  // Meine Sitzungen: eigene Claude-Code-Sitzungen über den Begleiter (fern/routes.ts, /v1.0/me/companions, /companion/v1)
  await app.register(fernRoutes);
  // Tunnel zum Cloud-Rechner: Relais zwischen Browser und Pförtner im LAN (tunnel/routes.ts, /v1.0/me/tunnel, /tunnel/v1)
  await app.register(tunnelRoutes);
  // interne Schnittstelle (Benutzer-Sitzungen, Back-Channel-Logout), kein Graph-Pfad
  await app.register(internalRoutes);
  setInnerApp(app);
  return app;
}

// Dienstzustand wie Microsoft Graph (/admin/serviceAnnouncement/healthOverviews): je angebundenem Dienst
// (Keycloak, Mailcow, SOGo, OpenCloud, AD, SQL Server) eine Probe, zwischengespeichert (lib/health.ts).
// Nur für Verwaltung: delegiert Mitglied einer Admin-Gruppe (GRAPH_ADMIN_GROUPS), Anwendung mit ServiceHealth.Read.All.
import type { FastifyInstance } from "fastify";
import type { Caller } from "../auth.js";
import { Forbidden, NotFound } from "../errors.js";
import { auth } from "../files/runtime.js";
import { serviceHealth, type ServiceHealth } from "../lib/health.js";
import { readSettings } from "../lifecycle/settings.js";

function requireServiceHealth(caller: Caller) {
  if (caller.app) {
    if (caller.app.roles.includes("ServiceHealth.Read.All")) return;
    throw Forbidden();
  }
  const wanted = new Set(readSettings().adminGroups.map((g) => g.toLowerCase()));
  if (caller.groups.some((g) => wanted.has(g.replace(/^.*\//, "").toLowerCase()))) return;
  throw Forbidden();
}

const view = (h: ServiceHealth) => ({
  id: h.id,
  service: h.service,
  status: h.status,
  "@idiotencloud.product": h.product,
  "@wolke.exampletail": h.detail,
  "@idiotencloud.latencyMs": h.latencyMs,
  "@idiotencloud.checkedDateTime": h.checkedDateTime,
});

export async function adminRoutes(app: FastifyInstance) {
  const tag = (summary: string) => ({ schema: { summary, tags: ["Service health"], security: [{ bearer: [] }] } });

  app.get("/v1.0/admin/serviceAnnouncement/healthOverviews", tag("Health of the connected services"), async (req) => {
    requireServiceHealth(await auth(req));
    const rows = await serviceHealth();
    const bad = rows.filter((r) => r.status !== "serviceOperational");
    if (bad.length) req.log.warn({ gestoert: bad.map((r) => `${r.id}=${r.status}`) }, "dienstzustand nicht in ordnung");
    return { "@odata.context": "$metadata#admin/serviceAnnouncement/healthOverviews", value: rows.map(view) };
  });

  app.get("/v1.0/admin/serviceAnnouncement/healthOverviews/:id", tag("Health of one connected service"), async (req) => {
    requireServiceHealth(await auth(req));
    const id = (req.params as { id: string }).id;
    const row = (await serviceHealth()).find((r) => r.id.toLowerCase() === id.toLowerCase());
    if (!row) throw NotFound();
    return { "@odata.context": "$metadata#admin/serviceAnnouncement/healthOverviews/$entity", ...view(row) };
  });
}

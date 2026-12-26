// Dienstzustand wie Microsoft Graph (/admin/serviceAnnouncement/healthOverviews): je angebundenem Dienst
// (Keycloak, Mailcow, SOGo, OpenCloud, AD, SQL Server) eine Probe, zwischengespeichert (lib/health.ts).
// Nur für Verwaltung: delegiert Mitglied einer Admin-Gruppe (GRAPH_ADMIN_GROUPS), Anwendung mit ServiceHealth.Read.All.
import type { FastifyInstance } from "fastify";
import { requireTrustedClient, type Caller } from "../auth.js";
import { mailZugangBetrieb } from "../backend/mailzugang.js";
import { BadRequest, Forbidden, NotFound } from "../errors.js";
import { mailZugang, setMailDauerZugang } from "../lib/einstellungen.js";
import { subscriptionStore } from "../lib/subscriptions.js";
import { isDriveResource } from "../lib/subscription-watcher.js";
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

/** Einstellungen der Installation: nur Menschen aus einer Admin-Gruppe, nur aus der Oberfläche – keine Anwendung. */
function requireAdmin(caller: Caller) {
  if (caller.app) throw Forbidden();
  const wanted = new Set(readSettings().adminGroups.map((g) => g.toLowerCase()));
  if (!caller.groups.some((g) => wanted.has(g.replace(/^.*\//, "").toLowerCase()))) throw Forbidden();
  requireTrustedClient(caller);
}

/** Stand des Mail-Zugangs samt dem, was am Dauer-Zugang hängt (für die Warnung vor dem Umschalten). */
async function mailAccessView() {
  const e = await mailZugang();
  const now = Date.now();
  const abos = (await subscriptionStore().all()).filter((s) => Date.parse(s.expirationDateTime) > now && !isDriveResource(s.resource));
  return {
    "@odata.context": "$metadata#admin/idiotencloud/mailAccess",
    standingAccessEnabled: e.dauerZugang,
    lastModifiedDateTime: e.geaendert ?? null,
    lastModifiedBy: e.von ?? null,
    // Abos auf Mail, Kalender, Kontakte, Aufgaben: ihr Hintergrund-Abgleich läuft ohne Anmeldung einer Person
    subscriptionsNeedingStandingAccess: abos.length,
    sessionPasswords: (await mailZugangBetrieb()?.zugaenge.anzahl()) ?? 0,
  };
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

  // Mail-Zugang der Graph (backend/mailzugang.ts): Standard ist ein App-Passwort je Anmeldung. Der Dauer-Zugang (ein
  // Passwort je Postfach, das ohne Anmeldung gilt) ist aus und lässt sich hier einschalten – nur mit ausdrücklicher
  // Bestätigung der Warnung (acknowledgeRisk), damit ihn niemand nebenbei oder per Skript anschaltet.
  const mtag = (summary: string) => ({ schema: { summary, tags: ["Administration"], security: [{ bearer: [] }] } });
  app.get("/v1.0/admin/idiotencloud/mailAccess", mtag("Mail access mode of the Graph (per sign-in or standing)"), async (req) => {
    requireAdmin(await auth(req));
    return mailAccessView();
  });

  app.patch("/v1.0/admin/idiotencloud/mailAccess", mtag("Switch the standing mail access on or off"), async (req) => {
    const c = await auth(req);
    requireAdmin(c);
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (typeof b.standingAccessEnabled !== "boolean") throw BadRequest("request.missingOrInvalid", { name: "standingAccessEnabled" });
    const vorher = (await mailZugang()).dauerZugang;
    if (b.standingAccessEnabled && !vorher && b.acknowledgeRisk !== true) throw BadRequest("admin.standingAccessNeedsAck");
    if (b.standingAccessEnabled !== vorher) {
      await setMailDauerZugang(b.standingAccessEnabled, c.username);
      req.log.warn({ einstellung: "mailZugang.dauerZugang", wert: b.standingAccessEnabled, von: c.username }, "einstellung geändert");
      const betrieb = mailZugangBetrieb();
      // Aufräumen im Hintergrund: aus -> Dauer-Passwörter aller Postfächer weg; ein -> Passwörter je Anmeldung weg
      if (betrieb) {
        void (b.standingAccessEnabled ? betrieb.zugaenge.entferneAlleSitzungen("dauer-zugang eingeschaltet") : betrieb.dauerPasswoerterEntfernen("dauer-zugang ausgeschaltet"))
          .catch((e: Error) => req.log.warn({ grund: e.message }, "mail-zugang fehler"));
      }
    }
    return mailAccessView();
  });
}

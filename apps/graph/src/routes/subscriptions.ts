// /v1.0/subscriptions – anlegen (mit Validierung), auflisten, lesen, verlängern, erneut berechtigen, löschen.
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { authenticate } from "../auth.js";
import { StandingAccessRequired } from "../backend/mailzugang.js";
import { config } from "../config.js";
import { BadRequest, GraphError, NotFound } from "../errors.js";
import { webhookHostProblem } from "../lib/netguard.js";
import { authorize } from "../lib/permissions.js";
import { servicesIfSet } from "../lib/services.js";
import { baselineSubscription, isDriveResource, mailboxOf, parseResource, resourcePath } from "../lib/subscription-watcher.js";
import { maxMinutesFor, removeSubscription, subscriptionStore, validateEndpoint, type Subscription } from "../lib/subscriptions.js";

const TYPES = new Set(["created", "updated", "deleted"]);
/** Höchstzahl gleichzeitig aktiver Abos je Benutzer bzw. Anwendung */
export const MAX_SUBSCRIPTIONS = 100;

function checkExpiry(v: unknown, resource: string) {
  const t = Date.parse(String(v));
  const max = maxMinutesFor(resource);
  if (!Number.isFinite(t)) throw BadRequest("request.invalidValue", { name: "expirationDateTime" });
  if (t <= Date.now()) throw BadRequest("subs.expirationPast");
  if (t > Date.now() + max * 60_000) throw BadRequest("subs.expirationTooFar", { max });
  return new Date(t).toISOString();
}

function checkUrl(name: string, url: string) {
  let u: URL;
  try { u = new URL(url); } catch { throw BadRequest("subs.invalidUrl", { name }); }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && process.env.ALLOW_HTTP_WEBHOOKS === "1")) throw BadRequest("subs.httpsRequired", { name });
  // Netzschutz (F-16): keine privaten/lokalen Ziele; die Prüfung beim Verbinden (webhookFetch) deckt DNS-Namen ab
  if (webhookHostProblem(url)) throw BadRequest("subs.privateUrl", { name });
}

/** Ausgabe wie Graph: alle Felder der subscription-Ressource, interne Felder entfernt. */
const out = (s: Subscription) => ({
  "@odata.context": `${config.publicUrl}/v1.0/$metadata#subscriptions/$entity`,
  id: s.id,
  resource: s.resource,
  applicationId: s.applicationId ?? null,
  changeType: s.changeType,
  clientState: s.clientState ?? null,
  notificationUrl: s.notificationUrl,
  notificationQueryOptions: null,
  lifecycleNotificationUrl: s.lifecycleNotificationUrl ?? null,
  expirationDateTime: s.expirationDateTime,
  creatorId: s.creatorId,
  includeResourceData: false,
  latestSupportedTlsVersion: s.latestSupportedTlsVersion,
  encryptionCertificate: null,
  encryptionCertificateId: null,
  notificationUrlAppId: null,
});

export async function subscriptionRoutes(app: FastifyInstance) {
  const tags = ["Change notifications"];
  const security = [{ bearer: [] }];

  app.post("/v1.0/subscriptions", { schema: { summary: "Create a subscription", tags, security } }, async (req, reply) => {
    const c = await authenticate(req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    for (const k of ["changeType", "notificationUrl", "resource", "expirationDateTime"]) if (!b[k]) throw BadRequest("request.missing", { name: k });
    // Zeichenketten erzwingen: ein Array ["users/x/messages"] würde von String() zur selben Ressource, an jeder Prüfung vorbei
    for (const k of ["changeType", "notificationUrl", "resource"]) if (typeof b[k] !== "string") throw BadRequest("request.mustBeString", { name: k });
    const types = String(b.changeType).split(",").map((x) => x.trim());
    if (!types.every((t) => TYPES.has(t))) throw BadRequest("subs.changeType");
    const resource = b.resource as string;
    // weitere E-Mail-Konten: kein Abgleich mit fremden Servern (IDLE je Konto) – noch nicht gebaut, siehe docs/LUECKEN.md
    if (/(^|\/)externalMailAccounts(\/|\(|$)/i.test(resource)) throw BadRequest("subs.externalNotSupported");
    // Berechtigt wird genau die Ressource, die gespeichert und später abgeglichen wird – in der Zerlegung des Abgleichs
    let parsed: ReturnType<typeof parseResource>;
    try {
      parsed = parseResource(resource);
    } catch {
      parsed = undefined; // kaputte %-Schreibweise
    }
    if (!parsed) throw BadRequest("request.invalidValue", { name: "resource" });
    await authorize(c, "GET", resourcePath(parsed));
    // Abos auf Mail, Kalender, Kontakte, Aufgaben gleicht die Graph im Hintergrund ab – ohne Anmeldung einer Person.
    // Das geht nur mit dem Dauer-Zugang zu Postfächern; ist er aus, sagt es die Graph hier, statt ein Abo anzunehmen,
    // das nie etwas meldet. (Laufwerks-Abos hängen an der Anmeldung bzw. am App-Token und sind nicht betroffen.)
    if (!isDriveResource(resource) && (await servicesIfSet()?.standingMailAccess?.()) === false) throw StandingAccessRequired();
    if (isDriveResource(resource)) {
      // wie Graph: Laufwerke melden nur "updated" an der Wurzel (Einzelheiten über delta)
      if (types.join(",") !== "updated") throw BadRequest("subs.driveOnlyUpdated");
      if (c.app && !/^\/?(v1\.0\/)?users[/(]/i.test(resource)) throw BadRequest("subs.appDrivePath");
    }
    const url = String(b.notificationUrl);
    checkUrl("notificationUrl", url);
    const life = b.lifecycleNotificationUrl ? String(b.lifecycleNotificationUrl) : undefined;
    if (life) checkUrl("lifecycleNotificationUrl", life);
    if (b.clientState && String(b.clientState).length > 128) throw BadRequest("subs.clientStateLength", { max: 128 });
    if (b.includeResourceData === true) throw BadRequest("subs.noResourceData");
    const expirationDateTime = checkExpiry(b.expirationDateTime, resource);
    // Obergrenze je Benutzer bzw. Anwendung: jedes Abo kostet je Abgleich-Runde Verbindungen zu Mail/DAV/Dateien
    const now = Date.now();
    const active = (await subscriptionStore().list(c.id)).filter((x) => Date.parse(x.expirationDateTime) > now).length;
    if (active >= MAX_SUBSCRIPTIONS) throw new GraphError(429, "TooManyRequests", "request.tooMany", { max: MAX_SUBSCRIPTIONS, name: "subscriptions" });
    if (!(await validateEndpoint(url))) throw BadRequest("subs.validationFailed", { name: "notificationUrl" });
    if (life && life !== url && !(await validateEndpoint(life))) throw BadRequest("subs.validationFailed", { name: "lifecycleNotificationUrl" });
    const s: Subscription = {
      id: randomUUID(), ownerId: c.id, creatorId: c.id, resource, changeType: types.join(","),
      notificationUrl: url, lifecycleNotificationUrl: life,
      clientState: b.clientState ? String(b.clientState) : undefined, expirationDateTime,
      applicationId: c.claims.azp as string | undefined, latestSupportedTlsVersion: String(b.latestSupportedTlsVersion ?? "v1_2"),
      owner: { username: c.username, email: c.email, name: c.name, mailbox: mailboxOf(resource), ...(c.app ? { app: c.app } : {}) },
    };
    await subscriptionStore().create(s);
    // Grundstand sofort merken, damit Änderungen bis zum ersten Abgleich nicht verloren gehen
    await baselineSubscription(s);
    return reply.status(201).send(out(s));
  });

  app.get("/v1.0/subscriptions", { schema: { summary: "List subscriptions", tags, security } }, async (req) => {
    const c = await authenticate(req);
    const now = Date.now();
    const list = (await subscriptionStore().list(c.id)).filter((s) => Date.parse(s.expirationDateTime) > now);
    return { "@odata.context": `${config.publicUrl}/v1.0/$metadata#subscriptions`, value: list.map(out) };
  });

  const own = async (req: Parameters<typeof authenticate>[0], id: string) => {
    const c = await authenticate(req);
    const s = await subscriptionStore().get(id);
    if (!s || s.ownerId !== c.id || Date.parse(s.expirationDateTime) <= Date.now()) throw NotFound();
    return s;
  };
  /**
   * Wie own, aber mit erneuter Berechtigung: verlängert oder reaktiviert eine Anwendung ihr Abo, gelten ihre Rollen aus
   * dem Token von jetzt – nicht mehr die vom Anlegen. Fehlt die Rolle inzwischen, gibt es 403 und keine Verlängerung;
   * der Hintergrund-Abgleich arbeitet danach mit dem neuen Stand. Ein Abo überlebt eine entzogene Rolle damit höchstens
   * bis zu seinem Ablauf (checkExpiry).
   */
  const ownFresh = async (req: Parameters<typeof authenticate>[0], id: string) => {
    const s = await own(req, id);
    const c = await authenticate(req);
    if (c.app || s.owner?.app) {
      const parsed = parseResource(s.resource);
      if (!parsed) throw NotFound();
      await authorize(c, "GET", resourcePath(parsed));
      if (s.owner) {
        if (c.app) s.owner.app = c.app;
        else delete s.owner.app;
      }
    }
    return s;
  };

  app.get<{ Params: { id: string } }>("/v1.0/subscriptions/:id", { schema: { summary: "Get a subscription", tags, security } }, async (req) => out(await own(req, req.params.id)));

  app.patch<{ Params: { id: string } }>("/v1.0/subscriptions/:id", { schema: { summary: "Renew a subscription or change its target", tags, security } }, async (req) => {
    const s = await ownFresh(req, req.params.id);
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (!b.expirationDateTime && !b.notificationUrl) throw BadRequest("subs.patchFieldsMissing");
    if (b.notificationUrl) {
      const url = String(b.notificationUrl);
      checkUrl("notificationUrl", url);
      if (!(await validateEndpoint(url))) throw BadRequest("subs.validationFailed", { name: "notificationUrl" });
      s.notificationUrl = url;
    }
    if (b.expirationDateTime) s.expirationDateTime = checkExpiry(b.expirationDateTime, s.resource);
    await subscriptionStore().update(s);
    return out(s);
  });

  // nach reauthorizationRequired: Abo wieder aktivieren (Graph: POST /subscriptions/{id}/reauthorize, 204)
  app.post<{ Params: { id: string } }>("/v1.0/subscriptions/:id/reauthorize", { schema: { summary: "Reauthorize a subscription", tags, security } }, async (req, reply) => {
    const s = await ownFresh(req, req.params.id);
    // Stand bleibt erhalten: der nächste Abgleich meldet, was sich in der Zwischenzeit geändert hat
    s.needsReauth = false;
    await subscriptionStore().update(s); // auch ohne needsReauth: die Rollen der Anwendung sind jetzt die aktuellen
    return reply.status(204).send();
  });

  app.delete<{ Params: { id: string } }>("/v1.0/subscriptions/:id", { schema: { summary: "Delete a subscription", tags, security } }, async (req, reply) => {
    const s = await own(req, req.params.id);
    await removeSubscription(s.id);
    return reply.status(204).send();
  });
}

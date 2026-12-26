// Dateien (OneDrive/SharePoint-Drives) im Schema von Microsoft Graph auf OpenCloud (LibreGraph + WebDAV + TUS).
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  dispatch, getDrive, getMyDrive, listDrives, monitorStatus, searchDrive, uploadFragment, type DriveSelector,
} from "../files/drive.js";
import { getSession } from "../files/state.js";
import { GraphError, NotFound } from "../errors.js";
import { registerSearchProvider, type SearchProvider } from "../lib/search.js";

const ANY = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const tag = (summary: string) => ({ schema: { summary, tags: ["Files"], security: [{ bearer: [] }] } });

/** Rest hinter ".../drive/" bzw. "/drives/{id}/" roh aus der URL (Doppelpunkt-Pfade bleiben erhalten). */
function restOf(req: FastifyRequest): string {
  const path = req.url.split("?")[0];
  const m = /^\/v1\.0\/(?:me\/drive|drives\/[^/]+|users\/[^/]+\/drive|groups\/[^/]+\/drive)\/(.*)$/.exec(path);
  return m ? m[1] : "";
}

const SMALL_BODY = 1024 * 1024;
/** Anfragen, deren Körper Dateiinhalt ist: einfacher Upload (…/content, …:/content) und Fragmente einer Upload-Sitzung. */
function isUpload(req: FastifyRequest): boolean {
  if (req.method !== "PUT") return false;
  const path = req.url.split("?")[0];
  return path.startsWith("/v1.0/uploadSessions/") || /[:/]content$/.test(path);
}

export async function filesRoutes(app: FastifyInstance) {
  // Uploads (PUT …/content, PUT /uploadSessions/…) kommen als Datenstrom zum Handler und werden nie ganz in den
  // Arbeitsspeicher gelesen – früher lag jeder Körper bis 260 MB als Buffer vor, wenige gleichzeitige Uploads konnten
  // den Dienst damit zum Stillstand bringen. Alle anderen Körper sind JSON und werden bis 1 MB gelesen.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", (req, payload, done) => {
    if (isUpload(req)) return done(null, payload);
    const teile: Buffer[] = [];
    let n = 0;
    payload.on("data", (c: Buffer) => {
      n += c.length;
      if (n > SMALL_BODY) {
        payload.removeAllListeners("data");
        payload.resume(); // Rest verwerfen, damit die Verbindung sauber endet
        return done(new GraphError(413, "requestTooLarge", "request.bodyTooLarge"));
      }
      teile.push(c);
    });
    payload.once("end", () => { if (n <= SMALL_BODY) done(null, Buffer.concat(teile, n)); });
    payload.once("error", (e) => done(e));
  });

  const run = (sel: (req: FastifyRequest) => DriveSelector) => (req: FastifyRequest, reply: FastifyReply) =>
    dispatch(req, reply, sel(req), restOf(req));
  const p = (req: FastifyRequest) => req.params as Record<string, string>;

  app.get("/v1.0/me/drive", tag("Get the signed-in user's drive"), (req) => getMyDrive(req));
  app.get("/v1.0/me/drives", tag("List accessible drives"), (req) => listDrives(req, "/me/drives"));
  app.get("/v1.0/drives", tag("List drives"), (req) => listDrives(req, "/drives"));
  app.get("/v1.0/drives/:id", tag("Get a drive"), (req) => getDrive(req, { kind: "drive", id: p(req).id }));
  app.get("/v1.0/users/:id/drive", tag("Get a user's drive"), (req) => getDrive(req, { kind: "user", id: p(req).id }));
  app.get("/v1.0/groups/:id/drive", tag("Get a group's drive"), (req) => getDrive(req, { kind: "group", id: p(req).id }));

  app.route({ method: [...ANY], url: "/v1.0/me/drive/*", ...tag("Items in the signed-in user's drive"), handler: run(() => ({ kind: "me" })) });
  app.route({ method: [...ANY], url: "/v1.0/drives/:id/*", ...tag("Items in a drive"), handler: run((r) => ({ kind: "drive", id: p(r).id })) });
  app.route({ method: [...ANY], url: "/v1.0/users/:id/drive/*", ...tag("Items in a user's drive"), handler: run((r) => ({ kind: "user", id: p(r).id })) });
  app.route({ method: [...ANY], url: "/v1.0/groups/:id/drive/*", ...tag("Items in a group's drive"), handler: run((r) => ({ kind: "group", id: p(r).id })) });

  // Upload-Sitzung: vorab berechtigte URL (wie Graph) – die Sitzungs-ID ist das Geheimnis.
  app.route({
    method: ["PUT", "GET", "DELETE"],
    url: "/v1.0/uploadSessions/:sid",
    schema: { summary: "Upload a fragment to an upload session", tags: ["Files"] },
    // unbekannte/abgelaufene Sitzung ablehnen, bevor der Körper (bis 260 MB) gelesen wird
    onRequest: async (req) => {
      if (!(await getSession(p(req).sid))) throw NotFound("upload.sessionUnknown");
    },
    handler: (req, reply) => uploadFragment(req, reply, p(req).sid),
  });
  app.get("/v1.0/monitor/:mid", { schema: { summary: "Get the status of a copy operation", tags: ["Files"] } }, async (req) => monitorStatus(p(req).mid));
  // Dateisuche hängt sich in die gemeinsame Suche (POST /v1.0/search/query) ein
  registerSearchProvider(driveSearch);
}

const driveSearch: SearchProvider = {
  entityTypes: ["driveItem"],
  search: (_caller, query, opts, req) => searchDrive(req, query, opts.from, opts.size),
};

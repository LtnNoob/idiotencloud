// Dateien (OneDrive/SharePoint-Drives) im Schema von Microsoft Graph auf OpenCloud (LibreGraph + WebDAV + TUS).
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  dispatch, getDrive, getMyDrive, listDrives, monitorStatus, searchDrive, uploadFragment, type DriveSelector,
} from "../files/drive.js";
import { getSession } from "../files/state.js";
import { NotFound } from "../errors.js";
import { registerSearchProvider, type SearchProvider } from "../lib/search.js";

const ANY = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const tag = (summary: string) => ({ schema: { summary, tags: ["Files"], security: [{ bearer: [] }] } });

/** Rest hinter ".../drive/" bzw. "/drives/{id}/" roh aus der URL (Doppelpunkt-Pfade bleiben erhalten). */
function restOf(req: FastifyRequest): string {
  const path = req.url.split("?")[0];
  const m = /^\/v1\.0\/(?:me\/drive|drives\/[^/]+|users\/[^/]+\/drive|groups\/[^/]+\/drive)\/(.*)$/.exec(path);
  return m ? m[1] : "";
}

export async function filesRoutes(app: FastifyInstance) {
  // Inhalte kommen roh (beliebiger Content-Type, bis 260 MB); JSON-Körper werden in den Handlern gelesen.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: 260 * 1024 * 1024 }, (_req, body, done) => done(null, body));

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

// Benutzer und Gruppen (Keycloak/AD) im Schema von Microsoft Graph. Lesen über Keycloak; Schreiben ins AD
// mit anschließendem Lebenszyklus-Abgleich (directory/write.ts, lifecycle/).
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  checkMemberGroups, getDirectReports, getGroup, getManager, getPhoto, getUser, groupMembers, lifecycleNotYet, listGroups, listUsers, memberOf,
} from "../directory/service.js";
import { addMember, createGroup, createUser, deleteUser, removeMember, updateUser } from "../directory/write.js";

const tag = (summary: string, t = "Users") => ({ schema: { summary, tags: [t], security: [{ bearer: [] }] } });
const id = (req: FastifyRequest) => (req.params as { id: string }).id;

export async function directoryRoutes(app: FastifyInstance) {
  app.get("/v1.0/users", tag("List users"), (req) => listUsers(req));
  app.get("/v1.0/users/:id", tag("Get a user"), (req) => getUser(req, id(req)));
  app.get("/v1.0/users/:id/memberOf", tag("List a user's direct memberships"), (req) => memberOf(req, id(req)));
  app.get("/v1.0/users/:id/transitiveMemberOf", tag("List a user's transitive memberships"), (req) => memberOf(req, id(req), true));
  app.post("/v1.0/users/:id/checkMemberGroups", tag("Check a user's group memberships"), (req) => checkMemberGroups(req, id(req)));
  app.post("/v1.0/users/:id/getMemberGroups", tag("Get all group IDs of a user"), (req) => checkMemberGroups(req, id(req), true));
  app.get("/v1.0/me/memberOf", tag("List the signed-in user's direct memberships"), (req) => memberOf(req, "me"));
  app.get("/v1.0/me/transitiveMemberOf", tag("List the signed-in user's transitive memberships"), (req) => memberOf(req, "me", true));
  app.post("/v1.0/me/checkMemberGroups", tag("Check the signed-in user's group memberships"), (req) => checkMemberGroups(req, "me"));
  app.post("/v1.0/me/getMemberGroups", tag("Get the signed-in user's group IDs"), (req) => checkMemberGroups(req, "me", true));

  // Profil aus dem AD: Vorgesetzter, direkte Mitarbeiter, Foto (directory/profile.ts)
  for (const [base, who] of [["/v1.0/me", (_req: FastifyRequest) => "me" as const], ["/v1.0/users/:id", (req: FastifyRequest) => id(req)]] as const) {
    app.get(`${base}/manager`, tag("Get the manager (AD)"), (req) => getManager(req, who(req)));
    app.get(`${base}/directReports`, tag("List direct reports (AD)"), (req) => getDirectReports(req, who(req)));
    app.get(`${base}/photo`, tag("Get profile photo metadata (AD thumbnailPhoto)"), async (req) => {
      const { ku, photo } = await getPhoto(req, who(req));
      return {
        "@odata.context": `$metadata#users('${ku.id}')/photo/$entity`,
        "@odata.mediaContentType": photo.type,
        "@odata.mediaEtag": photo.etag,
        id: photo.width && photo.height ? `${photo.width}X${photo.height}` : "default",
        height: photo.height ?? null,
        width: photo.width ?? null,
      };
    });
    app.get(`${base}/photo/$value`, tag("Get profile photo (AD thumbnailPhoto)"), async (req, reply) => {
      const { photo } = await getPhoto(req, who(req));
      reply.header("etag", photo.etag).header("cache-control", "private, max-age=300");
      if (req.headers["if-none-match"] === photo.etag) return reply.status(304).send();
      return reply.type(photo.type).send(photo.bytes);
    });
  }

  app.get("/v1.0/groups", tag("List groups", "Groups"), (req) => listGroups(req));
  app.get("/v1.0/groups/:id", tag("Get a group", "Groups"), (req) => getGroup(req, id(req)));
  app.get("/v1.0/groups/:id/members", tag("List direct members", "Groups"), (req) => groupMembers(req, id(req)));
  app.get("/v1.0/groups/:id/transitiveMembers", tag("List transitive members", "Groups"), (req) => groupMembers(req, id(req), true));

  // Lebenszyklus: Benutzer anlegen/ändern/löschen (AD), Rollen GG-FP-* und ihre Mitglieder
  const lz = (summary: string, t = "Lifecycle") => tag(summary, t);
  app.post("/v1.0/users", lz("Create a user (AD) – the mailbox follows the naming rule"), (req, reply) => createUser(req, reply));
  app.patch("/v1.0/users/:id", lz("Update a user (AD, accountEnabled, password)"), (req, reply) => updateUser(req, reply, id(req)));
  app.delete("/v1.0/users/:id", lz("Delete a user (AD) – the mailbox is locked, never deleted"), (req, reply) => deleteUser(req, reply, id(req)));
  app.post("/v1.0/groups", lz("Create a role GG-FP-<localpart> – a shared mailbox follows"), (req, reply) => createGroup(req, reply));
  app.post("/v1.0/groups/:id/members/$ref", lz("Add a member to a role (access + send as)"), (req, reply) => addMember(req, reply, id(req)));
  app.delete("/v1.0/groups/:id/members/:mid/$ref", lz("Remove a member from a role"), (req, reply) =>
    removeMember(req, reply, id(req), (req.params as { mid: string }).mid),
  );

  // Noch nicht freigeschaltet
  const nyi = tag("Not implemented yet (501)", "Lifecycle");
  app.patch("/v1.0/groups/:id", nyi, lifecycleNotYet);
  app.delete("/v1.0/groups/:id", nyi, lifecycleNotYet);
  app.post("/v1.0/groups/:id/owners/$ref", nyi, lifecycleNotYet);
  app.delete("/v1.0/groups/:id/owners/:mid/$ref", nyi, lifecycleNotYet);
}

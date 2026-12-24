// /me – Profil des angemeldeten Benutzers im Schema von Microsoft Graph (user).
import type { FastifyInstance } from "fastify";
import { authenticate, type Caller } from "../auth.js";
import { meProfile } from "../directory/service.js";

export function userFromCaller(c: Caller) {
  return {
    "@odata.context": "$metadata#users/$entity",
    id: c.id,
    userPrincipalName: c.email ?? c.username,
    onPremisesSamAccountName: c.username,
    displayName: c.name ?? c.username,
    givenName: c.givenName ?? null,
    surname: c.familyName ?? null,
    mail: c.email ?? null,
    businessPhones: [],
    preferredLanguage: "de-DE",
  };
}

const userSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    userPrincipalName: { type: "string" },
    onPremisesSamAccountName: { type: "string" },
    displayName: { type: "string" },
    givenName: { type: ["string", "null"] },
    surname: { type: ["string", "null"] },
    mail: { type: ["string", "null"] },
    businessPhones: { type: "array", items: { type: "string" } },
    preferredLanguage: { type: "string" },
    jobTitle: { type: ["string", "null"] },
    department: { type: ["string", "null"] },
    officeLocation: { type: ["string", "null"] },
    companyName: { type: ["string", "null"] },
    mobilePhone: { type: ["string", "null"] },
  },
} as const;

export async function meRoutes(app: FastifyInstance) {
  app.get(
    "/v1.0/me",
    {
      schema: {
        summary: "Get the signed-in user's profile",
        tags: ["Users"],
        security: [{ bearer: [] }],
        response: { 200: userSchema },
      },
    },
    async (req) => {
      const c = await authenticate(req);
      // Profil aus dem AD (jobTitle, department, Telefone …), wenn eingerichtet; sonst null wie bei Graph
      return { ...userFromCaller(c), ...(await meProfile(req, c.id)) };
    },
  );
}

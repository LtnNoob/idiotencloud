// Freigaben der Person für Werkzeuge angeschlossener MCP-Clients (mcp/pending.ts) – IdiotenCloud-Erweiterung, Microsoft
// Graph kennt das nicht:
//   GET  /v1.0/me/approvals               wartende Vorgänge (mit vollem Inhalt), darunter die letzten erledigten
//   GET  /v1.0/me/approvals/count         Zahl der wartenden Vorgänge (Zähler der Oberfläche)
//   POST /v1.0/me/approvals/{id}/approve  erlauben: der Server führt die gespeicherten Argumente aus
//   POST /v1.0/me/approvals/{id}/decline  ablehnen
// Nur delegiert, nur die Person selbst, nur mit dem Token eines vertrauten interaktiven Clients (auth.ts
// requireTrustedClient): mit dem Token eines Connectors oder eigenen MCP-Clients lässt sich keine Anfrage bestätigen –
// auch nicht die eigene. Über /mcp ist nichts davon erreichbar (kein Werkzeug führt hierher).
import type { FastifyInstance, FastifyRequest } from "fastify";
import { authenticate, requireTrustedClient, type Caller } from "../auth.js";
import { GraphError, NotFound, spracheDerAnfrage } from "../errors.js";
import { APPROVAL_ID, approvalView, decideApproval, listApprovals, pendingCount } from "../mcp/pending.js";

// Tag wie beim Assistenten und der Connector-Anleitung (dort gehören die angeschlossenen Clients hin)
const TAG = "Assistant";

async function person(req: FastifyRequest): Promise<Caller> {
  const caller = await authenticate(req);
  if (caller.app) throw new GraphError(403, "ErrorAccessDenied", "auth.delegatedOnly");
  requireTrustedClient(caller);
  return caller;
}

const field = { type: "object", properties: { name: { type: "string" }, value: { type: "string" } } } as const;
const approval = {
  type: "object",
  properties: {
    id: { type: "string" },
    tool: { type: "string" },
    state: { type: "string", enum: ["pending", "approved", "declined", "expired", "executed", "failed"] },
    client: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } },
    createdDateTime: { type: "string" },
    expiresDateTime: { type: "string" },
    decidedDateTime: { type: ["string", "null"] },
    reason: { type: ["string", "null"] },
    summary: { type: "array", items: field },
    truncated: { type: "boolean" },
    result: { type: ["object", "null"], properties: { text: { type: "string" }, isError: { type: "boolean" } } },
  },
} as const;
const schema = (summary: string, response?: object) => ({ schema: { summary, tags: [TAG], security: [{ bearer: [] }], ...(response ? { response: { 200: response } } : {}) } });

export async function approvalRoutes(app: FastifyInstance) {
  app.get("/v1.0/me/approvals", schema("List approval requests of connected MCP clients (pending first)", { type: "object", properties: { value: { type: "array", items: approval } } }), async (req) => {
    const c = await person(req);
    return { value: (await listApprovals(c.id)).map(approvalView) };
  });

  app.get("/v1.0/me/approvals/count", schema("Number of pending approval requests", { type: "object", properties: { pending: { type: "integer" } } }), async (req) => {
    const c = await person(req);
    return { pending: await pendingCount(c.id) };
  });

  const decide = (allow: boolean) => async (req: FastifyRequest<{ Params: { id: string } }>) => {
    const c = await person(req);
    if (!APPROVAL_ID.test(req.params.id)) throw NotFound("mcp.approvalNotFound");
    // ausgeführt wird mit dem Token dieser (vertrauten) Web-Sitzung, über dieselben Routen und Prüfungen wie sonst
    const r = await decideApproval(c.id, req.params.id, allow, { token: async () => c.token, language: spracheDerAnfrage(req) });
    return approvalView(r);
  };
  app.post<{ Params: { id: string } }>("/v1.0/me/approvals/:id/approve", schema("Approve a request: the server executes exactly the stored arguments", approval), decide(true));
  app.post<{ Params: { id: string } }>("/v1.0/me/approvals/:id/decline", schema("Decline a request", approval), decide(false));
}

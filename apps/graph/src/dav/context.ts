// Gemeinsames für Kalender-, Kontakt- und Aufgaben-Routen: Anmeldung, Adapterwahl, Routen für /me und /users/{id}.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { authenticate, type Caller } from "../auth.js";
import { config } from "../config.js";
import { NotFound } from "../errors.js";
import { services } from "../lib/services.js";
import type { DavBackend, DavBackendFactory } from "./backend.js";
import { CalDavBackend } from "./caldav.js";
import { preferredTz } from "./tz.js";

let factory: DavBackendFactory = async (caller, mailbox) =>
  new CalDavBackend(await services().dav(caller, mailbox), mailbox ?? caller.email ?? caller.username, mailbox ? undefined : caller.name);
let auth: (req: FastifyRequest) => Promise<Caller> = authenticate;

/** DAV-Adapter für einen Aufrufer (Suche, Hintergrund-Abgleich der Webhooks). */
export const davBackendFor = (caller: Caller, mailbox?: string) => factory(caller, mailbox);

/** Für Tests: Attrappen-Adapter einsetzen. */
export function setDavBackendFactory(f: DavBackendFactory) {
  factory = f;
}
/** Für Tests: Anmeldung ersetzen. */
export function setDavAuthenticator(f: (req: FastifyRequest) => Promise<Caller>) {
  auth = f;
}

export interface DavCtx {
  caller: Caller;
  backend: DavBackend;
  tz: { label: string; iana: string };
  /** Basis-URL der API für nextLink/deltaLink */
  base: string;
  /** "/v1.0/me" bzw. "/v1.0/users/{id}" */
  prefix: string;
}

export async function davCtx(req: FastifyRequest, reply: FastifyReply): Promise<DavCtx> {
  const caller = await auth(req);
  const userId = (req.params as Record<string, string | undefined>).userId;
  const backend = await factory(caller, userId);
  const tz = preferredTz(req.headers.prefer);
  if (tz.applied) reply.header("Preference-Applied", `outlook.timezone="${tz.label}"`);
  return { caller, backend, tz, base: config.publicUrl, prefix: userId ? `/v1.0/users/${encodeURIComponent(userId)}` : "/v1.0/me" };
}

export type Handler = (req: FastifyRequest, reply: FastifyReply, ctx: DavCtx) => Promise<unknown>;

type WildEntry = { suffix: string; param: string; h: Handler };
const wildTables = new WeakMap<FastifyInstance, Map<string, WildEntry[]>>();

/**
 * Registriert eine Route unter /v1.0/me/... und /v1.0/users/:userId/...
 * Objekt-IDs (:id, :taskId) sind oft länger als Fastifys maxParamLength (100). Solche Routen laufen
 * daher über eine Wildcard-Route je Präfix und werden hier nach dem Rest des Pfads verteilt.
 */
export function route(app: FastifyInstance, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", sub: string, tag: string, h: Handler) {
  const m = /^(.*?)\/:(id|taskId)(\/.*)?$/.exec(sub);
  if (m) {
    const [, head, param, suffix = ""] = m;
    let table = wildTables.get(app);
    if (!table) { table = new Map(); wildTables.set(app, table); }
    const key = `${method} ${head}`;
    let entries = table.get(key);
    if (!entries) {
      const list: WildEntry[] = [];
      entries = list;
      table.set(key, list);
      for (const prefix of ["/v1.0/me", "/v1.0/users/:userId"]) {
        app.route({
          method,
          url: `${prefix}${head}/*`,
          schema: { tags: [tag], security: [{ bearer: [] }] },
          handler: async (req, reply) => {
            const params = req.params as Record<string, string>;
            const rest = params["*"] ?? "";
            for (const e of list) {
              if (e.suffix && !rest.endsWith(e.suffix)) continue;
              const id = e.suffix ? rest.slice(0, -e.suffix.length) : rest;
              if (!id || id.includes("/")) continue;
              params[e.param] = id;
              return e.h(req, reply, await davCtx(req, reply));
            }
            throw NotFound();
          },
        });
      }
    }
    entries.push({ suffix, param, h });
    return;
  }
  for (const prefix of ["/v1.0/me", "/v1.0/users/:userId"]) {
    app.route({
      method,
      url: `${prefix}${sub}`,
      schema: { tags: [tag], security: [{ bearer: [] }] },
      handler: async (req, reply) => h(req, reply, await davCtx(req, reply)),
    });
  }
}

export const q = (req: FastifyRequest) => (req.query ?? {}) as Record<string, string | undefined>;
export const body = <T>(req: FastifyRequest) => ((req.body ?? {}) as T);

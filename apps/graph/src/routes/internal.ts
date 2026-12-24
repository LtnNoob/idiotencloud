// Interne Schnittstelle – kein Graph-Pfad, nicht in der OpenAPI-Beschreibung (lib/sessions.ts).
// Für die Web-Oberfläche (BFF): Sitzung des Geräts übergeben, Geräte auflisten, abmelden (dieses Gerät / überall).
// Diese Aufrufe brauchen beides:
// - die interne Kennung im Kopf X-Graph-Internal-Secret (= GRAPH_INTERNAL_SECRET; ohne Einstellung ist alles 404),
// - das Access-Token des Benutzers als Bearer (aud idiotencloud-graph, kein Anwendungs-Token; seine sid = dieses Gerät).
// Für Keycloak: Back-Channel-Logout (OIDC) – ohne Kennung, geschützt allein durch das vom Realm signierte Logout-Token.
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { authenticate, type Caller } from "../auth.js";
import { config } from "../config.js";
import { BadRequest, GraphError, NotFound } from "../errors.js";
import { LogoutTokenError, userSessions } from "../lib/sessions.js";

export const INTERNAL_SECRET_HEADER = "x-graph-internal-secret";

const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();

/** Interne Kennung prüfen (zeitkonstant), danach den Benutzer anmelden. */
async function internalCaller(req: FastifyRequest): Promise<Caller> {
  const want = config.sessions.internalSecret;
  if (!want) throw NotFound();
  const got = req.headers[INTERNAL_SECRET_HEADER];
  if (typeof got !== "string" || !timingSafeEqual(digest(got), digest(want))) {
    req.log.warn({ pfad: req.url.split("?")[0] }, "interne Schnittstelle: Kennung fehlt oder falsch");
    throw new GraphError(403, "accessDenied", "internal.keyInvalid");
  }
  const caller = await authenticate(req);
  if (caller.app) throw new GraphError(403, "accessDenied", "internal.userTokenOnly");
  return caller;
}

const sidOf = (c: Caller) => (typeof c.claims.sid === "string" && c.claims.sid ? c.claims.sid : undefined);

function jsonBody(req: FastifyRequest): Record<string, unknown> {
  const raw = req.body;
  if (raw === undefined || raw === null || raw === "") return {};
  try {
    const v = JSON.parse(String(raw)) as unknown;
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("kein Objekt");
    return v as Record<string, unknown>;
  } catch {
    throw BadRequest("request.bodyNotObject");
  }
}

const KeycloakRevokeFailed = () =>
  new GraphError(502, "serviceNotAvailable", "session.revokeKeycloakFailed");

export async function internalRoutes(app: FastifyInstance) {
  // Körper selbst lesen: ungültiges JSON wird ein Fehler 400 (nicht 500), höchstens 64 KiB
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "string", bodyLimit: 64 * 1024 }, (_req, body, done) => done(null, body));
  const schema = { hide: true };

  // Sitzung dieses Geräts übernehmen: { refreshToken } -> 201 (neu) bzw. 200 (dieselbe Anmeldung erneut)
  app.post("/internal/v1/sessions", { schema }, async (req, reply) => {
    const caller = await internalCaller(req);
    const { created, info } = await userSessions().register(caller, jsonBody(req).refreshToken);
    return reply.code(created ? 201 : 200).send({ status: created ? "registriert" : "ersetzt", ...info });
  });

  // Geräte (Sitzungen) des Benutzers ohne Tokens; current = das anfragende Gerät
  app.get("/internal/v1/sessions/me", { schema }, async (req) => {
    const caller = await internalCaller(req);
    return { value: await userSessions().list(caller.id, sidOf(caller) ?? "") };
  });

  // Abmelden dieses Geräts (sid des Access-Tokens): Widerruf bei Keycloak, Eintrag weg; 204 auch ohne Sitzung
  app.delete("/internal/v1/sessions/current", { schema }, async (req, reply) => {
    const caller = await internalCaller(req);
    const sid = sidOf(caller);
    if (!sid) throw BadRequest("session.accessTokenNoSid");
    const r = await userSessions().signOut(caller.id, sid, "abmelden");
    if (!r.keycloak) throw KeycloakRevokeFailed();
    return reply.code(204).send();
  });

  // Überall abmelden: alle Sitzungen des Benutzers
  app.delete("/internal/v1/sessions/me", { schema }, async (req, reply) => {
    const caller = await internalCaller(req);
    const r = await userSessions().signOutAll(caller.id, "überall abmelden");
    if (!r.keycloak) throw KeycloakRevokeFailed();
    return reply.code(204).send();
  });

  // OIDC Back-Channel Logout: Keycloak meldet beendete SSO-Sitzungen (application/x-www-form-urlencoded, logout_token)
  app.post("/internal/v1/backchannel-logout", { schema }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    const ct = String(req.headers["content-type"] ?? "");
    const token = /application\/x-www-form-urlencoded/i.test(ct) ? new URLSearchParams(String(req.body ?? "")).get("logout_token") : undefined;
    try {
      const n = await userSessions().backchannelLogout(token ?? undefined);
      req.log.info({ sitzungen: n }, "back-channel-logout angenommen");
      return reply.code(200).send();
    } catch (e) {
      if (!(e instanceof LogoutTokenError)) throw e;
      req.log.warn({ grund: e.message }, "back-channel-logout abgelehnt");
      return reply.code(400).send({ error: "invalid_request", error_description: e.message });
    }
  });
}

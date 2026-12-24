// Fehlerformat wie Microsoft Graph:
// { "error": { "code": "...", "message": "...", "innerError": { "date": "...", "request-id": "..." } } }
// Meldungen sind Schlüssel + Parameter (i18n/*.json). sendError wählt die Sprache je Anfrage aus Accept-Language
// (Rückfall Englisch wie Microsoft); error.message des Objekts bleibt deutsch, denn es landet in den Server-Logs.
import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import { text, waehleSprache, type Meldung, type Parameter, type Schluessel } from "./i18n/index.js";

export class GraphError extends Error {
  /** Rohtext einer Gegenstelle: geht nur ins Server-Log, nie in die Antwort (Pentest F-19). */
  intern?: string;

  constructor(
    public readonly status: number,
    public readonly code: string,
    public readonly schluessel: Schluessel,
    public readonly parameter: Parameter = {},
  ) {
    super(text("de", schluessel, parameter));
  }

  /** Meldung in einer Sprache (Sprach-Tag, z. B. aus Accept-Language). */
  meldung(sprache: string): string {
    return text(sprache, this.schluessel, this.parameter);
  }

  /** Als Meldung, z. B. als Grund in einer anderen Meldung. */
  alsMeldung(): Meldung {
    return { schluessel: this.schluessel, parameter: this.parameter };
  }
}

export const Unauthorized = (k: Schluessel = "auth.tokenInvalid", p?: Parameter) =>
  new GraphError(401, "InvalidAuthenticationToken", k, p);
export const Forbidden = (k: Schluessel = "auth.insufficientPrivileges", p?: Parameter) =>
  new GraphError(403, "Authorization_RequestDenied", k, p);
export const NotFound = (k: Schluessel = "request.notFound", p?: Parameter) =>
  new GraphError(404, "itemNotFound", k, p);
export const BadRequest = (k: Schluessel, p?: Parameter) => new GraphError(400, "invalidRequest", k, p);
/**
 * Gegenstelle gestört. Die Antwort nennt nur den Dienst; detail (Meldung oder Rohtext der Gegenstelle) geht nur
 * ins Server-Log, denn Rohtexte verraten Innenleben (Pentest F-19).
 */
export const Upstream = (dienst: string, detail: string | Meldung) =>
  intern(new GraphError(502, "serviceNotAvailable", "upstream.unavailable", { service: dienst }),
    typeof detail === "string" ? detail : text("de", detail.schluessel, detail.parameter));

/** Rohtext einer Gegenstelle an einen Fehler hängen (nur Server-Log). */
export function intern(e: GraphError, detail: string): GraphError {
  e.intern = detail.slice(0, 500);
  return e;
}

/** Sprache der Anfrage (Accept-Language mit q-Werten, Rückfall Englisch). */
export const spracheDerAnfrage = (req: FastifyRequest) => waehleSprache(req.headers["accept-language"]);

/** Fastify-eigene Fehler (zu grosser Körper, falscher Content-Type, kaputtes JSON …) im Graph-Format. */
function fastifyFehler(err: unknown): GraphError | undefined {
  const e = err as FastifyError;
  if (!e?.code?.startsWith?.("FST_") || !e.statusCode || e.statusCode >= 500) return undefined;
  if (e.statusCode === 413) return new GraphError(413, "RequestEntityTooLarge", "request.bodyTooLarge");
  if (e.statusCode === 415) return new GraphError(415, "UnsupportedMediaType", "request.unsupportedMediaType");
  return new GraphError(e.statusCode, "invalidRequest", "request.invalid", { detail: e.message });
}

export function sendError(req: FastifyRequest, reply: FastifyReply, err: unknown) {
  const e =
    err instanceof GraphError
      ? err
      : (err as { statusCode?: number }).statusCode === 404
        ? NotFound()
        : (fastifyFehler(err) ?? new GraphError(500, "generalException", "request.internalError"));
  if (e.status >= 500 && !(err instanceof GraphError)) req.log.error({ err }, "unerwarteter Fehler");
  if (e.intern) req.log.warn({ dienst: e.parameter.service, status: e.status, code: e.code, intern: e.intern }, "Gegenstelle: Fehler (Rohtext nicht weitergegeben)");
  // eigener Kopf (z. B. /mcp mit resource_metadata) hat Vorrang
  if (e.status === 401 && !reply.hasHeader("WWW-Authenticate")) reply.header("WWW-Authenticate", 'Bearer realm="idiotencloud-graph"');
  const retry = (e as GraphError & { retryAfter?: number }).retryAfter;
  if (e.status === 429 && retry) reply.header("Retry-After", String(retry));
  return reply.status(e.status).send({
    error: {
      code: e.code,
      message: e.meldung(spracheDerAnfrage(req)),
      innerError: { date: new Date().toISOString(), "request-id": req.id },
    },
  });
}

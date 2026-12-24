// Austauschbare Laufzeit-Abhängigkeiten der Bereiche Dateien und Verzeichnis:
// Anmeldung (authenticate) und HTTP (fetch). Tests setzen hier Attrappen ein, der Betrieb nutzt die echten.
import type { FastifyRequest } from "fastify";
import { authenticate, setAuthOverride, type Caller } from "../auth.js";
import { GraphError, intern } from "../errors.js";
import type { Parameter, Schluessel } from "../i18n/index.js";

export type Authenticator = (req: FastifyRequest) => Promise<Caller>;
export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

let authImpl: Authenticator = authenticate;
let fetchImpl: FetchFn = (input, init) => globalThis.fetch(input, init);

export function setAuthenticator(a: Authenticator | undefined) {
  authImpl = a ?? authenticate;
  setAuthOverride(a); // gemeinsame Routen (Suche, Webhooks, $batch) sehen denselben Test-Aufrufer
}
export function setFetch(f: FetchFn | undefined) {
  fetchImpl = f ?? ((input, init) => globalThis.fetch(input, init));
}
export const auth = (req: FastifyRequest) => authImpl(req);
export const http: FetchFn = (input, init) => fetchImpl(input, init);

export const NotImplemented = (k: Schluessel, p?: Parameter) => new GraphError(501, "notImplemented", k, p);

/**
 * Fehler einer Gegenstelle in das Graph-Fehlerformat übersetzen. Die Antwort trägt nur Status, Code und eine
 * eigene Meldung; der Text der Gegenstelle geht nur ins Server-Log (Pentest F-19).
 */
export async function upstreamError(dienst: string, res: Response): Promise<GraphError> {
  let msg = res.statusText || `HTTP ${res.status}`;
  let code: string | undefined;
  try {
    const t = await res.text();
    if (t) {
      try {
        const j = JSON.parse(t) as { error?: { code?: string; message?: string }; errorMessage?: string };
        msg = j.error?.message ?? j.errorMessage ?? msg;
        code = j.error?.code;
      } catch {
        const m = /<s:message>([^<]*)<\/s:message>/.exec(t);
        if (m) msg = m[1];
      }
    }
  } catch {
    /* Körper nicht lesbar */
  }
  // Codes der Gegenstelle nur, wenn sie wie ein Graph-Code aussehen (Wort, kurz)
  const eigen = code && /^[A-Za-z][A-Za-z0-9_]{0,59}$/.test(code) ? code : undefined;
  const s = { service: dienst };
  return intern(fehlerFuerStatus(res.status, eigen, s), `HTTP ${res.status}: ${msg}`);
}

function fehlerFuerStatus(status: number, code: string | undefined, s: { service: string }): GraphError {
  switch (status) {
    case 400: return new GraphError(400, code ?? "invalidRequest", "upstream.rejected", s);
    case 401: return new GraphError(401, "InvalidAuthenticationToken", "upstream.unauthorized", s);
    case 403: return new GraphError(403, code ?? "accessDenied", "upstream.forbidden", s);
    case 404: return new GraphError(404, "itemNotFound", "request.notFound");
    case 409: return new GraphError(409, "nameAlreadyExists", "upstream.conflict", s);
    case 412: return new GraphError(412, "preconditionFailed", "upstream.preconditionFailed", s);
    case 423: return new GraphError(423, "resourceLocked", "upstream.locked", s);
    case 507: return new GraphError(507, "quotaLimitReached", "upstream.quota", s);
    default: return new GraphError(502, "serviceNotAvailable", "upstream.failedStatus", { ...s, status });
  }
}

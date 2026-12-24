// Innere Anfragen: Werkzeuge des MCP-Servers (und der Assistent) rufen die bestehenden Graph-Wege über app.inject auf –
// mit dem Token des Benutzers, durch dieselben Hooks (Anmeldung, Berechtigungen, Drosselung) und Routen wie von außen.
// Sie sind KEINE eigene Aktivität des Benutzers: sonst hielte der Assistent die Sitzung über die Leerlaufzeit hinaus
// am Leben (lib/sessions.ts). Erkennbar sind sie an einer Kennung, die nur dieser Prozess kennt.
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";

const HEADER = "x-graph-inner";
const MARK = randomBytes(24).toString("base64url");

/** Kommt die Anfrage aus diesem Prozess (innere Anfrage eines Werkzeugs)? */
export function isInnerRequest(req: FastifyRequest): boolean {
  const v = req.headers[HEADER];
  if (typeof v !== "string" || v.length !== MARK.length) return false;
  return timingSafeEqual(Buffer.from(v), Buffer.from(MARK));
}

export interface InnerResponse {
  status: number;
  headers: Record<string, string | string[] | number | undefined>;
  body: Buffer;
  json<T = unknown>(): T | undefined;
}

let appRef: FastifyInstance | undefined;
/** app.ts trägt die Instanz ein, sobald sie steht. */
export function setInnerApp(app: FastifyInstance | undefined) {
  appRef = app;
}

/** Graph-Anfrage im Namen des Benutzers (token = sein Access-Token). */
export async function innerRequest(
  token: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  o: { body?: unknown; language?: string; headers?: Record<string, string> } = {},
): Promise<InnerResponse> {
  if (!appRef) throw new Error("innere Anfragen: App nicht eingetragen");
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    [HEADER]: MARK,
    ...(o.language ? { "accept-language": o.language } : {}),
    ...o.headers,
  };
  if (o.body !== undefined) headers["content-type"] = "application/json";
  const r = await appRef.inject({ method, url, headers, ...(o.body !== undefined ? { payload: JSON.stringify(o.body) } : {}) });
  const body = r.rawPayload;
  return {
    status: r.statusCode,
    headers: r.headers as InnerResponse["headers"],
    body,
    json<T>() {
      try { return body.length ? (JSON.parse(body.toString("utf8")) as T) : undefined; } catch { return undefined; }
    },
  };
}

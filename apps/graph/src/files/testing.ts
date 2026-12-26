// Attrappen für Tests: Fake-HTTP (statt Netz), Test-Aufrufer, Dienstzugänge, WebDAV-Antworten.
import type { Caller } from "../auth.js";
import { setServices } from "../lib/services.js";
import { setAuthenticator, setFetch } from "./runtime.js";

export interface Call {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: Buffer;
}
type Reply = { status?: number; body?: unknown; headers?: Record<string, string> };
type Handler = { method: string; match: RegExp | string; reply: (c: Call) => Reply | Promise<Reply> };

export class FakeHttp {
  calls: Call[] = [];
  private handlers: Handler[] = [];

  on(method: string, match: RegExp | string, reply: Reply | ((c: Call) => Reply | Promise<Reply>)) {
    this.handlers.unshift({ method, match, reply: typeof reply === "function" ? reply : () => reply });
    return this;
  }

  fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const u = new URL(input);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    const b = init.body;
    const body = b === undefined || b === null ? Buffer.alloc(0)
      : typeof b === "string" ? Buffer.from(b)
      : b instanceof ReadableStream ? Buffer.from(await new Response(b).arrayBuffer()) // Upload als Datenstrom
      : Buffer.from(b as Uint8Array);
    const call: Call = { method: init.method ?? "GET", url: input, path: decodeURIComponent(u.pathname), headers, body };
    this.calls.push(call);
    const h = this.handlers.find(
      (x) => x.method === call.method && (typeof x.match === "string" ? x.match === call.path : x.match.test(call.path + u.search)),
    );
    if (!h) return new Response(`kein Fake für ${call.method} ${call.path}`, { status: 599 });
    const r = await h.reply(call);
    const isText = typeof r.body === "string" || Buffer.isBuffer(r.body) || r.body === undefined;
    const status = r.status ?? 200;
    const payload = r.body === undefined || status === 204 ? null : isText ? (r.body as string) : JSON.stringify(r.body);
    return new Response(payload as BodyInit | null, {
      status,
      headers: { ...(isText ? {} : { "content-type": "application/json" }), ...r.headers },
    });
  };

  find(method: string, path: string | RegExp) {
    return this.calls.filter((c) => c.method === method && (typeof path === "string" ? c.path === path : path.test(c.path)));
  }
}

export const testCaller: Caller = {
  id: "11111111-2222-3333-4444-555555555555",
  username: "alex",
  email: "alex@wolke.example",
  name: "Alex Test",
  groups: [],
  scopes: [],
  token: "tok-alex",
  // azp des Web-Clients: schreibende Verzeichnis-Routen verlangen einen vertrauten Client (auth.ts requireTrustedClient)
  claims: { sub: "11111111-2222-3333-4444-555555555555", azp: "idiotencloud-web" },
};

/** Attrappen einsetzen; liefert das Fake-HTTP. */
export function installFakes(): FakeHttp {
  const f = new FakeHttp();
  setFetch(f.fetch);
  setAuthenticator(async () => testCaller);
  setServices({
    mail: async () => { throw new Error("nicht im Test"); },
    dav: async () => { throw new Error("nicht im Test"); },
    opencloud: async () => ({ baseUrl: "https://cloud.test", token: "tok-oc" }),
    opencloudFor: async (userId) => ({ baseUrl: "https://cloud.test", token: `tok-sitzung-${userId}`, userId }),
    directory: async () => ({
      keycloakAdminUrl: "https://kc.test/admin/realms/idiotencloud",
      getServiceToken: async () => "svc-token",
      profile: { keycloakAdminUrl: "https://kc.test/admin/realms/ad-verzeichnis", getServiceToken: async () => "svc-profil" },
    }),
  });
  return f;
}

export interface FakeEntry {
  href: string;
  id?: string;
  parent?: string;
  name?: string;
  etag?: string;
  size?: number;
  folder?: boolean;
  mime?: string;
  mtime?: string;
  spaceId?: string;
}

/** Multistatus-XML wie OpenCloud. */
export function multistatus(entries: FakeEntry[]): string {
  const resp = entries
    .map(
      (e) => `<d:response><d:href>${encodeURI(e.href)}</d:href><d:propstat><d:prop>
<d:getetag>${e.etag ?? '"e1"'}</d:getetag>
<d:getlastmodified>${new Date(e.mtime ?? "2026-11-01T10:00:00Z").toUTCString()}</d:getlastmodified>
${e.folder ? "<d:resourcetype><d:collection/></d:resourcetype>" : `<d:resourcetype/><d:getcontentlength>${e.size ?? 0}</d:getcontentlength><d:getcontenttype>${e.mime ?? "text/plain"}</d:getcontenttype>`}
${e.folder ? `<oc:size>${e.size ?? 0}</oc:size>` : ""}
${e.id ? `<oc:fileid>${e.id}</oc:fileid>` : ""}${e.parent ? `<oc:file-parent>${e.parent}</oc:file-parent>` : ""}
${e.name ? `<oc:name>${e.name}</oc:name>` : ""}${e.spaceId ? `<oc:spaceid>${e.spaceId}</oc:spaceid>` : ""}
<oc:owner-id>alex</oc:owner-id><oc:owner-display-name>Alex Test</oc:owner-display-name>
</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
    )
    .join("\n");
  return `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">${resp}</d:multistatus>`;
}

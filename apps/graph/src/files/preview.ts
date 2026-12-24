// POST …/items/{id}/preview wie Microsoft Graph ({ getUrl | postUrl + postParameters }) über den
// OpenCloud-App-Provider (/app/list, /app/open). Office-Dateien öffnen so eingebettet in Euro-Office.
import type { FastifyRequest } from "fastify";
import { BadRequest, GraphError, NotFound, Upstream } from "../errors.js";
import { meldung, vollesLocale } from "../i18n/index.js";
import { bodyJson, davOf, type Ctx, type ItemRef } from "./drive.js";
import { http, upstreamError } from "./runtime.js";

type Obj = Record<string, unknown>;

interface AppProvider { name?: string; address?: string; product_name?: string }
interface MimeEntry { mime_type?: string; ext?: string; default_application?: string; app_providers?: AppProvider[] }

let listCache: { at: number; base: string; list: MimeEntry[] } | undefined;

async function appList(baseUrl: string): Promise<MimeEntry[]> {
  if (listCache && listCache.base === baseUrl && Date.now() - listCache.at < 600_000) return listCache.list;
  const res = await http(`${baseUrl.replace(/\/$/, "")}/app/list`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await upstreamError("OpenCloud", res);
  const j = (await res.json()) as { "mime-types"?: MimeEntry[] };
  listCache = { at: Date.now(), base: baseUrl, list: j["mime-types"] ?? [] };
  return listCache.list;
}

/** App für eine Datei: Standard-App der MIME-Art, sonst der erste Anbieter (auch über die Endung). */
export function pickApp(list: MimeEntry[], mime: string | undefined, name: string, wanted?: string): string | undefined {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  const e = list.find((x) => mime && x.mime_type === mime) ?? list.find((x) => ext && x.ext === ext);
  if (!e?.app_providers?.length) return undefined;
  const names = e.app_providers.map((p) => p.name).filter((n): n is string => !!n);
  if (wanted && names.includes(wanted)) return wanted;
  if (e.default_application && names.includes(e.default_application)) return e.default_application;
  return names[0];
}

/**
 * Sprache für den Editor aus Accept-Language ("de-DE,de;q=0.9" → "de"); "*" oder leer → keine.
 * OpenCloud nimmt nur den Sprachteil (ISO 639-1 wie die OpenCloud-Weboberfläche); "de-DE" lehnt /app/open mit 400 ab.
 */
export function editorLanguage(header: string | string[] | undefined): string | undefined {
  const roh = Array.isArray(header) ? header.join(",") : header;
  if (!roh) return undefined;
  const erste = roh
    .split(",")
    .map((t, i) => {
      const [tag, ...ps] = t.trim().split(";");
      const q = Number(/q\s*=\s*([0-9.]+)/i.exec(ps.join(";"))?.[1] ?? 1);
      return { tag: tag.trim(), q: Number.isFinite(q) ? q : 0, i };
    })
    .filter((x) => x.tag && x.tag !== "*" && x.q > 0 && /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(x.tag))
    .sort((a, b) => b.q - a.q || a.i - b.i)[0];
  return erste ? vollesLocale(erste.tag)?.split("-")[0] : undefined;
}

export async function preview(req: FastifyRequest, ctx: Ctx, ref: ItemRef) {
  const b = bodyJson<{ allowEdit?: boolean; viewer?: string; chromeless?: boolean }>(req);
  const e = await ctx.oc.stat(await davOf(ctx, ref));
  if (!e) throw NotFound();
  if (e.isFolder) throw BadRequest("files.previewFolder");
  if (!e.id) throw Upstream("OpenCloud", meldung("files.previewNoFileId"));
  const base = ctx.oc.access.baseUrl.replace(/\/$/, "");
  const app = pickApp(await appList(base), e.mimeType, e.name, typeof b.viewer === "string" ? b.viewer : undefined);
  if (!app) throw new GraphError(501, "notSupported", "files.previewNoEditor", { name: e.name });
  const q = new URLSearchParams({ file_id: e.id, app_name: app, view_mode: b.allowEdit === false ? "view" : "write" });
  // Sprache des Editors wie bei Microsoft aus der Sprache des Benutzers (Accept-Language, die Oberfläche schickt ihre);
  // OpenCloud reicht "lang" an Euro-Office weiter (ui/lang im Editor-Aufruf)
  const lang = editorLanguage(req.headers["accept-language"]);
  if (lang) q.set("lang", lang);
  const res = await http(`${base}/app/open?${q}`, { method: "POST", headers: { authorization: `Bearer ${ctx.oc.access.token}`, accept: "application/json" } });
  if (!res.ok) throw await upstreamError("OpenCloud", res);
  const j = (await res.json()) as { app_url?: string; method?: string; form_parameters?: Obj };
  if (!j.app_url) throw Upstream("OpenCloud", meldung("files.previewNoAppUrl"));
  const out: Obj = { "@odata.context": "$metadata#microsoft.graph.itemPreviewInfo", "@idiotencloud.app": app };
  if ((j.method ?? "GET").toUpperCase() === "POST") {
    out.postUrl = j.app_url;
    out.postParameters = new URLSearchParams(Object.entries(j.form_parameters ?? {}).map(([k, v]) => [k, String(v)])).toString();
  } else {
    const u = new URL(j.app_url);
    for (const [k, v] of Object.entries(j.form_parameters ?? {})) u.searchParams.set(k, String(v));
    out.getUrl = u.toString();
  }
  return out;
}

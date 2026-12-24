// Nutzungsberichte wie Microsoft Graph (/reports/…), JSON wie bei $format=application/json:
// - getMailboxUsageDetail(period='D7')      Postfach-Kontingent und -Belegung je Benutzer aus der Mailcow-API
// - getOneDriveUsageAccountDetail(period=…) Laufwerk-Kontingent und -Belegung je Benutzer aus OpenCloud (persönliche Drives)
// Nur für Verwaltung: delegiert Mitglied einer Admin-Gruppe (GRAPH_ADMIN_GROUPS), Anwendung mit Reports.Read.All.
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Caller } from "../auth.js";
import { BadRequest, GraphError, NotFound } from "../errors.js";
import { auth } from "../files/runtime.js";
import { OpenCloud } from "../files/opencloud.js";
import { Keycloak, type KcUser } from "../directory/keycloak.js";
import { readSettings } from "../lifecycle/settings.js";
import { services } from "../lib/services.js";

type Obj = Record<string, unknown>;
const PERIODS = ["D7", "D30", "D90", "D180"];

function requireReports(caller: Caller) {
  if (caller.app) {
    if (caller.app.roles.some((r) => r === "Reports.Read.All")) return;
    throw new GraphError(403, "Authorization_RequestDenied", "auth.insufficientPrivileges");
  }
  const wanted = new Set(readSettings().adminGroups.map((g) => g.toLowerCase()));
  if (caller.groups.some((g) => wanted.has(g.replace(/^.*\//, "").toLowerCase()))) return;
  throw new GraphError(403, "Authorization_RequestDenied", "auth.insufficientPrivileges");
}

const today = () => new Date().toISOString().slice(0, 10);
const day = (iso: string | null | undefined) => (iso ? new Date(iso.replace(" ", "T")).toISOString().slice(0, 10) : null);

async function mailboxUsageDetail(req: FastifyRequest, period: string) {
  const s = services();
  if (!s.mailboxUsage) throw new GraphError(501, "notSupported", "reports.mailboxUsageUnavailable");
  const rows = await s.mailboxUsage();
  req.log.info({ postfaecher: rows.length }, "Bericht: Postfachnutzung gelesen");
  return {
    "@odata.context": "$metadata#Collection(microsoft.graph.mailboxUsageDetail)",
    value: rows.map((m) => ({
      reportRefreshDate: today(),
      userPrincipalName: m.address,
      displayName: m.displayName || m.address,
      isDeleted: false,
      // Mailcow: ein Konto ohne Anmeldung ist gesperrt, nicht gelöscht
      "@idiotencloud.active": m.active,
      createdDate: day(m.created),
      lastActivityDate: day(m.lastActivity),
      itemCount: m.items,
      storageUsedInBytes: m.used,
      deletedItemCount: null,
      deletedItemSizeInBytes: null,
      // Mailcow kennt nur eine harte Grenze (Empfang und Senden); 0 = unbegrenzt -> null
      issueWarningQuotaInBytes: m.quota ? Math.round(m.quota * 0.9) : null,
      prohibitSendQuotaInBytes: m.quota || null,
      prohibitSendReceiveQuotaInBytes: m.quota || null,
      hasArchive: false,
      reportPeriod: period.slice(1),
    })),
  };
}

async function oneDriveUsageDetail(req: FastifyRequest, caller: Caller, period: string) {
  const oc = new OpenCloud(await services().opencloud(caller));
  const r = await oc.graph<{ value?: Obj[] }>("GET", "/drives");
  const personal = (r.value ?? []).filter((d) => d.driveType === "personal");
  // Besitzer (OpenCloud-ID) -> Benutzer der Graph über das Keycloak-Attribut opencloud_user_id
  const kc = new Keycloak(await services().directory());
  const users = await kc.all<KcUser>("/users", { briefRepresentation: false }).catch(() => [] as KcUser[]);
  const byOc = new Map(users.filter((u) => u.attributes?.opencloud_user_id?.[0]).map((u) => [u.attributes!.opencloud_user_id![0], u]));
  req.log.info({ laufwerke: personal.length }, "Bericht: Laufwerksnutzung gelesen");
  return {
    "@odata.context": "$metadata#Collection(microsoft.graph.oneDriveUsageAccountDetail)",
    value: personal.map((d) => {
      const owner = ((d.owner as Obj | undefined)?.user ?? {}) as { id?: string; displayName?: string };
      const q = (d.quota ?? {}) as { total?: number; used?: number; remaining?: number; state?: string };
      const u = owner.id ? byOc.get(owner.id) : undefined;
      return {
        reportRefreshDate: today(),
        siteUrl: (d.webUrl as string | undefined) ?? null,
        ownerDisplayName: owner.displayName ?? u?.username ?? null,
        ownerPrincipalName: u?.email ?? u?.username ?? null,
        "@idiotencloud.ownerId": u?.id ?? null,
        isDeleted: false,
        lastActivityDate: day(d.lastModifiedDateTime as string | undefined),
        fileCount: null,
        activeFileCount: null,
        storageUsedInBytes: q.used ?? null,
        // OpenCloud: total 0 bzw. fehlend = unbegrenzt
        storageAllocatedInBytes: q.total ? q.total : null,
        "@idiotencloud.quotaState": q.state ?? null,
        reportPeriod: period.slice(1),
      };
    }),
  };
}

const REPORTS: Record<string, (req: FastifyRequest, caller: Caller, period: string) => Promise<unknown>> = {
  getmailboxusagedetail: (req, _c, p) => mailboxUsageDetail(req, p),
  getonedriveusageaccountdetail: (req, c, p) => oneDriveUsageDetail(req, c, p),
};

export async function reportRoutes(app: FastifyInstance) {
  app.get("/v1.0/reports/*", { schema: { summary: "Usage reports (getMailboxUsageDetail, getOneDriveUsageAccountDetail)", tags: ["Reports"], security: [{ bearer: [] }] } }, async (req) => {
    const caller = await auth(req);
    const fn = decodeURIComponent((req.params as { "*": string })["*"] ?? "");
    const m = /^(\w+)\(period='(\w+)'\)$/.exec(fn);
    if (!m) throw NotFound();
    const run = REPORTS[m[1].toLowerCase()];
    if (!run) throw NotFound();
    if (!PERIODS.includes(m[2])) throw BadRequest("request.invalidValue", { name: "period" });
    requireReports(caller);
    return run(req, caller, m[2]);
  });
}

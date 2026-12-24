// Berechtigungen wie Microsoft Graph – zentral für alle Bereiche, die Routen-Dateien bleiben unberührt.
// - Delegiert (Benutzer-Token): eigene Daten voll; fremde Postfächer/Kalender/Kontakte/Aufgaben nur mit echter
//   Freigabe (Prüfung je Bereich über setAreaSharingCheck – Mail: Dovecot-ACL, mail/shared.ts; ohne Prüfung:
//   fremd = 403 ErrorAccessDenied).
// - Anwendung (client_credentials): Rollen aus resource_access[<audience>].roles mit Graph-Namen; nur /users/{id}/…,
//   /me ist wie bei Graph ein Fehler (400). Unbekannte Pfade sind für Anwendungen gesperrt.
import type { FastifyInstance, FastifyRequest } from "fastify";
import { authenticate, hasAuthOverride, type Caller } from "../auth.js";
import { GraphError } from "../errors.js";
import { isSelf } from "./identity.js";

export type Area = "mail" | "mailboxSettings" | "calendar" | "contacts" | "tasks" | "files" | "users" | "groups";

/** Bereiche, in denen fremde Daten eine Freigabe brauchen (delegiert). Dateien prüft OpenCloud selbst. */
const PERSONAL: ReadonlySet<Area> = new Set(["mail", "mailboxSettings", "calendar", "contacts", "tasks"]);

interface AreaRule {
  area: Area;
  /** Pfad hinter /me bzw. /users/{id} */
  match: RegExp;
  read: string[];
  write: string[];
  /** Sonderfälle: POST-Aktionen, die nur lesen, bzw. Senden */
  postIsRead?: RegExp;
  send?: { match: RegExp; roles: string[] };
}

/** Pfad -> nötiges Recht (je Bereich: eine der Rollen genügt). */
export const RULES: AreaRule[] = [
  {
    area: "mailboxSettings",
    match: /^\/(mailboxSettings|mailFolders\/[^/]+\/messageRules)(\/|$)/,
    read: ["MailboxSettings.Read", "MailboxSettings.ReadWrite"],
    write: ["MailboxSettings.ReadWrite"],
  },
  {
    area: "mail",
    match: /^\/(messages|mailFolders|sendMail|outlook|inferenceClassification)(\/|$|\()/,
    read: ["Mail.Read", "Mail.ReadWrite", "Mail.ReadBasic", "Mail.ReadBasic.All"],
    write: ["Mail.ReadWrite"],
    send: { match: /^\/sendMail$|\/(send|reply|replyAll|forward)$/, roles: ["Mail.Send"] },
  },
  {
    area: "calendar",
    match: /^\/(events|calendar|calendars|calendarView|calendarGroups|findMeetingTimes|reminderView)(\/|$|\()/,
    read: ["Calendars.Read", "Calendars.ReadWrite", "Calendars.ReadBasic"],
    write: ["Calendars.ReadWrite"],
    postIsRead: /\/(getSchedule|findMeetingTimes)$/,
  },
  { area: "contacts", match: /^\/(contacts|contactFolders)(\/|$)/, read: ["Contacts.Read", "Contacts.ReadWrite"], write: ["Contacts.ReadWrite"] },
  { area: "tasks", match: /^\/todo(\/|$)/, read: ["Tasks.Read.All", "Tasks.ReadWrite.All"], write: ["Tasks.ReadWrite.All"] },
  {
    area: "files",
    match: /^\/(drive|drives)(\/|$)/,
    read: ["Files.Read.All", "Files.ReadWrite.All", "Sites.Read.All", "Sites.ReadWrite.All"],
    write: ["Files.ReadWrite.All", "Sites.ReadWrite.All"],
  },
  {
    area: "users",
    match: /^(\/(memberOf|transitiveMemberOf|checkMemberGroups|getMemberGroups|manager|directReports|photo(\/\$value)?))?$/,
    read: ["User.Read.All", "User.ReadWrite.All", "User.ReadBasic.All", "Directory.Read.All", "Directory.ReadWrite.All"],
    write: ["User.ReadWrite.All", "Directory.ReadWrite.All"],
    postIsRead: /\/(checkMemberGroups|getMemberGroups)$/,
  },
];

const USERS = RULES.find((r) => r.area === "users")!;
const FILES = RULES.find((r) => r.area === "files")!;
const GROUPS: AreaRule = {
  area: "groups",
  match: /^/,
  read: ["Group.Read.All", "Group.ReadWrite.All", "GroupMember.Read.All", "Directory.Read.All", "Directory.ReadWrite.All"],
  write: ["Group.ReadWrite.All", "GroupMember.ReadWrite.All", "Directory.ReadWrite.All"],
};

/**
 * Ohne Anmeldung erreichbar (vorab berechtigte URLs, Betrieb) bzw. mit eigener Prüfung (/internal: Kennung + Benutzer-Token;
 * /mcp: MCP-Zugang oder Benutzer-Token, mcp/route.ts; /companion/v1: Geräte-Token des Begleiters, fern/routes.ts).
 */
const PUBLIC = /^\/(healthz|readyz|openapi\.json|mcp)$|^\/\.well-known\/oauth-protected-resource(\/mcp)?$|^\/v1\.0\/(uploadSessions|attachmentSessions|monitor)\/|^\/internal\/|^\/companion\/v1\//;
/**
 * Nur delegiert sinnvoll (wirkt auf "den Aufrufer"). Weitere E-Mail-Konten: die Zugangsdaten gehören dem Benutzer,
 * Anwendungen bekommen sie nie (403, kein /users/{id}/externalMailAccounts).
 */
const DELEGATED_ONLY = /^\/v1\.0\/search\/query$|^\/v1\.0\/copilot(\/|$)|^\/v1\.0\/me\/externalMailAccounts(\/|$)|^\/v1\.0\/me\/sharedMailboxes(\/|$)|^\/v1\.0\/me\/companions(\/|$)|^\/v1\.0\/me\/tunnel(\/|$)/;

export type Decision =
  | { kind: "public" }
  | { kind: "check"; area: Area; roles: string[]; userId?: string; me: boolean }
  | { kind: "delegatedOnly" }
  | { kind: "unmapped" };

function needOf(rule: AreaRule, method: string, rest: string): string[] {
  if (rule.send && method === "POST" && rule.send.match.test(rest)) return rule.send.roles;
  if (method === "GET" || method === "HEAD") return rule.read;
  if (method === "POST" && rule.postIsRead?.test(rest)) return rule.read;
  return rule.write;
}

/** Entscheidung für Methode + Pfad (ohne Query). */
export function decide(method: string, path: string): Decision {
  if (PUBLIC.test(path)) return { kind: "public" };
  if (path === "/v1.0/$batch") return { kind: "public" }; // jede innere Anfrage wird einzeln geprüft
  if (DELEGATED_ONLY.test(path)) return { kind: "delegatedOnly" };
  let m: RegExpExecArray | null;
  if ((m = /^\/v1\.0\/me(\/.*)?$/.exec(path))) {
    const rest = m[1] ?? "";
    const rule = RULES.find((r) => r.match.test(rest));
    if (rule) return { kind: "check", area: rule.area, roles: needOf(rule, method, rest), me: true };
    return { kind: "check", area: "users", roles: USERS.read, me: true };
  }
  if ((m = /^\/v1\.0\/users\/([^/]+)(\/.*)?$/.exec(path))) {
    const userId = decodeURIComponent(m[1]);
    const rest = m[2] ?? "";
    const rule = RULES.find((r) => r.match.test(rest));
    if (rule) return { kind: "check", area: rule.area, roles: needOf(rule, method, rest), userId, me: false };
    return { kind: "unmapped" };
  }
  if (path === "/v1.0/users") return { kind: "check", area: "users", roles: needOf(USERS, method, ""), me: false };
  // Berichte: Anwendungen mit Reports.Read.All; delegiert prüft die Route die Admin-Gruppe
  if (/^\/v1\.0\/reports\//.test(path)) return { kind: "check", area: "users", roles: ["Reports.Read.All"], me: false };
  // Dienstzustand: Anwendungen mit ServiceHealth.Read.All; delegiert prüft die Route die Admin-Gruppe
  if (/^\/v1\.0\/admin\/serviceAnnouncement\//.test(path)) return { kind: "check", area: "users", roles: ["ServiceHealth.Read.All"], me: false };
  if ((m = /^\/v1\.0\/groups\/[^/]+(\/drive(\/.*)?)$/.exec(path))) return { kind: "check", area: "files", roles: needOf(FILES, method, m[1]), me: false };
  if (/^\/v1\.0\/groups(\/|$)/.test(path)) return { kind: "check", area: "groups", roles: needOf(GROUPS, method, path), me: false };
  if (/^\/v1\.0\/drives(\/|$)/.test(path)) return { kind: "check", area: "files", roles: needOf(FILES, method, path), me: false };
  if (/^\/v1\.0\/subscriptions(\/|$)/.test(path)) return { kind: "public" }; // Eigentümer-Prüfung in der Route, Ressource unten
  return { kind: "unmapped" };
}

// ---------------------------------------------------------------- Fehler wie Graph

export const AccessDenied = () => new GraphError(403, "ErrorAccessDenied", "auth.accessDenied");
const Insufficient = () => new GraphError(403, "Authorization_RequestDenied", "auth.insufficientPrivileges");
const FilesDenied = () => new GraphError(403, "accessDenied", "auth.filesDenied");
export const MeNeedsUser = () => new GraphError(400, "BadRequest", "auth.meNeedsUser");

function denied(area: Area): GraphError {
  if (area === "users" || area === "groups") return Insufficient();
  if (area === "files") return FilesDenied();
  return AccessDenied();
}

// ---------------------------------------------------------------- Freigaben (delegiert, fremde Daten)

export type SharingCheck = (caller: Caller, userId: string, area: Area, method: string, path: string) => Promise<boolean>;
/**
 * Freigabe-Prüfungen je Bereich, von den Bereichen selbst eingehängt (Mail: Dovecot-ACL über den geteilten
 * IMAP-Namensraum, mail/shared.ts). Ohne Prüfung für einen Bereich gibt es dort keine Freigabe (Kalender, Kontakte,
 * Aufgaben: SOGo-Freigaben folgen später).
 */
const areaChecks = new Map<Area, SharingCheck>();
export function setAreaSharingCheck(area: Area, f: SharingCheck | undefined) {
  if (f) areaChecks.set(area, f);
  else areaChecks.delete(area);
}
/** Für Tests: eine Prüfung für alle Bereiche; undefined = zurück zu den Bereichs-Prüfungen. */
let sharing: SharingCheck | undefined;
export function setSharingCheck(f: SharingCheck | undefined) {
  sharing = f;
}
async function isShared(caller: Caller, userId: string, area: Area, method: string, path: string): Promise<boolean> {
  if (sharing) return sharing(caller, userId, area, method, path);
  const f = areaChecks.get(area);
  return f ? f(caller, userId, area, method, path) : false;
}

/** Prüft einen angemeldeten Aufrufer gegen die Entscheidung; wirft Graph-Fehler. */
export async function authorize(caller: Caller, method: string, path: string, d: Decision = decide(method, path)): Promise<void> {
  if (d.kind === "public") return;
  if (caller.app) {
    if (d.kind === "delegatedOnly") throw new GraphError(403, "ErrorAccessDenied", "auth.delegatedOnly");
    if (d.kind === "unmapped") throw Insufficient();
    if (d.me) throw MeNeedsUser();
    if (!d.roles.some((r) => caller.app!.roles.includes(r))) throw denied(d.area);
    return;
  }
  if (d.kind !== "check") return;
  if (d.userId !== undefined && PERSONAL.has(d.area) && !isSelf(caller, d.userId)) {
    if (!(await isShared(caller, d.userId, d.area, method, path))) throw AccessDenied();
  }
}

/** Ressource eines Abos ("me/messages", "users/{id}/events" …) wie einen GET darauf prüfen. */
export async function authorizeSubscriptionResource(caller: Caller, resource: string) {
  const p = "/v1.0/" + resource.replace(/^\/+/, "").replace(/^v1\.0\//, "").split("?")[0];
  await authorize(caller, "GET", p);
}

const pathOf = (req: FastifyRequest) => req.url.split("?")[0];

/**
 * Globaler Hook. Er greift, sobald ein Aufrufer feststellbar ist (Authorization-Kopf oder Test-Anmeldung);
 * ohne Kopf melden die Routen selbst 401. Nicht vorhandene Routen bleiben 404.
 */
export function installPermissions(app: FastifyInstance) {
  app.addHook("onRequest", async (req) => {
    if (req.is404 || !req.routeOptions.url) return;
    const path = pathOf(req);
    const d = decide(req.method, path);
    if (d.kind === "public") return;
    if (!req.headers.authorization && !hasAuthOverride()) return;
    await authorize(await authenticate(req), req.method, path, d);
  });
  // Abos: die Ressource steht im Körper, daher erst nach dem Einlesen prüfen
  app.addHook("preHandler", async (req) => {
    if (req.method !== "POST" || pathOf(req) !== "/v1.0/subscriptions") return;
    if (!req.headers.authorization && !hasAuthOverride()) return;
    const resource = (req.body as { resource?: unknown } | undefined)?.resource;
    if (typeof resource === "string" && resource) await authorizeSubscriptionResource(await authenticate(req), resource);
  });
}

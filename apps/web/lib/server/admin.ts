// Darf die angemeldete Person das Admin Center sehen? Gleiche Regel wie die Graph (GRAPH_ADMIN_GROUPS, Claim "groups"
// im Access-Token): Mitglied einer Admin-Gruppe. Das ist nur die Sicht der Oberfläche; die Graph prüft jede Abfrage selbst.
import "server-only";
import { serverConfig } from "./config";
import type { Session } from "./session";

function adminGroups(): Set<string> {
  return new Set((process.env.GRAPH_ADMIN_GROUPS ?? "plattform-admins").split(",").map((g) => g.trim().toLowerCase()).filter(Boolean));
}

/** Gruppen aus dem Access-Token (Pfade wie "/GR-Plattform-Admins" auf den Namen gekürzt). */
function tokenGroups(at: string): string[] {
  try {
    const p = JSON.parse(Buffer.from(at.split(".")[1] ?? "", "base64url").toString("utf8")) as { groups?: unknown };
    return Array.isArray(p.groups) ? p.groups.filter((g): g is string => typeof g === "string").map((g) => g.replace(/^.*\//, "").toLowerCase()) : [];
  } catch {
    return [];
  }
}

export function isAdmin(s: Session): boolean {
  if (serverConfig.authMode === "dev") return true;
  const wanted = adminGroups();
  return tokenGroups(s.at).some((g) => wanted.has(g));
}

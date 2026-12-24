// Darf die angemeldete Person "Meine Sitzungen" sehen? Gleiche Liste wie die Graph (FERN_SITZUNGEN_BENUTZER,
// Keycloak-Benutzernamen, leer = aus). Nur die Sicht der Oberfläche; die Graph prüft jede Anfrage selbst.
import "server-only";
import { serverConfig } from "./config";
import type { Session } from "./session";

export function fernErlaubt(s: Session): boolean {
  if (serverConfig.authMode === "dev") return true;
  const erlaubt = new Set((process.env.FERN_SITZUNGEN_BENUTZER ?? "").split(",").map((u) => u.trim().toLowerCase()).filter(Boolean));
  return !!s.user.username && erlaubt.has(s.user.username.toLowerCase());
}

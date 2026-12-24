// Darf die angemeldete Person den Tunnel zum Cloud-PC benutzen? Gleiche Liste wie die Graph (TUNNEL_BENUTZER,
// Keycloak-Benutzernamen, leer = aus). Nur die Sicht der Oberfläche; die Graph prüft jede Anfrage selbst, und wer
// im Tunnel durchkommt, entscheidet allein der Pförtner im LAN.
import "server-only";
import { serverConfig } from "./config";
import type { Session } from "./session";

export function tunnelErlaubt(s: Session): boolean {
  if (serverConfig.authMode === "dev") return true;
  const erlaubt = new Set((process.env.TUNNEL_BENUTZER ?? "").split(",").map((u) => u.trim().toLowerCase()).filter(Boolean));
  return !!s.user.username && erlaubt.has(s.user.username.toLowerCase());
}

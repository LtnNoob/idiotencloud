// Tunnel zum Cloud-Rechner: Einstellungen ausschliesslich aus Umgebungsvariablen, bei jedem Zugriff frisch gelesen.
//   TUNNEL_BENUTZER           Keycloak-Benutzernamen (Komma-Liste), die einen Tunnel öffnen dürfen; leer = Funktion aus
//   TUNNEL_TOR_TOKEN_SHA256   SHA-256 (hex) des Tokens, mit dem sich der Pförtner anmeldet; leer = kein Pförtner kommt
//                             herein. Das Token selbst liegt nur auf dem Pförtner.
//   TUNNEL_TOR_OEFFENTLICH    öffentlicher WireGuard-Schlüssel des Pförtners (hex); die Oberfläche bekommt ihn mit dem Ticket
//   TUNNEL_ORIGINS            erlaubte Origin-Werte der Browser-Seite (Komma-Liste, Standard https://wolke.example)
//   TUNNEL_MFA_PFLICHT        "1" = nur mit starker Anmeldung (dieselbe Prüfung wie FERN_MFA_PFLICHT, fern/config.ts)
//   TUNNEL_TICKET_SEKUNDEN    Gültigkeit eines Einmal-Tickets (Standard 30)
const liste = (name: string, fallback = "") =>
  (process.env[name] ?? fallback).split(",").map((s) => s.trim()).filter(Boolean);

export const tunnelConfig = {
  get benutzer(): Set<string> { return new Set(liste("TUNNEL_BENUTZER").map((s) => s.toLowerCase())); },
  get torTokenSha256(): string { return (process.env.TUNNEL_TOR_TOKEN_SHA256 ?? "").trim().toLowerCase(); },
  /** TUNNEL_TOR_OEFFENTLICH: öffentlicher WireGuard-Schlüssel des Pförtners (64 Hex-Zeichen), "" wenn nicht oder falsch gesetzt */
  get torOeffentlich(): string {
    const s = (process.env.TUNNEL_TOR_OEFFENTLICH ?? "").trim().toLowerCase();
    return /^[0-9a-f]{64}$/.test(s) ? s : "";
  },
  get origins(): Set<string> { return new Set(liste("TUNNEL_ORIGINS", "https://wolke.example")); },
  get mfaPflicht(): boolean { return process.env.TUNNEL_MFA_PFLICHT === "1" || process.env.TUNNEL_MFA_PFLICHT === "true"; },
  get ticketMs(): number {
    const n = Number(process.env.TUNNEL_TICKET_SEKUNDEN);
    return (Number.isFinite(n) && n > 0 ? n : 30) * 1000;
  },
};

/** Darf dieser Benutzername einen Tunnel öffnen? */
export const tunnelErlaubt = (username: string | undefined) =>
  !!username && tunnelConfig.benutzer.has(username.toLowerCase());

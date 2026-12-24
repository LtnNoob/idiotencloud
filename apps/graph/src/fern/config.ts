// Meine Sitzungen (Fernzugriff auf eigene Claude-Code-Sitzungen über einen Begleiter auf dem eigenen Rechner):
// Einstellungen ausschliesslich aus Umgebungsvariablen, bei jedem Zugriff frisch gelesen (Tests setzen sie um).
//   FERN_SITZUNGEN_BENUTZER   Keycloak-Benutzernamen (Komma-Liste), die die Funktion nutzen dürfen; leer = Funktion aus
//   FERN_MFA_PFLICHT          "1" = nur mit starker Anmeldung (Claims acr/amr, siehe starkAngemeldet)
//   FERN_MFA_ACR              acr-Werte, die als stark gelten (Komma-Liste, z. B. "gold,2"; Standard leer)
//   FERN_MFA_AMR              amr-Werte, von denen einer genügt (Standard "otp,mfa,hwk,swk,webauthn,totp")
//   FERN_KOPPELCODE_MINUTEN   Gültigkeit eines Kopplungscodes (Standard 10)
//   FERN_MAX_GERAETE          Geräte je Benutzer (Standard 10)
//   FERN_GERAET_MAX_TAGE      Höchstalter eines Geräte-Tokens in Tagen, danach neu koppeln (Standard: unbegrenzt)
const liste = (name: string, fallback = "") =>
  (process.env[name] ?? fallback).split(",").map((s) => s.trim()).filter(Boolean);
const zahl = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const fernConfig = {
  get benutzer(): Set<string> { return new Set(liste("FERN_SITZUNGEN_BENUTZER").map((s) => s.toLowerCase())); },
  get mfaPflicht(): boolean { return process.env.FERN_MFA_PFLICHT === "1" || process.env.FERN_MFA_PFLICHT === "true"; },
  get mfaAcr(): Set<string> { return new Set(liste("FERN_MFA_ACR")); },
  get mfaAmr(): Set<string> { return new Set(liste("FERN_MFA_AMR", "otp,mfa,hwk,swk,webauthn,totp").map((s) => s.toLowerCase())); },
  get koppelcodeMs(): number { return zahl("FERN_KOPPELCODE_MINUTEN", 10) * 60_000; },
  get maxGeraete(): number { return zahl("FERN_MAX_GERAETE", 10); },
  /** 0 = unbegrenzt */
  get geraetMaxMs(): number { return zahl("FERN_GERAET_MAX_TAGE", 0) * 86_400_000; },
};

/** Darf dieser Benutzername die Funktion nutzen? */
export const fernErlaubt = (username: string | undefined) =>
  !!username && fernConfig.benutzer.has(username.toLowerCase());

/**
 * Belegt das Token eine starke Anmeldung? acr (Keycloak: "Level of Authentication" über die Zuordnung ACR → LoA des
 * Realms) aus FERN_MFA_ACR oder ein amr-Eintrag (Keycloak-Mapper "Authentication Method Reference") aus FERN_MFA_AMR.
 */
export function starkAngemeldet(claims: Record<string, unknown>): boolean {
  const acr = claims.acr === undefined || claims.acr === null ? "" : String(claims.acr);
  if (acr && fernConfig.mfaAcr.has(acr)) return true;
  const amr = Array.isArray(claims.amr) ? claims.amr.map((x) => String(x).toLowerCase()) : [];
  const ok = fernConfig.mfaAmr;
  return amr.some((a) => ok.has(a));
}

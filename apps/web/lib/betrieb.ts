// Betriebsart aus der Umgebung – ohne "server-only", damit auch proxy.ts es nutzen kann (keine Geheimnisse hier).

const origins = () => (process.env.APP_ORIGINS ?? "http://localhost:3000").split(",").map((s) => s.trim()).filter(Boolean);

/** Läuft die Oberfläche unter einer https-Adresse? Dann ist es Betrieb, nicht Entwicklung. */
export const httpsBetrieb = () => origins().some((o) => /^https:/i.test(o));

/** Cookies nur über HTTPS: ausdrücklich (COOKIE_SECURE=1/0) oder von selbst, sobald alle Adressen https sind. */
export function secureCookies(): boolean {
  if (process.env.COOKIE_SECURE === "1") return true;
  if (process.env.COOKIE_SECURE === "0") return false;
  const o = origins();
  return o.length > 0 && o.every((x) => /^https:/i.test(x));
}

/**
 * Attrappen-Anmeldung (AUTH_MODE=dev) und Testzugang (WEB_TEST_LOGIN=1) gibt es nur auf Entwicklungsinstanzen (http).
 * Unter einer https-Adresse wirken die Schalter nicht – ein versehentlich gesetzter Wert öffnet den Betrieb nicht.
 */
export const devAuth = () => process.env.AUTH_MODE === "dev" && !httpsBetrieb();
export const testLogin = () => process.env.WEB_TEST_LOGIN === "1" && !httpsBetrieb();

/**
 * Cookie-Namen. Mit HTTPS tragen sie das Präfix "__Host-": Der Browser nimmt sie dann nur von genau dieser Adresse an
 * (Secure, Path=/, ohne Domain) – eine Nachbar-Subdomain kann der Person keine fremde Sitzung unterschieben.
 */
export const sessionCookie = () => (secureCookies() ? "__Host-ic_s" : "ic_s");
export const flowCookie = () => (secureCookies() ? "__Host-ic_flow" : "ic_flow");
/** "__Host-" verlangt Path=/; ohne HTTPS bleibt der Ablauf-Cookie auf /api/auth begrenzt. */
export const flowCookiePath = () => (secureCookies() ? "/" : "/api/auth");

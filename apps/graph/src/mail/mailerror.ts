// Fehler fremder Mailserver verständlich einordnen (Anmeldung falsch, App-Passwort nötig, nicht erreichbar,
// Zertifikat ungültig, kein TLS) – ohne die Rohmeldung des Servers durchzureichen; die kann Benutzernamen oder
// Teile der Anmeldung enthalten. Rohtexte gehen nur gefiltert (scrubSecret) und gekürzt in Upstream-Meldungen.
import { GraphError } from "../errors.js";
import type { Schluessel } from "../i18n/index.js";

export type ExternalErrorKind = "authenticationFailed" | "appPasswordRequired" | "unreachable" | "certificateInvalid" | "tlsUnavailable" | "failed";

// ERR_SSL_* sind Protokollfehler (z. B. falscher Port), keine Zertifikatsfehler
const CERT = /^(CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_(VERIFY|GET)_|ERR_TLS_CERT_ALTNAME_INVALID|HOSTNAME_MISMATCH)/;
const NET = /^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|ESOCKET|ECONNECTION|ETIMEOUT|EDNS|NoConnection|EBLOCKED|CONNECT_TIMEOUT|GREETING_TIMEOUT|UPGRADE_TIMEOUT)$/;

interface MailErr { message?: string; code?: string; authenticationFailed?: boolean; serverResponseCode?: string; responseText?: string; response?: string; responseCode?: number; tlsFailed?: boolean; reason?: string; cause?: unknown }

export function classifyMailError(e: unknown): ExternalErrorKind {
  const err = (e ?? {}) as MailErr;
  const all = `${err.message ?? ""} ${err.responseText ?? ""} ${err.response ?? ""} ${err.reason ?? ""}`;
  const codes = [err.code, (err.cause as MailErr | undefined)?.code].filter((c): c is string => typeof c === "string");
  if (/application-specific password|app[- ]?passwor[dt]|WEBALERT|InvalidSecondFactor|web login required/i.test(all)) return "appPasswordRequired";
  if (err.tlsFailed || /does not support STARTTLS|STARTTLS.*(not|nicht)|must issue a STARTTLS/i.test(all) || codes.includes("STARTTLS_INJECTION")) return "tlsUnavailable";
  if (codes.some((c) => CERT.test(c)) || /certificate|self[- ]signed|altnames|unable to verify/i.test(err.message ?? "")) return "certificateInvalid";
  if (err.authenticationFailed || err.serverResponseCode === "AUTHENTICATIONFAILED" || codes.includes("EAUTH") || err.responseCode === 535 || /AUTHENTICATIONFAILED|authentication failed|invalid credentials|login failed|LOGIN.*(fail|denied)|535[ -]/i.test(all)) return "authenticationFailed";
  if (codes.some((c) => NET.test(c)) || /timed? ?out|timeout|ECONNREFUSED|ENOTFOUND|socket hang up|connection closed|unexpected close/i.test(all)) return "unreachable";
  return "failed";
}

const KEY: Record<ExternalErrorKind, { code: string; key: Schluessel }> = {
  authenticationFailed: { code: "ErrorExternalAuthenticationFailed", key: "mail.externalAuthFailed" },
  appPasswordRequired: { code: "ErrorExternalAppPasswordRequired", key: "mail.externalAppPasswordRequired" },
  unreachable: { code: "ErrorExternalServerUnreachable", key: "mail.externalUnreachable" },
  certificateInvalid: { code: "ErrorExternalCertificateInvalid", key: "mail.externalCertificateInvalid" },
  tlsUnavailable: { code: "ErrorExternalTlsUnavailable", key: "mail.externalTlsUnavailable" },
  failed: { code: "ErrorExternalConnectionFailed", key: "mail.externalConnectFailed" },
};

export const externalErrorKey = (k: ExternalErrorKind) => KEY[k].key;
export const externalErrorCode = (k: ExternalErrorKind) => KEY[k].code;
export const kindOfCode = (code: string): ExternalErrorKind | undefined =>
  (Object.keys(KEY) as ExternalErrorKind[]).find((k) => KEY[k].code === code);

/** Fehler beim Verbinden/Anmelden als Graph-Fehler; status 400 beim Prüfen (Anlegen/Ändern), 502 im laufenden Betrieb. */
export function externalError(e: unknown, host: string, port: number, status = 502): GraphError {
  const k = classifyMailError(e);
  return new GraphError(status, KEY[k].code, KEY[k].key, { host, port });
}

/** Passwort (auch base64, wie in AUTH PLAIN/LOGIN) aus einem Rohtext entfernen und kürzen. */
export function scrubSecret(msg: string, secrets: (string | undefined)[]): string {
  let out = msg;
  for (const s of secrets) {
    if (!s || s.length < 3) continue;
    for (const v of [s, Buffer.from(s).toString("base64")]) out = out.split(v).join("***");
  }
  return out.replace(/\s+/g, " ").slice(0, 300);
}

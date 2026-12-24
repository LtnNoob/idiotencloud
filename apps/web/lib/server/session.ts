// Sitzung als verschlüsseltes, httpOnly-Cookie (SameSite=Lax), bei Bedarf in Stücke geteilt.
// Die Tokens bleiben im Server: der Browser sieht nur den verschlüsselten Wert.
import "server-only";
import { cookies } from "next/headers";
import { serverConfig } from "./config";
import { sessionCookie } from "@/lib/betrieb";
import { seal, unseal } from "./seal";

export interface SessionUser {
  sub: string;
  name: string;
  email: string;
  username: string;
  /** Keycloak-Claim "locale" */
  locale?: string;
}

export interface Session {
  v: 1;
  /** Access-Token (aud idiotencloud-graph) */
  at: string;
  /** Refresh-Token */
  rt?: string;
  /** Ablauf des Access-Tokens (ms seit 1970) */
  exp: number;
  /** Ablauf des Refresh-Tokens (ms) */
  rexp?: number;
  /** ID-Token für den Keycloak-Logout (id_token_hint) */
  idt?: string;
  user: SessionUser;
  /** "test": Sitzung des Testzugangs (anderer Keycloak-Client) */
  cl?: "test";
}

const NAME = sessionCookie();
/** Name vor dem Präfix "__Host-": wird beim Abmelden mit entfernt */
const OLD_NAME = "ic_s";
const PURPOSE = "session";
const CHUNK = 3800;
const MAX_CHUNKS = 6;
type CookieStore = Awaited<ReturnType<typeof cookies>>;

export const DEV_SESSION: Session = {
  v: 1,
  at: "dev",
  exp: Date.now() + 365 * 86400000,
  user: { sub: "dev-alex", name: "Alex Nordmann", email: "alex@wolke.example", username: "alex" },
};

function readRaw(store: CookieStore): string | undefined {
  const parts: string[] = [];
  for (let i = 0; i < MAX_CHUNKS; i++) {
    const c = store.get(`${NAME}.${i}`)?.value;
    if (!c) break;
    parts.push(c);
  }
  return parts.length ? parts.join("") : undefined;
}

export async function getSession(): Promise<Session | undefined> {
  if (serverConfig.authMode === "dev") return DEV_SESSION;
  const store = await cookies();
  const s = unseal<Session>(readRaw(store), PURPOSE);
  return s?.v === 1 ? s : undefined;
}

export function cookieOptions(maxAgeSec?: number) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: serverConfig.secureCookies,
    path: "/",
    ...(maxAgeSec !== undefined ? { maxAge: maxAgeSec } : {}),
  };
}

/** Sitzung in den Cookie-Speicher der aktuellen Antwort schreiben (Route-Handler). */
export function writeSession(store: CookieStore, s: Session) {
  const value = seal(s, PURPOSE);
  const chunks = value.match(new RegExp(`.{1,${CHUNK}}`, "g")) ?? [];
  if (chunks.length > MAX_CHUNKS) throw new Error("Sitzung zu gross.");
  // Cookie lebt so lange wie das Refresh-Token (SSO-Sitzung bei Keycloak); ohne Angabe höchstens 400 Tage
  const until = s.rexp ?? (s.rt ? Date.now() + 400 * 86400000 : s.exp);
  const maxAge = Math.max(60, Math.floor((until - Date.now()) / 1000));
  chunks.forEach((c, i) => store.set(`${NAME}.${i}`, c, cookieOptions(maxAge)));
  for (let i = chunks.length; i < MAX_CHUNKS; i++) if (store.get(`${NAME}.${i}`)) store.delete(`${NAME}.${i}`);
}

export function clearSession(store: CookieStore) {
  for (const n of new Set([NAME, OLD_NAME])) for (let i = 0; i < MAX_CHUNKS; i++) if (store.get(`${n}.${i}`)) store.set(`${n}.${i}`, "", cookieOptions(0));
}

/** Nur Vorhandensein (für proxy.ts, ohne Entschlüsselung). */
export const SESSION_COOKIE_PREFIX = `${NAME}.0`;

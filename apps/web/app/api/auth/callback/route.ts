import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { exchangeCode, originFor } from "@/lib/server/oidc";
import { unseal } from "@/lib/server/seal";
import { writeSession } from "@/lib/server/session";
import { safeReturnTo } from "@/lib/server/returnto";
import { serverConfig } from "@/lib/server/config";
import { cookieOptions } from "@/lib/server/session";
import { flowCookie, flowCookiePath } from "@/lib/betrieb";
import { registerGraphSession } from "@/lib/server/graph-session";
import { matchLocale } from "@/i18n/locales";
import { toIanaZone } from "@/i18n/timezone";

export const dynamic = "force-dynamic";

interface Flow { state: string; nonce: string; verifier: string; returnTo: string; redirectUri: string }

export async function GET(req: Request) {
  const url = new URL(req.url);
  const origin = originFor(req);
  const store = await cookies();
  const flow = unseal<Flow>(store.get(flowCookie())?.value, "flow");
  store.set(flowCookie(), "", { ...cookieOptions(0), path: flowCookiePath() });
  const fail = (code: string) => NextResponse.redirect(`${origin}/signed-out?error=${encodeURIComponent(code)}`);
  if (url.searchParams.get("error")) return fail(url.searchParams.get("error")!);
  const code = url.searchParams.get("code");
  if (!flow || !code || url.searchParams.get("state") !== flow.state) return fail("invalid_state");
  try {
    const s = await exchangeCode(code, flow.verifier, flow.redirectUri, flow.nonce);
    writeSession(store, s);
    await seedPreferences(store, s.at);
    // Sitzung dieses Geräts an die Graph übergeben; Fehler werden nur protokolliert
    void registerGraphSession(s);
  } catch (e) {
    console.error("Anmeldung fehlgeschlagen:", (e as Error).message);
    return fail("token_exchange");
  }
  return NextResponse.redirect(`${origin}${safeReturnTo(flow.returnTo)}`);
}

/** Sprache und Zeitzone aus mailboxSettings übernehmen (Sprache nur, wenn noch keine gewählt ist). */
async function seedPreferences(store: Awaited<ReturnType<typeof cookies>>, token: string) {
  try {
    const res = await fetch(`${serverConfig.graphUrl}/v1.0/me/mailboxSettings`, { headers: { authorization: `Bearer ${token}` }, cache: "no-store", signal: AbortSignal.timeout(5000) });
    if (!res.ok) return;
    const ms = (await res.json()) as { language?: { locale?: string }; timeZone?: string };
    const opts = { path: "/", sameSite: "lax" as const, maxAge: 400 * 86400, secure: serverConfig.secureCookies };
    const lang = matchLocale(ms.language?.locale);
    if (lang && !store.get("ic_lang")) store.set("ic_lang", lang, opts);
    const tz = toIanaZone(ms.timeZone);
    if (tz) store.set("ic_tz", tz, opts);
  } catch {
    /* Graph nicht erreichbar: Standardwerte */
  }
}
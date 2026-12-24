import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { serverConfig } from "@/lib/server/config";
import { getDiscovery, originFor } from "@/lib/server/oidc";
import { clearSession, getSession } from "@/lib/server/session";
import { freshSession } from "@/lib/server/fresh";
import { signOutGraphSession } from "@/lib/server/graph-session";

export const dynamic = "force-dynamic";

// Abmelden nur per POST (Formular), damit fremde Seiten niemanden per Link abmelden.
// Ablauf: Graph-Sitzung dieses Geräts beenden -> Cookie weg -> Keycloak end_session (beendet die SSO-Sitzung; Keycloak
// meldet das per Back-Channel-Logout an alle Dienste dieser Sitzung) -> zurück auf /signed-out.
// Greppbar im Log: "[abmelden]".
export async function POST(req: Request) {
  const origin = originFor(req);
  // frisches Token, damit die Graph dieses Gerät (sid) abmelden kann
  const s = (await freshSession().catch(() => undefined)) ?? (await getSession());
  if (s) await signOutGraphSession(s);
  const store = await cookies();
  clearSession(store);
  if (serverConfig.authMode === "dev") return NextResponse.redirect(`${origin}/signed-out`, 303);
  const d = await getDiscovery().catch(() => undefined);
  if (!d?.end_session_endpoint) {
    console.warn("[abmelden] Keycloak-Abmeldung nicht möglich: end_session_endpoint fehlt");
    return NextResponse.redirect(`${origin}/signed-out`, 303);
  }
  const u = new URL(d.end_session_endpoint);
  // Keycloak verlangt, dass client_id zum Aussteller des id_token_hint passt. Sitzungen des Testzugangs stammen vom
  // Test-Client; dessen Kennung gilt nur, solange der Testzugang eingeschaltet ist (sonst ohne Hinweis -> Keycloak fragt nach).
  const test = s?.cl === "test";
  const hint = s?.idt && (!test || serverConfig.testLogin) ? s.idt : undefined;
  u.searchParams.set("client_id", test && hint ? serverConfig.testClientId : serverConfig.clientId);
  u.searchParams.set("post_logout_redirect_uri", `${origin}/signed-out`);
  if (hint) u.searchParams.set("id_token_hint", hint);
  console.info(`[abmelden] weiter zu Keycloak (${test ? "Testzugang" : "Anmeldung"}${hint ? "" : ", ohne id_token_hint"})`);
  return NextResponse.redirect(u.toString(), 303);
}

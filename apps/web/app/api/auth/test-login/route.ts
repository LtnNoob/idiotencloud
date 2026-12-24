// Testzugang NUR für die Entwicklungsinstanz (WEB_TEST_LOGIN=1): Anmeldung per Password-Grant über den
// Test-Client, weil der Browser-Login von Keycloak zwingend zum AD-Broker führt und der lokale Testbenutzer
// graph-test dort nicht existiert. Im Betrieb ist der Weg abgeschaltet (404).
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { serverConfig } from "@/lib/server/config";
import { originFor, passwordLogin } from "@/lib/server/oidc";
import { safeReturnTo } from "@/lib/server/returnto";
import { writeSession } from "@/lib/server/session";
import { registerGraphSession } from "@/lib/server/graph-session";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (!serverConfig.testLogin) return new Response(null, { status: 404 });
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return new Response(null, { status: 403 });
  const form = await req.formData();
  const origin = originFor(req);
  try {
    const s = await passwordLogin(String(form.get("username") ?? ""), String(form.get("password") ?? ""));
    writeSession(await cookies(), s);
    void registerGraphSession(s);
  } catch (e) {
    console.warn("Testzugang abgelehnt:", (e as Error).message);
    return NextResponse.redirect(`${origin}/signed-out?error=test_login`, 303);
  }
  return NextResponse.redirect(`${origin}${safeReturnTo(String(form.get("returnTo") ?? "/"))}`, 303);
}

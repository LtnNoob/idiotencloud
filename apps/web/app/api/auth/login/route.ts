import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { serverConfig } from "@/lib/server/config";
import { getDiscovery, originFor, pkceChallenge, randomToken } from "@/lib/server/oidc";
import { seal } from "@/lib/server/seal";
import { cookieOptions } from "@/lib/server/session";
import { safeReturnTo } from "@/lib/server/returnto";
import { flowCookie, flowCookiePath } from "@/lib/betrieb";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const returnTo = safeReturnTo(url.searchParams.get("returnTo"));
  const origin = originFor(req);
  if (serverConfig.authMode === "dev") return NextResponse.redirect(`${origin}${returnTo}`);
  const d = await getDiscovery();
  const state = randomToken();
  const nonce = randomToken();
  const verifier = randomToken(48);
  const redirectUri = `${origin}/api/auth/callback`;
  const store = await cookies();
  store.set(flowCookie(), seal({ state, nonce, verifier, returnTo, redirectUri }, "flow"), { ...cookieOptions(600), path: flowCookiePath() });
  // stufe=cloudpc: Nachfrage für den Cloud-PC. Keycloak fragt dann das AD-Kennwort neu ab (prompt=login) und verlangt
  // wegen des Scopes "cloudpc" einen Einmalcode; der bestandene Einmalcode steht danach als amr im Token (Ansible-Repo
  // tools/keycloak/cloudpc_nachfrage.sh). Die Graph gibt ein Tunnel-Ticket nur mit diesem Vermerk.
  const cloudpc = url.searchParams.get("stufe") === "cloudpc";
  const auth = new URL(d.authorization_endpoint);
  auth.search = new URLSearchParams({
    client_id: serverConfig.clientId,
    response_type: "code",
    scope: cloudpc ? `${serverConfig.scope} cloudpc` : serverConfig.scope,
    redirect_uri: redirectUri,
    state,
    nonce,
    code_challenge: pkceChallenge(verifier),
    code_challenge_method: "S256",
    ...(cloudpc || url.searchParams.get("prompt") === "login" ? { prompt: "login" } : {}),
  }).toString();
  return NextResponse.redirect(auth.toString());
}

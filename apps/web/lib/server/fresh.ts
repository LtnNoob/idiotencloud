// Sitzung lesen und bei Bedarf auffrischen (Route-Handler).
import "server-only";
import { cookies } from "next/headers";
import { serverConfig } from "./config";
import { needsRefresh, OidcError, refreshSession } from "./oidc";
import { clearSession, getSession, writeSession, type Session } from "./session";

export async function freshSession(): Promise<Session | undefined> {
  let s = await getSession();
  if (!s) return undefined;
  if (serverConfig.authMode === "dev" || !needsRefresh(s)) return s;
  const store = await cookies();
  try {
    s = await refreshSession(s);
    writeSession(store, s);
    return s;
  } catch (e) {
    if (e instanceof OidcError) {
      clearSession(store);
      return undefined;
    }
    throw e;
  }
}

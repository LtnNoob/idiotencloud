// Angemeldete Geräte (Sitzungen der Graph): auflisten (GET), überall abmelden (DELETE). Einstellungen › Sicherheit.
import { cookies } from "next/headers";
import { serverConfig } from "@/lib/server/config";
import { freshSession } from "@/lib/server/fresh";
import { listGraphSessions, signOutEverywhere } from "@/lib/server/graph-session";
import { clearSession } from "@/lib/server/session";

export const dynamic = "force-dynamic";

const err = (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status });

function sameOrigin(req: Request) {
  const site = req.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  const o = req.headers.get("origin");
  return !o || serverConfig.appOrigins.includes(o);
}

export async function GET() {
  const s = await freshSession();
  if (!s) return err(401, "sessionExpired", "Nicht angemeldet.");
  try {
    const res = await listGraphSessions(s);
    return new Response(await res.text(), { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "application/json", "cache-control": "no-store" } });
  } catch {
    return err(502, "serviceNotAvailable", "Die IdiotenCloud Graph ist nicht erreichbar.");
  }
}

export async function DELETE(req: Request) {
  if (!sameOrigin(req)) return err(403, "Authorization_RequestDenied", "Anfrage von fremdem Ursprung abgelehnt.");
  const s = await freshSession();
  if (!s) return err(401, "sessionExpired", "Nicht angemeldet.");
  try {
    const res = await signOutEverywhere(s);
    if (res.ok) clearSession(await cookies());
    return new Response(res.status === 204 ? null : await res.text(), { status: res.status, headers: { "cache-control": "no-store" } });
  } catch {
    return err(502, "serviceNotAvailable", "Die IdiotenCloud Graph ist nicht erreichbar.");
  }
}

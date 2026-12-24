// Next.js-Proxy (früher middleware): strenge CSP mit Nonce je Anfrage, Anmeldepflicht für alle Seiten.
import { NextResponse, type NextRequest } from "next/server";
import { devAuth as devAuthOn, sessionCookie } from "@/lib/betrieb";

const PUBLIC = ["/signed-out", "/api/auth/", "/favicon", "/manifest.webmanifest", "/icons/", "/icon.svg", "/_next/", "/sw.js"];

// tunnel: Seite /cloudpc. Nur dort darf WebAssembly übersetzt werden ('wasm-unsafe-eval': der Tunnel-Client ist eine
// .wasm-Datei von derselben Herkunft) und nur dort wird die WebSocket-Verbindung zur eigenen Herkunft ausdrücklich genannt
// (ältere Browser zählen wss:// nicht zu 'self'). Alle anderen Seiten behalten die strengere Fassung.
function csp(nonce: string, tunnel = false, host = "") {
  const office = (process.env.OFFICE_ORIGINS ?? "https://office.wolke.example,https://cloud.wolke.example").split(",").map((s) => s.trim()).filter(Boolean).join(" ");
  const issuer = new URL(process.env.OIDC_ISSUER ?? "https://auth.wolke.example").origin;
  const dev = process.env.NODE_ENV === "development";
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}${tunnel ? " 'wasm-unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    "media-src 'self' blob:",
    `connect-src 'self'${dev ? " ws:" : ""}${tunnel && /^[a-z0-9.-]+(:\d+)?$/i.test(host) ? ` wss://${host}` : ""}`,
    `frame-src 'self' blob: ${office}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    `form-action 'self' ${issuer} ${office}`,
    "frame-ancestors 'none'",
  ].join("; ");
}

export function proxy(req: NextRequest) {
  const { pathname, search } = req.nextUrl;
  const isApi = pathname.startsWith("/api/");
  const isPublic = PUBLIC.some((p) => pathname.startsWith(p));
  const devAuth = devAuthOn();
  // Anlegen per Adresse (?new=…) nur aus der Suite heraus: kommt die Seite von fremder Stelle, fällt der Parameter weg
  if ((pathname === "/files" || pathname === "/notes") && req.nextUrl.searchParams.has("new") && ["cross-site", "same-site"].includes(req.headers.get("sec-fetch-site") ?? "")) {
    const clean = new URL(req.url);
    clean.searchParams.delete("new");
    return NextResponse.redirect(clean);
  }
  if (!isApi && !isPublic && !devAuth && !req.cookies.get(`${sessionCookie()}.0`)) {
    const login = new URL("/api/auth/login", req.url);
    login.searchParams.set("returnTo", pathname + search);
    return NextResponse.redirect(login);
  }
  if (isApi) return NextResponse.next();
  const nonce = btoa(crypto.randomUUID());
  const policy = csp(nonce, pathname === "/cloudpc" || pathname.startsWith("/cloudpc/"), req.headers.get("host") ?? "");
  const headers = new Headers(req.headers);
  headers.set("x-nonce", nonce);
  headers.set("content-security-policy", policy);
  const res = NextResponse.next({ request: { headers } });
  res.headers.set("content-security-policy", policy);
  return res;
}

export const config = {
  matcher: [{ source: "/((?!_next/static|_next/image|favicon.ico).*)" }],
};

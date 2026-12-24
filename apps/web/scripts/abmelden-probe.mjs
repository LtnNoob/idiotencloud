// Abmelden im echten Browser belegen (Entwicklungsinstanz mit WEB_TEST_LOGIN=1): Testzugang graph-test anmelden ->
// Konto-Menü -> "Abmelden" -> Keycloak end_session -> Ankunft auf /signed-out -> /api/graph/v1.0/me = 401.
// Aufruf auf dem Entwicklungsserver (Playwright aus ~/igraph-web-pw, Zugangsdaten aus dev.env, nie ausgegeben):
//   set -a; . ~/.config/idiotencloud-graph/dev.env; set +a; node apps/web/scripts/abmelden-probe.mjs [port]
// Immer über http://localhost:<port> (so steht es in den erlaubten Rücksprüngen des Test-Clients).
// Ausgabe ohne Tokens/Cookies; greppbar "ABMELDEN-PROBE"; Ende mit Exit-Code 0 nur, wenn alles stimmt.
import { createRequire } from "node:module";
const { chromium } = createRequire(`${process.env.HOME}/igraph-web-pw/`)("playwright");
const PORT = process.argv[2] ?? "3100";
const BASE = `http://localhost:${PORT}`;
const log = (...a) => console.log("ABMELDEN-PROBE", ...a);
const browser = await chromium.launch();
const ctx = await browser.newContext({ locale: "de-DE" });
const page = await ctx.newPage();
const seen = [];
page.on("request", (r) => { if (r.isNavigationRequest()) seen.push(`${r.method()} ${r.url().replace(/\?.*/, "")}`); });
let ok = true;
const check = (name, cond, detail = "") => { log(`${cond ? "ok  " : "FEHLER"} ${name}${detail ? `: ${detail}` : ""}`); ok &&= !!cond; };
try {
  await page.goto(`${BASE}/signed-out`, { waitUntil: "domcontentloaded" });
  await Promise.all([
    page.waitForURL((u) => !u.pathname.startsWith("/signed-out"), { timeout: 30000 }),
    page.evaluate(([u, p]) => {
      const f = document.createElement("form"); f.method = "post"; f.action = "/api/auth/test-login";
      for (const [k, v] of [["username", u], ["password", p], ["returnTo", "/"]]) { const i = document.createElement("input"); i.name = k; i.value = v; f.appendChild(i); }
      document.body.appendChild(f); f.submit();
    }, [process.env.GRAPH_TEST_USER, process.env.GRAPH_TEST_PASSWORD]),
  ]);
  await page.waitForSelector("button.ic-me", { timeout: 30000 });
  check("angemeldet", true, new URL(page.url()).pathname);
  check("vorher /api/graph/v1.0/me = 200", (await page.request.get(`${BASE}/api/graph/v1.0/me`)).status() === 200);
  seen.length = 0;
  await page.click("button.ic-me");
  await page.waitForSelector('[role="menu"] button[type="submit"]');
  await Promise.all([
    page.waitForURL((u) => u.pathname.startsWith("/signed-out") && u.origin === BASE, { timeout: 30000 }).catch(() => undefined),
    page.click('[role="menu"] button[type="submit"]'),
  ]);
  await page.waitForLoadState("domcontentloaded");
  log("Navigationen nach dem Klick:\n  " + (seen.join("\n  ") || "KEINE"));
  const u = new URL(page.url());
  check("über Keycloak end_session", seen.some((s) => /\/protocol\/openid-connect\/logout$/.test(s)));
  check("Ankunft auf /signed-out", u.origin === BASE && u.pathname.startsWith("/signed-out"), `${u.origin}${u.pathname}`);
  check("keine Fehlerseite von Keycloak", !/Parameter client_id|Invalid redirect|invalid_request/i.test(await page.locator("body").innerText()));
  check("danach /api/graph/v1.0/me = 401", (await page.request.get(`${BASE}/api/graph/v1.0/me`)).status() === 401);
  check("Cookie der Sitzung weg", !(await ctx.cookies(BASE)).some((c) => c.name.startsWith("ic_s.") && c.value));
} catch (e) {
  check("Ablauf", false, e.message);
  log("jetzt:", page.url().replace(/\?.*/, ""), "|", (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 300));
}
await browser.close();
log(ok ? "ERGEBNIS bestanden" : "ERGEBNIS NICHT bestanden");
process.exit(ok ? 0 : 1);

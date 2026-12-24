// Screenshots der Weboberfläche mit echter Anmeldung (Keycloak, Testbenutzer graph-test).
// Keycloak erlaubt nur Redirects auf :3000, dort läuft auf dem Entwicklungsserver das Cloud Panel. Der Browser spricht daher
// http://localhost:3000 an; Playwright leitet jede Anfrage dorthin intern auf den Web-Port um.
// Aufruf (vom Verzeichnis mit installiertem playwright):
//   GRAPH_TEST_USER=… GRAPH_TEST_PASSWORD=… node shots.mjs --port 3100 --out /tmp/shots --pages home=/,mail=/mail --variants light,dark,mobile
//   --height 2400: höheres Desktop-Fenster für lange Seiten (der Inhalt scrollt in der Hülle, ein Ganzseitenbild hilft nicht)
//   --click ".ic-waffle": vor jedem Bild einmal auf dieses Element klicken (App-Starter, Kontomenü, Dialoge)
//   --mock sessions,shared: Antworten im Browser nachbilden (Meine Sitzungen; freigegebenes Postfach info@wolke.example)
import { createRequire } from "node:module";
import { mkdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import http from "node:http";
import net from "node:net";

const { chromium } = createRequire(resolve(process.cwd()) + "/")("playwright");
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const PORT = arg("port", "3100");
const OUT = arg("out", "/tmp/igw-shots");
const PAGES = arg("pages", "home=/").split(",").map((p) => { const [k, ...v] = p.split("="); return [k, v.join("=")]; });
const VARIANTS = arg("variants", "light").split(",");
const LOCALE = arg("locale", "de");
const WAIT = Number(arg("wait", process.env.SHOTS_WAIT ?? "1500"));
const HEIGHT = Number(arg("height", "1080"));
const CLICK = arg("click", "");
const MOCK = arg("mock", "");

// Testdaten nur im Werkzeug: graph-test hat keinen gekoppelten Rechner, die Bilder von "Meine Sitzungen" brauchen aber
// Liste und Gespräch. Antworten der Sitzungs-Endpunkte werden im Browser nachgebildet (--mock sessions), die App bleibt unverändert.
async function mockSessions(page) {
  const now = new Date().toISOString();
  const S1 = "11111111-1111-4111-8111-111111111111", S2 = "22222222-2222-4222-8222-222222222222", S3 = "33333333-3333-4333-8333-333333333333";
  const device = { id: "dev1", displayName: "Alex-PC", platform: "win32", version: "0.1.0", online: true, activeRuns: 0, lastSeenDateTime: now, createdDateTime: now };
  const projects = {
    value: [
      { id: "p1", name: "alex", path: "C:\\Users\\alex", lastModifiedDateTime: now, sessions: [
        { id: S1, title: "Projekt", firstPrompt: null, gitBranch: "main", lastModifiedDateTime: now, sizeBytes: 48211 },
        { id: S2, title: "Begleiter auf dem PC einrichten", firstPrompt: null, gitBranch: null, lastModifiedDateTime: now, sizeBytes: 9120 },
      ] },
      { id: "p2", name: "idiotencloud-graph", path: "C:\\Users\\alex\\idiotencloud-graph", lastModifiedDateTime: now, sessions: [
        { id: S3, title: "Handy-Entwurf Kalender", firstPrompt: null, gitBranch: "fix/handy-entwurf", lastModifiedDateTime: now, sizeBytes: 20480 },
      ] },
    ],
    claude: { available: true, version: "2.1.322" },
  };
  const history = {
    value: [
      { role: "user", time: now, parts: [{ type: "text", text: "Wie weit ist der Umzug der Mailkonten?" }] },
      { role: "assistant", time: now, parts: [
        { type: "tool", id: "t1", name: "Bash", input: { command: "git log --oneline -3" }, output: "12f375b scripts/shots.mjs: --click fuer Bilder\n1ed8fec Oberflaeche: Termin-Dialog aus Personen", ok: true },
        { type: "text", text: "Der Umzug ist durch. Offen sind noch **zwei** Punkte:\n\n1. Anmeldung per OAuth für Google\n2. Webhooks für fremde Konten" },
      ] },
    ],
    truncated: false,
  };
  await page.route("**/api/graph/v1.0/me/companions**", (route) => {
    const p = new URL(route.request().url()).pathname;
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (p.endsWith("/me/companions")) return json({ value: [device] });
    if (p.endsWith("/projects")) return json(projects);
    if (p.endsWith("/runs")) return json({ value: [] });
    if (/\/sessions\/[^/]+\/messages$/.test(p)) return json(history);
    return json({ error: { code: "itemNotFound", message: "Testdaten" } }, 404);
  });
}

// Testdaten nur im Werkzeug: graph-test hat kein freigegebenes Postfach. Für die Bilder des Abschnitts „Freigegebene
// Postfächer“ werden /me/sharedMailboxes und /users/info@wolke.example/… im Browser nachgebildet (--mock shared);
// die App bleibt unverändert, Ordner- und Nachrichten-IDs sind echte Graph-IDs (apps/graph/src/mail/ids.ts).
async function mockShared(page) {
  const ADDR = "info@wolke.example";
  const de = LOCALE.startsWith("de");
  const b64 = (s) => Buffer.from(s, "utf8").toString("base64url");
  const fid = (p) => b64(`F\u0000${p}`);
  const mid = (uid) => b64(`INBOX\u00001\u0000${uid}`);
  const ROOT = b64("F\u0000");
  const folders = [
    ["INBOX", "inbox", de ? "Posteingang" : "Inbox", 2, 4],
    ["Drafts", "drafts", de ? "Entwürfe" : "Drafts", 0, 1],
    ["Sent", "sentitems", de ? "Gesendete Elemente" : "Sent Items", 0, 12],
    ["Trash", "deleteditems", de ? "Gelöschte Elemente" : "Deleted Items", 0, 3],
    ["Junk", "junkemail", de ? "Junk-E-Mail" : "Junk Email", 0, 0],
    ["Archive", "archive", de ? "Archiv" : "Archive", 0, 20],
  ].map(([path, wk, name, unread, total]) => ({ id: fid(path), displayName: name, parentFolderId: ROOT, childFolderCount: 0, unreadItemCount: unread, totalItemCount: total, isHidden: false, wellKnownName: wk }));
  const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();
  const person = (name, address) => ({ emailAddress: { name, address } });
  const to = [person("Info IdiotenCloud", ADDR)];
  const msgs = [
    { uid: 4, subject: "Anfrage: Angebot für 10 Arbeitsplätze", from: person("Miriam Vogt", "m.vogt@example.org"), preview: "Guten Tag, wir suchen eine Cloud-Lösung für unser Büro mit zehn Arbeitsplätzen. Können Sie uns ein Angebot machen?", at: ago(1), isRead: false, attach: false, flag: "notFlagged" },
    { uid: 3, subject: "Rechnung 2026-1187", from: person("Buchhaltung Nordlicht GmbH", "rechnung@example.net"), preview: "Anbei die Rechnung für November als PDF.", at: ago(5), isRead: false, attach: true, flag: "flagged" },
    { uid: 2, subject: "Rückfrage zur Domain-Umstellung", from: person("Jonas Keller", "jonas@example.com"), preview: "Hallo, wann wäre ein guter Zeitpunkt für die Umstellung der MX-Einträge?", at: ago(26), isRead: true, attach: false, flag: "notFlagged" },
    { uid: 1, subject: "Vielen Dank für die schnelle Hilfe", from: person("Petra Lindqvist", "petra@example.org"), preview: "Das Problem mit dem Kalender ist gelöst, danke!", at: ago(50), isRead: true, attach: false, flag: "notFlagged" },
  ].map((m) => ({
    "@odata.etag": `W/"${m.uid}"`, id: mid(m.uid), subject: m.subject, bodyPreview: m.preview,
    body: { contentType: "html", content: `<html><body><p>${m.preview}</p><p>Viele Grüße<br>${m.from.emailAddress.name}</p></body></html>` },
    from: m.from, sender: m.from, toRecipients: to, ccRecipients: [], bccRecipients: [], replyTo: [],
    receivedDateTime: m.at, sentDateTime: m.at, createdDateTime: m.at, lastModifiedDateTime: m.at,
    isRead: m.isRead, isDraft: false, hasAttachments: m.attach, importance: "normal", flag: { flagStatus: m.flag },
    parentFolderId: fid("INBOX"), conversationId: b64(`C\u0000<c${m.uid}@example.org>`), inferenceClassification: "focused", categories: [], internetMessageId: `<c${m.uid}@example.org>`,
  }));
  const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  const notFound = (route) => json(route, { error: { code: "itemNotFound", message: "Testdaten" } }, 404);
  await page.route("**/api/graph/v1.0/me/sharedMailboxes**", (route) => json(route, { value: [{ id: ADDR, emailAddress: ADDR, displayName: "Info IdiotenCloud", folderCount: 6 }] }));
  await page.route("**/api/graph/v1.0/users/info*wolke.example/**", (route) => {
    const u = new URL(route.request().url());
    const p = decodeURIComponent(u.pathname).replace(/^.*\/users\/[^/]+/, "");
    const method = route.request().method();
    if (method !== "GET") return /\/sendMail$/.test(p) && method === "POST" ? route.fulfill({ status: 202 }) : notFound(route);
    const folderOf = (id) => folders.find((f) => f.id === id || f.wellKnownName === id);
    let m;
    if (p === "/mailFolders") return json(route, { value: folders });
    if (/^\/mailFolders\/[^/]+\/childFolders$/.test(p)) return json(route, { value: [] });
    if ((m = /^\/mailFolders\/([^/]+)\/messages$/.exec(p))) {
      const other = (u.searchParams.get("$filter") ?? "").includes("'other'");
      return json(route, { value: folderOf(m[1])?.wellKnownName === "inbox" && !other ? msgs : [] });
    }
    if ((m = /^\/mailFolders\/([^/]+)$/.exec(p))) { const f = folderOf(m[1]); return f ? json(route, f) : notFound(route); }
    if (/^\/messages\/[^/]+\/attachments$/.test(p)) return json(route, { value: [] });
    if ((m = /^\/messages\/([^/]+)$/.exec(p))) { const x = msgs.find((y) => y.id === m[1]); return x ? json(route, x) : notFound(route); }
    if (p === "/messages") return json(route, { value: msgs });
    return notFound(route);
  });
}
const MOCKS = new Set(MOCK.split(",").map((m) => m.trim()).filter(Boolean));
const STATE = arg("state", "/tmp/igw-pw-state.json");
const PUBLIC = "http://localhost:3000";
mkdirSync(OUT, { recursive: true });

// Kleiner Proxy für den Browser: localhost:3000 -> 127.0.0.1:PORT, alles andere unverändert (CONNECT für HTTPS).
const proxy = http.createServer((req, res) => {
  const u = new URL(req.url);
  const local = u.host === "localhost:3000" || u.host === "127.0.0.1:3000";
  const up = http.request({ host: local ? "127.0.0.1" : u.hostname, port: local ? PORT : (u.port || 80), path: u.pathname + u.search, method: req.method, headers: req.headers }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  up.on("error", () => { res.writeHead(502); res.end(); });
  req.pipe(up);
});
proxy.on("connect", (req, sock, head) => {
  const [host, port] = req.url.split(":");
  const up = net.connect(Number(port) || 443, host, () => { sock.write("HTTP/1.1 200 OK\r\n\r\n"); up.write(head); up.pipe(sock); sock.pipe(up); });
  up.on("error", () => sock.destroy());
  sock.on("error", () => up.destroy());
});
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
const browser = await chromium.launch({ proxy: { server: `http://127.0.0.1:${proxy.address().port}`, bypass: "<-loopback>" } });

async function newContext(variant) {
  const mobile = variant.startsWith("mobile");
  const ctx = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: HEIGHT },
    deviceScaleFactor: mobile ? 2 : 1,
    isMobile: mobile,
    hasTouch: mobile,
    locale: LOCALE,
    storageState: existsSync(STATE) ? STATE : undefined,
    reducedMotion: "reduce",
  });
  const mode = variant.includes("dark") ? "dark" : "light";
  const cookies = [{ name: "ic_mode", value: mode, url: PUBLIC }];
  const lang = variant.match(/lang-([\w-]+)/)?.[1];
  if (lang) cookies.push({ name: "ic_lang", value: lang, url: PUBLIC });
  else cookies.push({ name: "ic_lang", value: LOCALE, url: PUBLIC });
  await ctx.addCookies(cookies);
  return ctx;
}

async function ensureLogin(page) {
  await page.goto(`${PUBLIC}/`, { waitUntil: "domcontentloaded" });
  if (page.url().startsWith(PUBLIC) && !page.url().includes("/signed-out")) return;
  const user = process.env.GRAPH_TEST_USER, pass = process.env.GRAPH_TEST_PASSWORD;
  if (!user || !pass) throw new Error("GRAPH_TEST_USER/GRAPH_TEST_PASSWORD fehlen");
  if (process.env.SHOTS_KEYCLOAK !== "1") {
    // Testzugang der Entwicklungsinstanz (Keycloak leitet den Browser zwingend zum AD-Broker, graph-test ist lokal)
    await page.goto(`${PUBLIC}/signed-out`, { waitUntil: "domcontentloaded" });
    await Promise.all([
      page.waitForURL((u) => !u.pathname.startsWith("/signed-out") || u.search.includes("error"), { timeout: 30000 }),
      page.evaluate(([u, p]) => {
        const f = document.createElement("form");
        f.method = "post";
        f.action = "/api/auth/test-login";
        for (const [k, v] of [["username", u], ["password", p], ["returnTo", "/"]]) {
          const i = document.createElement("input");
          i.type = "hidden"; i.name = k; i.value = v;
          f.appendChild(i);
        }
        document.body.appendChild(f);
        f.submit();
      }, [user, pass]),
    ]);
    if (page.url().includes("error")) throw new Error("Testzugang abgelehnt");
    console.log("angemeldet (Testzugang)");
    return;
  }
  // Keycloak (ggf. über den AD-Broker): Benutzername/Passwort, evtl. in zwei Schritten
  for (let step = 0; step < 4 && !page.url().startsWith(PUBLIC); step++) {
    await page.waitForLoadState("domcontentloaded");
    const u = page.locator("#username, input[name=username]");
    const p = page.locator("#password, input[name=password]");
    if (await u.count() && await u.first().isVisible() && await u.first().isEditable()) await u.first().fill(user);
    if (await p.count() && await p.first().isVisible()) await p.first().fill(pass);
    const btn = page.locator("#kc-login, button[type=submit], input[type=submit]").first();
    await Promise.all([page.waitForNavigation({ timeout: 20000 }).catch(() => {}), btn.click()]);
  }
  if (!page.url().startsWith(PUBLIC)) {
    await page.screenshot({ path: join(OUT, "login-fehler.png") });
    const msg = await page.locator("#input-error, .kc-feedback-text, .alert-error, [class*=error]").allInnerTexts().catch(() => []);
    throw new Error(`Anmeldung nicht abgeschlossen (${new URL(page.url()).pathname}): ${msg.join(" | ").slice(0, 300)}`);
  }  console.log("angemeldet");
}

for (const variant of VARIANTS) {
  const ctx = await newContext(variant);
  const page = await ctx.newPage();
  if (MOCKS.has("sessions")) await mockSessions(page);
  if (MOCKS.has("shared")) await mockShared(page);
  page.on("pageerror", (e) => console.log(`[${variant}] Seitenfehler: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) console.log(`[${variant}] Konsole: ${m.text().slice(0, 300)}`); });
  page.on("response", (r) => { if (r.status() >= 400 && !r.url().includes("/_next/")) console.log(`[${variant}] HTTP ${r.status()} ${r.request().method()} ${decodeURIComponent(r.url().replace(PUBLIC, "")).slice(0, 200)}`); });
  await ensureLogin(page);
  await ctx.storageState({ path: STATE });
  for (const [name, path] of PAGES) {
    await page.goto(`${PUBLIC}${path}`, { waitUntil: "domcontentloaded" });
    await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
    await page.evaluate(() => document.fonts.ready);
    if (CLICK) await page.locator(CLICK).first().click({ timeout: 5000 }).catch((e) => console.log(`[${variant}] Klick ${CLICK}: ${e.message.split("\n")[0]}`));
    await page.waitForTimeout(WAIT);
    const file = join(OUT, `${name}-${variant}.png`);
    await page.screenshot({ path: file });
    console.log(file);
  }
  await ctx.close();
}
await browser.close();
proxy.close();

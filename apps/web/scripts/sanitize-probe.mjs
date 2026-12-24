// Prüft components/mail/sanitize.ts im echten Browser gegen die Angriffsmuster aus dem Audit.
// Aufruf auf dem Entwicklungsserver (Playwright aus ~/igraph-web-pw): node scripts/sanitize-probe.mjs <pfad zu apps/web>
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const web = process.argv[2];
const require = createRequire(`${web}/`);
const ts = require("typescript");
const { chromium } = createRequire(`${process.env.HOME}/igraph-web-pw/`)("playwright");

const src = readFileSync(`${web}/components/mail/sanitize.ts`, "utf8");
const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText.replace(/^"use client";?/m, "");
const ORIGIN = "https://suite.example";
const browser = await chromium.launch();
const page = await browser.newPage();
const hits = [];
await page.route("**/*", (route) => {
  const u = route.request().url();
  if (u === `${ORIGIN}/` ) return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>t</title>" });
  if (u === `${ORIGIN}/sanitize.js`) return route.fulfill({ contentType: "text/javascript", body: js });
  hits.push(u);
  return route.fulfill({ status: 204, body: "" });
});
await page.goto(`${ORIGIN}/`);
const cases = {
  "img relativ auf die Durchreiche": `<img src="/api/graph/v1.0/me/events/AAAA">`,
  "img absolut auf die eigene Herkunft": `<img src="${ORIGIN}/api/graph/v1.0/me/events/AAAA">`,
  "img ohne Schema (//host)": `<img src="//suite.example/api/graph/v1.0/me/events/AAAA">`,
  "img mit Leerzeichen/Tab im Schema": `<img src=" /api/graph/x"><img src="/\tapi/graph/x">`,
  "srcset": `<img srcset="/api/graph/v1.0/me/events/AAAA 1x">`,
  "background-Attribut": `<table background="/api/graph/v1.0/me/events/AAAA"><tr><td>x</td></tr></table>`,
  "style-Attribut url()": `<div style="background:url(/api/graph/v1.0/me/events/AAAA)">x</div>`,
  "style-Attribut url() absolut eigen": `<div style="background-image:url('${ORIGIN}/api/graph/v1.0/me/x')">x</div>`,
  "style-Attribut url() maskiert": `<div style="background:url(\\2f api/graph/v1.0/me/x)">x</div>`,
  "style-Block url()": `<style>body{background:url("/api/graph/v1.0/me/events/AAAA")}</style><p>x</p>`,
  "style-Block font-face": `<style>@font-face{font-family:x;src:url(/api/graph/v1.0/me/f)}p{font-family:x}</style><p>x</p>`,
  "style-Block image-set": `<style>p{background:image-set("/api/graph/v1.0/me/i" 1x)}</style><p>x</p>`,
  "style in svg schliesst das Element": `<svg><style>&lt;/style&gt;&lt;img src=/api/graph/v1.0/me/s&gt;&lt;link rel=preconnect href=//fremd.example&gt;</style></svg><p>x</p>`,
  "style in math": `<math><style>&lt;/style&gt;&lt;meta http-equiv=refresh content='0;url=https://fremd.example/'&gt;</style></math><p>x</p>`,
  "style im body mit </style im Text": `<p>x</p><style>p{color:red}/*</style><img src=/api/graph/v1.0/me/k>*/</style>`,
  "video poster": `<video poster="/api/graph/v1.0/me/p"></video>`,
  "erlaubt: cid und fremdes Bild": `<img src="cid:bild1@x"><img src="https://fremd.example/logo.png"><div style="background:url(https://fremd.example/b.png)">x</div>`,
};
let rot = 0;
for (const [name, html] of Object.entries(cases)) {
  hits.length = 0;
  const out = await page.evaluate(async ({ html }) => {
    const m = await import("/sanitize.js");
    const { head, body } = m.sanitizeForView(html);
    // so wie HtmlBody es einsetzt: als Dokument in einem Rahmen ohne Skripte, mit der Herkunft der Seite
    const f = document.createElement("iframe");
    f.setAttribute("sandbox", "allow-same-origin");
    f.srcdoc = `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
    document.body.append(f);
    await new Promise((r) => { f.onload = r; });
    await new Promise((r) => setTimeout(r, 300));
    const d = f.contentDocument;
    const res = { head, body, tags: Array.from(d.querySelectorAll("img,link,meta,script,video")).map((e) => e.outerHTML.slice(0, 120)) };
    f.remove();
    return res;
  }, { html });
  const eigene = hits.filter((u) => u.startsWith(ORIGIN));
  const fremdUnerwartet = name.startsWith("erlaubt") ? [] : hits.filter((u) => !u.startsWith(ORIGIN));
  const erlaubtOk = !name.startsWith("erlaubt") || (out.body.includes("cid:bild1@x") && hits.some((u) => u.includes("fremd.example/logo.png")) && hits.some((u) => u.includes("fremd.example/b.png")));
  const metaLink = out.tags.filter((t) => /^<(meta|link|script)/i.test(t));
  const ok = eigene.length === 0 && fremdUnerwartet.length === 0 && erlaubtOk && metaLink.length === 0;
  if (!ok) rot++;
  console.log(`${ok ? "ok    " : "FEHLER"} ${name}${ok ? "" : `\n        Anfragen: ${JSON.stringify(hits)}\n        head: ${out.head.slice(0, 200)}\n        body: ${out.body.slice(0, 200)}\n        tags: ${JSON.stringify(metaLink)}`}`);
}
await browser.close();
console.log(`SANITIZE ${Object.keys(cases).length - rot}/${Object.keys(cases).length} ok`);
process.exit(rot ? 1 : 0);

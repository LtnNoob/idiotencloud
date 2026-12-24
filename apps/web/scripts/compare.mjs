// Vergleichsbild "Vorlage | Umsetzung" nebeneinander (für apps/web/docs/screenshots/).
// Aufruf (Playwright vom aktuellen Verzeichnis auflösbar):
//   node compare.mjs <vorlage.png> <umsetzung.png> <ausgabe.png> [titel]
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const { chromium } = createRequire(resolve(process.cwd()) + "/")("playwright");
const [a, b, out, title = ""] = process.argv.slice(2);
const img = (p) => `data:image/png;base64,${readFileSync(p).toString("base64")}`;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
await page.setContent(`<!doctype html><html><body style="margin:0;background:#e7e8ea;font:14px system-ui,sans-serif;color:#222">
<div style="display:flex;gap:16px;padding:16px;align-items:flex-start">
  <figure style="margin:0;flex:1"><figcaption style="padding:0 0 6px;font-weight:600">Vorlage ${title}</figcaption><img src="${img(a)}" style="width:100%;display:block;border:1px solid #bbb"></figure>
  <figure style="margin:0;flex:1"><figcaption style="padding:0 0 6px;font-weight:600">Umsetzung ${title}</figcaption><img src="${img(b)}" style="width:100%;display:block;border:1px solid #bbb"></figure>
</div></body></html>`);
await page.waitForLoadState("load");
const h = await page.evaluate(() => document.body.scrollHeight);
await page.setViewportSize({ width: 1600, height: h });
await page.screenshot({ path: out, fullPage: true });
await browser.close();
console.log(out);

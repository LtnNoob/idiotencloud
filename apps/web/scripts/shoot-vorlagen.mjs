// Fotografiert die gerenderten Vorlagen (docs/vorlagen-html/*.html) als PNG.
// Aufruf (Playwright muss vom aktuellen Verzeichnis aus auflösbar sein):
//   node scripts/shoot-vorlagen.mjs <html-ordner> <png-ordner>
import { createRequire } from "node:module";
import { readdirSync, readFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const { chromium } = createRequire(resolve(process.cwd()) + "/")("playwright");
const [src = "docs/vorlagen-html", out = "docs/vorlagen-png"] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
for (const f of readdirSync(src).filter((x) => x.endsWith(".html"))) {
  const name = f.replace(/\.html$/, "");
  const { width, height } = JSON.parse(readFileSync(join(src, `${name}.json`), "utf8"));
  const page = await browser.newPage({ viewport: { width, height } });
  await page.goto("file://" + resolve(src, f));
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(out, `${name}.png`) });
  await page.close();
  console.log(name);
}
await browser.close();

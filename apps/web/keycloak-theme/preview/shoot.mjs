// Fotografiert die statische Theme-Vorschau (hell, dunkel, Handy). Aufruf aus einem Verzeichnis mit playwright:
//   node <theme>/preview/shoot.mjs <ausgabeordner>
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(resolve(process.cwd()) + "/")("playwright");
const here = dirname(fileURLToPath(import.meta.url));
const out = process.argv[2] ?? "/tmp/igw-kc-shots";
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const variants = [
  { name: "light", viewport: { width: 1440, height: 1080 }, colorScheme: "light" },
  { name: "dark", viewport: { width: 1440, height: 1080 }, colorScheme: "dark" },
  { name: "mobile", viewport: { width: 390, height: 844 }, colorScheme: "light", deviceScaleFactor: 2 },
];
for (const page of ["login", "login-otp"]) {
  for (const v of variants) {
    const ctx = await browser.newContext({ viewport: v.viewport, colorScheme: v.colorScheme, deviceScaleFactor: v.deviceScaleFactor ?? 1 });
    const p = await ctx.newPage();
    await p.goto("file://" + join(here, `${page}.html`));
    await p.evaluate(() => document.fonts.ready);
    await p.waitForTimeout(300);
    await p.screenshot({ path: join(out, `${page}-${v.name}.png`) });
    await ctx.close();
    console.log(`${page}-${v.name}`);
  }
}
await browser.close();

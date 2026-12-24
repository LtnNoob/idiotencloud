// Probe im echten Browser (ferngesteuert mit Playwright): oeffnet die Labor-Testseite, wartet auf die drei Schritte und
// misst den Durchsatz. Aufruf: node browser_probe.mjs <adresse der testseite> [chromium firefox webkit ...]
import { chromium, firefox, webkit } from "playwright";

const [adresse, ...namen] = process.argv.slice(2);
const arten = { chromium, firefox, webkit };
let fehler = 0;
for (const name of namen.length ? namen : ["chromium", "firefox"]) {
  let browser;
  try {
    browser = await arten[name].launch();
    const seite = await browser.newPage();
    const meldungen = [];
    seite.on("console", (m) => { if (m.type() === "error") meldungen.push(m.text()); });
    seite.on("pageerror", (e) => meldungen.push(String(e)));
    await seite.goto(adresse, { waitUntil: "domcontentloaded" });
    // drei Schritte, jeder gut oder schlecht
    await seite.waitForFunction(() => document.querySelectorAll("#schritte li.gut").length >= 3 || document.querySelector("#schritte li.schlecht"), null, { timeout: 90_000 });
    await seite.click("#last10");
    await seite.waitForFunction(() => document.querySelectorAll("#schritte li.gut, #schritte li.schlecht").length >= 4, null, { timeout: 120_000 });
    const zeilen = await seite.$$eval("#schritte li", (l) => l.map((x) => `${x.className || "offen"} | ${x.querySelector("b").textContent} | ${x.querySelector("span").textContent}`));
    const version = browser.version();
    for (const z of zeilen) console.log(`BP ${name} ${version}: ${z}`);
    if (zeilen.length < 4 || zeilen.some((z) => !z.startsWith("gut"))) fehler++;
    for (const m of meldungen.slice(0, 3)) console.log(`BP ${name} konsole: ${m.slice(0, 200)}`);
  } catch (e) {
    fehler++;
    console.log(`BP ${name} FEHLER: ${String(e.message || e).split("\n")[0].slice(0, 240)}`);
  } finally {
    await browser?.close();
  }
}
process.exit(fehler ? 1 : 0);

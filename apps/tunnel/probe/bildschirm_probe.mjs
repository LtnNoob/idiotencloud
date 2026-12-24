// Probe des Bildschirms im echten Browser (Playwright): Seite /cloudpc, Tunnel aufbauen, Rechner waehlen, anmelden, und
// dann pruefen, dass wirklich ein Bild ankommt (Farben im Bild) und dass Tastatureingaben das Bild veraendern.
// Aufruf: node bildschirm_probe.mjs <adresse des eingangs> <privater schluessel> <oeffentlicher schluessel des pfoertners> <ordner fuer bilder> [browser ...]
import { chromium, firefox, webkit } from "playwright";

import { createHmac } from "node:crypto";

const [adresse, privat, tor, bilder, ...namen] = process.argv.slice(2);
const arten = { chromium, firefox, webkit };
let fehler = 0;

// Die Kette der Anmeldungen im Tunnel (nur wenn TUNNEL_GEHEIM gesetzt ist): Tunnel-Benutzer alex, AD-Konto nordmanna,
// noch einmal alex. Einmalcodes wie eine Authenticator-App ausrechnen. Ein Code gilt nur einmal und nur in seinem
// 30-Sekunden-Schritt - fuer jede Anmeldung desselben Kontos deshalb auf den naechsten Schritt warten.
const { TUNNEL_KENNWORT: torKennwort = "", TUNNEL_GEHEIM: torGeheim = "", AD_KENNWORT: adKennwort = "", AD_GEHEIM: adGeheim = "" } = process.env;
const letzterSchritt = {};
function einmalcode(geheimnis, schritt) {
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"; let bits = "";
  for (const z of geheimnis.replace(/=+$/, "")) bits += abc.indexOf(z).toString(2).padStart(5, "0");
  const geheim = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const zaehler = Buffer.alloc(8); zaehler.writeBigUInt64BE(BigInt(schritt));
  const h = createHmac("sha1", geheim).update(zaehler).digest(); const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
/** frischer Code: wartet, bis ein Schritt laeuft, der fuer dieses Geheimnis noch nicht benutzt wurde (und nicht gleich endet) */
async function frischerCode(geheimnis) {
  for (;;) {
    const jetzt = Date.now(); const schritt = Math.floor(jetzt / 30_000);
    if (schritt > (letzterSchritt[geheimnis] ?? 0) && jetzt % 30_000 < 22_000) { letzterSchritt[geheimnis] = schritt; return einmalcode(geheimnis, schritt); }
    await new Promise((r) => setTimeout(r, 1000));
  }
}
const KNOPF = /^(Anmeldung \d von 5|Sign-in \d of 5)$/;
async function schritt(seite, benutzer, kennwort, code) {
  if (benutzer !== null) await seite.fill("#cpc-tor-benutzer", benutzer);
  await seite.fill("#cpc-tor-kennwort", kennwort);
  await seite.fill("#cpc-tor-code", code);
  await seite.getByRole("button", { name: KNOPF }).click();
}
async function abgelehnt(seite) {
  await seite.waitForSelector('[role="status"]', { timeout: 20_000 });
  const text = (await seite.locator('[role="status"]').first().textContent()) ?? "";
  if (!/stimmt nicht|is wrong/.test(text)) throw new Error(`erwartet: abgelehnt, bekommen: ${text.slice(0, 80)}`);
  return true;
}
const stufe = (seite, n) => seite.waitForSelector(`form[data-stufe="${n}"]`, { timeout: 30_000 });
const rechnerSichtbar = async (seite) => (await seite.locator("#cpc-ziel").count()) > 0;
async function ketteDurchlaufen(seite, name) {
  await stufe(seite, 0);
  const sicht = [await rechnerSichtbar(seite)];
  const knopf0 = await seite.getByRole("button", { name: KNOPF }).textContent();
  // Reihenfolge laesst sich nicht umgehen: das AD-Konto an erster Stelle wird abgelehnt, ein falscher Code auch
  await schritt(seite, "nordmanna", adKennwort, await frischerCode(adGeheim));
  const adZuerst = await abgelehnt(seite);
  await schritt(seite, "alex", torKennwort, "000000");
  const falscherCode = await abgelehnt(seite);
  // Anmeldung 2 von 5: Tunnel-Benutzer
  const code1 = await frischerCode(torGeheim);
  await schritt(seite, "alex", torKennwort, code1);
  await stufe(seite, 1);
  sicht.push(await rechnerSichtbar(seite));
  // Anmeldung 3 von 5: AD-Konto (der Tunnel-Benutzer waere hier falsch)
  await schritt(seite, "alex", torKennwort, await frischerCode(torGeheim));
  const tunnelAnZweiter = await abgelehnt(seite);
  await schritt(seite, "nordmanna", adKennwort, await frischerCode(adGeheim));
  await stufe(seite, 2);
  sicht.push(await rechnerSichtbar(seite));
  // Anmeldung 4 von 5: derselbe Tunnel-Benutzer (das Feld steht fest), ein schon benutzter Code gilt nicht
  const fest = await seite.locator("#cpc-tor-benutzer").evaluate((e) => `${e.value}/${e.readOnly}`);
  await schritt(seite, null, torKennwort, code1);
  const alterCode = await abgelehnt(seite);
  await schritt(seite, null, torKennwort, await frischerCode(torGeheim));
  await seite.waitForSelector("#cpc-ziel", { timeout: 30_000 });
  const erledigt = await seite.locator("ol li[data-schritt='fertig']").count();
  console.log(`BS ${name}: kette: erster knopf "${knopf0}"; abgelehnt: ad-konto zuerst=${adZuerst}, falscher code=${falscherCode}, tunnel-benutzer an zweiter stelle=${tunnelAnZweiter}, benutzter code=${alterCode}; benutzerfeld bei der dritten anmeldung=${fest}; rechner sichtbar vor/nach 1./nach 2. anmeldung=${sicht.join("/")}; danach ${erledigt} von 5 schritten erledigt`);
  if (sicht.some(Boolean)) throw new Error("rechner waren vor dem ende der kette sichtbar");
  if (fest !== "alex/true") throw new Error("das benutzerfeld der dritten anmeldung steht nicht fest auf dem tunnel-benutzer");
}

// Farben des sichtbaren Bildes: alle Zeichenflaechen der Anzeige uebereinander, an einem Raster abgetastet
const bildLesen = () => {
  const platz = document.querySelector("[data-zustand]");
  const alle = [...platz.querySelectorAll("canvas")].filter((c) => c.width >= 320 && c.height >= 200);
  if (!alle.length) return { breite: 0, hoehe: 0, farben: 0, summe: "" };
  const b = alle[0].width, h = alle[0].height;
  const z = document.createElement("canvas"); z.width = b; z.height = h;
  const g = z.getContext("2d");
  for (const c of alle) g.drawImage(c, 0, 0);
  const d = g.getImageData(0, 0, b, h).data;
  const farben = new Set(); let summe = 0;
  for (let y = 4; y < h; y += 8) for (let x = 4; x < b; x += 8) {
    const i = (y * b + x) * 4; const f = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];
    farben.add(f); summe = (summe * 31 + f) >>> 0;
  }
  // dunkle Punkte in den oberen 200 Zeilen = Schrift im Terminal der Probe (getippter Text macht es deutlich mehr)
  let dunkel = 0;
  for (let i = 0; i < Math.min(h, 200) * b * 4; i += 4) if (d[i] + d[i + 1] + d[i + 2] < 150) dunkel++;
  return { breite: b, hoehe: h, farben: farben.size, summe: String(summe), dunkel };
};

for (const name of namen.length ? namen : ["chromium", "firefox"]) {
  let browser;
  const meldungen = [];
  try {
    browser = await arten[name].launch();
    const kontext = await browser.newContext({ locale: "de-DE", viewport: { width: 1400, height: 1000 } });
    // Der Browser bringt NICHTS mit: kein Schluessel, nichts eingetragen - wie an einem beliebigen fremden PC.
    const seite = await kontext.newPage();
    seite.on("console", (m) => { if (m.type() === "error") meldungen.push(m.text()); });
    seite.on("pageerror", (e) => meldungen.push(String(e)));
    // So wie ein Mensch: Startseite laden, dann auf die Kachel Cloud-PC klicken. Next wechselt dabei nur die Ansicht -
    // das Dokument (und seine Sicherheitsrichtlinie) ist noch das der Startseite, WebAssembly waere damit verboten.
    // Die Seite muss das merken und sich selbst einmal richtig laden (Fehler beim Betreiber am 08.12.2026).
    await seite.goto(`${adresse}/`, { waitUntil: "domcontentloaded" });
    await seite.waitForLoadState("load");
    const kachel = seite.locator('a[href="/cloudpc"]').first();
    let ueberKachel = (await kachel.count()) > 0;
    if (ueberKachel) await kachel.click();
    else {
      // keine Kachel in dieser Ansicht: denselben Ansichtswechsel ueber Next selbst ausloesen (wie ein Klick auf einen Link)
      ueberKachel = await seite.evaluate(() => { const r = window.next?.router; if (!r?.push) return false; r.push("/cloudpc"); return true; });
      if (!ueberKachel) await seite.goto(`${adresse}/cloudpc`, { waitUntil: "domcontentloaded" });
    }
    const knopf = seite.getByRole("button", { name: /^(Verbinden|Connect)$/ });
    await knopf.waitFor({ timeout: 60_000 });
    const dokument = await seite.evaluate(() => new URL(performance.getEntriesByType("navigation")[0].name).pathname);
    console.log(`BS ${name}: weg zur seite ${ueberKachel ? "per ansichtswechsel von der startseite" : "DIREKT (kein ansichtswechsel moeglich)"}, dokument geladen als ${dokument}`);
    if (!ueberKachel) throw new Error("der ansichtswechsel von der startseite liess sich nicht nachstellen");
    if (dokument !== "/cloudpc") throw new Error("die seite laeuft noch im dokument der startseite - WebAssembly waere verboten");
    await knopf.click();
    await seite.waitForSelector(".ic-badge-success", { timeout: 60_000 });
    // Ein Mensch braucht Zeit zum Eintippen: der Tunnel muss eine Pause ueberstehen (PROBE_PAUSE Sekunden). Ohne diese
    // Pause dauerte die Probe nur Sekunden und sah nicht, dass der Tunnel nach kurzer Stille keine Antwort mehr bekam
    // (Betreiber am 08.12.2026: Anmeldung am Pfoertner lief in die Zeitueberschreitung).
    const pause = Number(process.env.PROBE_PAUSE ?? "0");
    if (pause > 0) { await seite.waitForTimeout(pause * 1000); console.log(`BS ${name}: ${pause} s pause nach dem tunnelaufbau`); }
    if (torGeheim) await ketteDurchlaufen(seite, name);
    await seite.waitForSelector("#cpc-ziel", { timeout: 30_000 });
    const ziele = await seite.locator("#cpc-ziel option").allTextContents();
    console.log(`BS ${name} ${browser.version()}: tunnel steht, ziele des pfoertners: ${ziele.join(", ")}`);
    // mitzaehlen, welche Anweisungen die Seite in den Tunnel schickt (mouse, key, sync ...)
    await seite.evaluate(() => {
      const echt = window.idcTunnel.strom;
      window.idcGesendet = {};
      window.idcTunnel.strom = (a, r) => echt(a, r).then((st) => ({
        senden: (d) => {
          const art = typeof d === "string" ? ((/^\d+\.([a-z]+)/.exec(d) ?? [])[1] ?? "anfrage") : "bytes";
          window.idcGesendet[art] = (window.idcGesendet[art] ?? 0) + 1;
          return st.senden(d);
        },
        schliessen: () => st.schliessen(),
      }));
    });
    // Anmeldung 5 von 5 geschieht am Bildschirm des Rechners: die Seite hat dafuer KEINE Felder
    const felder = (await seite.locator("#cpc-benutzer").count()) + (await seite.locator("#cpc-kennwort").count());
    if (felder !== 0) throw new Error("die seite fragt nach zugangsdaten des rechners - die gehoeren an dessen bildschirm");
    const t0 = Date.now();
    await seite.getByRole("button", { name: /^(Bildschirm öffnen|Open screen)$/ }).click();
    await seite.waitForSelector('[data-zustand="offen"]', { timeout: 60_000 });
    // warten, bis das Bild steht: Farben vorhanden und zwei Abtastungen hintereinander gleich
    const stehen = async () => {
      let b = { farben: 0, summe: "" };
      for (let i = 0; i < 40; i++) {
        await seite.waitForTimeout(500);
        const n = await seite.evaluate(bildLesen);
        if (n.farben >= 3 && n.summe === b.summe) return n;
        b = n;
      }
      return b;
    };
    const anmeldeschirm = await stehen();
    console.log(`BS ${name}: anmeldebildschirm des rechners nach ${Date.now() - t0} ms, ${anmeldeschirm.breite}x${anmeldeschirm.hoehe}, ${anmeldeschirm.farben} farben im raster; felder fuer zugangsdaten auf der seite=${felder}`);
    await seite.locator("[data-zustand]").screenshot({ path: `${bilder}/bildschirm-${name}-0.png` });
    if (anmeldeschirm.farben < 3) throw new Error("kein bild angekommen (weniger als drei farben)");
    // Am Anmeldefenster des Rechners tippen: Benutzer, Tab, Kennwort, Enter - als Tastendruecke durch den Tunnel
    await seite.locator("[data-zustand]").focus();
    await seite.keyboard.type("probe", { delay: 40 });
    await seite.keyboard.press("Tab");
    await seite.keyboard.type("Probe-Kennwort-123", { delay: 40 });
    await seite.keyboard.press("Enter");
    let vor = anmeldeschirm;
    for (let i = 0; i < 30 && vor.summe === anmeldeschirm.summe; i++) { await seite.waitForTimeout(1000); vor = await seite.evaluate(bildLesen); }
    vor = await stehen();
    console.log(`BS ${name}: am bildschirm des rechners angemeldet (bild hat gewechselt=${vor.summe !== anmeldeschirm.summe}), ${vor.farben} farben im raster`);
    await seite.locator("[data-zustand]").screenshot({ path: `${bilder}/bildschirm-${name}-1.png` });
    if (vor.summe === anmeldeschirm.summe) throw new Error("nach der anmeldung am bildschirm des rechners hat das bild nicht gewechselt");
    // Tastatur: in das Bild klicken und tippen - das Bild muss sich aendern
    const flaeche = await seite.locator("[data-zustand]").boundingBox();
    await seite.mouse.click(flaeche.x + flaeche.width / 2, flaeche.y + flaeche.height / 3);
    await seite.keyboard.type("echo HALLO-VOM-BROWSER-0123456789", { delay: 30 });
    await seite.keyboard.press("Enter");
    await seite.waitForTimeout(2500);
    const nach = await seite.evaluate(bildLesen);
    await seite.locator("[data-zustand]").screenshot({ path: `${bilder}/bildschirm-${name}-2.png` });
    const gesendet = await seite.evaluate(() => JSON.stringify(window.idcGesendet));
    const fokus = await seite.evaluate(() => document.activeElement === document.querySelector("[data-zustand]"));
    console.log(`BS ${name}: nach dem tippen schrift im bild ${vor.dunkel} -> ${nach.dunkel} dunkle punkte, flaeche hat den fokus=${fokus}, gesendet ${gesendet}`);
    if (nach.dunkel < vor.dunkel + 300) throw new Error("der getippte text steht nicht im bild");
    // Strg+Alt+Entf-Knopf: sechs Tasten-Anweisungen (drei gedrueckt, drei losgelassen)
    const tasten = () => seite.evaluate(() => window.idcGesendet.key ?? 0);
    const t1 = await tasten();
    await seite.getByRole("button", { name: /^(Strg\+Alt\+Entf|Ctrl\+Alt\+Del)$/ }).click();
    await seite.waitForTimeout(300);
    const t2 = await tasten();
    console.log(`BS ${name}: knopf strg+alt+entf schickt ${t2 - t1} tasten-anweisungen (soll 6)`);
    if (t2 - t1 !== 6) fehler++;
    // schliessen: die Flaeche ist wieder leer, der Knopf zum Oeffnen wieder da
    await seite.getByRole("button", { name: /^(Bildschirm schließen|Close screen)$/ }).click();
    await seite.getByRole("button", { name: /^(Bildschirm öffnen|Open screen)$/ }).waitFor({ timeout: 15_000 });
    const rest = await seite.locator("[data-zustand] canvas").count();
    console.log(`BS ${name}: geschlossen, zeichenflaechen uebrig=${rest}`);
    if (rest !== 0) fehler++;
    const ablage = await seite.evaluate(() => `${localStorage.length}/${sessionStorage.length}`);
    console.log(`BS ${name}: auf dem pc gespeichert (localStorage/sessionStorage, eintraege) = ${ablage}`);
    if (torGeheim) { // am Pfoertner abmelden: die Rechner verschwinden, die Anmeldung kommt wieder
      await seite.getByRole("button", { name: /^(Am Pförtner abmelden|Sign out at the gatekeeper)$/ }).click();
      await seite.waitForSelector("#cpc-tor-kennwort", { timeout: 15_000 });
      const noch = await seite.locator("#cpc-ziel").count();
      console.log(`BS ${name}: am pfoertner abgemeldet, rechner noch sichtbar=${noch > 0}`);
      if (noch > 0) fehler++;
    }
  } catch (e) {
    fehler++;
    console.log(`BS ${name} FEHLER: ${String(e.message || e).split("\n")[0].slice(0, 240)}`);
  } finally {
    for (const m of meldungen.slice(0, 5)) console.log(`BS ${name} konsole: ${m.slice(0, 220)}`);
    await browser?.close();
  }
}
process.exit(fehler ? 1 : 0);

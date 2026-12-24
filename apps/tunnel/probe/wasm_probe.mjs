// Probe des WebAssembly-Clients ohne Browser: Node laedt dieselbe tunnel.wasm, die spaeter der Browser laedt, baut den
// Tunnel ueber das Probe-Relais zum Pfoertner auf und ruft dessen Testseite ab.
// Aufruf: node wasm_probe.mjs <ordner mit tunnel.wasm und wasm_exec.js> <ws-adresse des relais> <privat> <oeffentlich des pfoertners> [erwartung: ok|zu]
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const [ordner, relais, privat, tor, erwartung = "ok"] = process.argv.slice(2);
globalThis.require = createRequire(import.meta.url);
globalThis.fs = fs;
globalThis.path = path;
await import(pathToFileURL(path.join(ordner, "wasm_exec.js")).href);
const go = new globalThis.Go();
const { instance } = await WebAssembly.instantiate(fs.readFileSync(path.join(ordner, "tunnel.wasm")), go.importObject);
const bereit = new Promise((r) => (globalThis.idcTunnelBereit = r));
go.run(instance);
await bereit;
const eigener = privat === "neu" ? globalThis.idcTunnel.schluessel().privat : privat;
const t0 = Date.now();
try {
  await globalThis.idcTunnel.starten({ relais, privat: eigener, tor, eigeneAdresse: "10.99.0.2", torAdresse: "10.99.0.1" });
  const a = await globalThis.idcTunnel.holen("http://10.99.0.1/");
  console.log(`WP antwort ${a.status} nach ${Date.now() - t0} ms: ${a.text.trim()}`);
  // Durchsatz: MESSEN_MB=<zahl> holt so viele Megabyte durch den Tunnel (Inhalt wird im Client verworfen)
  if (process.env.MESSEN_MB) {
    const m = await globalThis.idcTunnel.messen(`http://10.99.0.1/last?mb=${Number(process.env.MESSEN_MB)}`);
    console.log(`WP durchsatz: ${(m.bytes / 1048576).toFixed(0)} MB in ${m.ms} ms = ${(m.bytes / 1048576 / (m.ms / 1000)).toFixed(1)} MB/s = ${(m.bytes * 8 / 1e6 / (m.ms / 1000)).toFixed(0)} Mbit/s`);
  }
  process.exit(erwartung === "ok" && a.status === 200 ? 0 : 1);
} catch (e) {
  console.log(`WP keine antwort nach ${Date.now() - t0} ms: ${e.message}`);
  process.exit(erwartung === "zu" ? 0 : 1);
}

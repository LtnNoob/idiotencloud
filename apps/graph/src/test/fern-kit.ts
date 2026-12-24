// Hilfen für die Tests der Ende-zu-Ende-Bestätigung (Meine Sitzungen): ein "Browser" mit Schlüsselpaar, der Befehle so
// unterschreibt wie die Oberfläche – mit derselben Datei (apps/begleiter/lib/signatur.mjs, wortgleich in apps/web).
// Im Docker-Build (Kontext nur apps/graph) fehlt apps/begleiter: dann hatBegleiter = false, die Tests überspringen.
import { webcrypto } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SIGNATUR = new URL("../../../begleiter/lib/signatur.mjs", import.meta.url);
export const hatBegleiter = existsSync(fileURLToPath(SIGNATUR));

export interface Sig { kid: string; ts: number; nonce: string; sig: string }

/** Unterschrift, die nur der Form nach stimmt (für Tests der Durchreiche ohne Begleiter) */
export const formSig = (ts = Date.now()): Sig => ({ kid: "K".repeat(43), ts, nonce: "n".repeat(22), sig: "s".repeat(86) });

export async function testBrowser(name = "Test-Browser") {
  const spec = SIGNATUR.href;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const m: any = await import(spec);
  const paar = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as webcrypto.CryptoKeyPair;
  const schluessel: string = m.b64u(new Uint8Array(await webcrypto.subtle.exportKey("raw", paar.publicKey)));
  const kennung: string = await m.schluesselKennung(schluessel);
  return {
    schluessel, kennung, name,
    /** Eintrag für "schluessel" in der Konfiguration des Begleiters (wie nach `schluessel hinzufuegen`) */
    eintrag: { kennung, schluessel, name, seit: new Date().toISOString() },
    fingerabdruck: m.fingerabdruck(kennung) as string,
    frageHash: (daten: unknown): Promise<string> => m.frageHash(daten),
    /** Befehl unterschreiben: c = die Felder, wie sie über den Kanal gehen (siehe befehlFelder) */
    sig: async (dev: string, op: string, c: Record<string, unknown>, zusatz: Record<string, unknown> = {}, mehr: Record<string, unknown> = {}): Promise<Sig> =>
      m.signiere(paar.privateKey, { dev, kid: kennung, op, f: await m.befehlFelder(op, c, zusatz), ...mehr }),
    /** Start-Rumpf der Oberfläche unterschreiben ({ projectId, sessionId?, message: { text, images? }, permissionMode?, model?, effort? }) */
    async start(dev: string, b: { projectId: string; sessionId?: string; message: { text: string; images?: unknown }; permissionMode?: string; model?: string; effort?: string }) {
      return { ...b, sig: await this.sig(dev, "start", { projectId: b.projectId, sessionId: b.sessionId, text: b.message.text, images: b.message.images, permissionMode: b.permissionMode, model: b.model, effort: b.effort }) };
    },
  };
}

// Einstellungen der Installation, die im Admin Center umgeschaltet werden (nicht per Umgebungsvariable): gemeinsame
// Ablage (KvStore), damit alle Instanzen denselben Stand sehen; je Instanz wenige Sekunden zwischengespeichert.
// Bisher eine: der Dauer-Zugang der Graph zu Postfächern (backend/mailzugang.ts). Greppbar im Log: "einstellung geändert".
import { kv } from "./store.js";

const NS = "einstellungen";
const CACHE_MS = 5_000;

export interface MailZugangEinstellung {
  /** Dauer-Zugang: ein App-Passwort je Postfach, das ohne Anmeldung einer Person gilt. Standard: aus. */
  dauerZugang: boolean;
  geaendert?: string;
  /** Benutzername dessen, der zuletzt umgeschaltet hat */
  von?: string;
}

let cache: { at: number; wert: MailZugangEinstellung } | undefined;

let fest: boolean | undefined;
/** Nur Tests: Dauer-Zugang unabhängig von der Ablage festlegen (undefined = wieder aus der Ablage). */
export function setMailDauerZugangFest(v: boolean | undefined) {
  fest = v;
}

export async function mailZugang(): Promise<MailZugangEinstellung> {
  if (fest !== undefined) return { dauerZugang: fest };
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.wert;
  const v = await kv().get<MailZugangEinstellung>(NS, "mailZugang");
  const wert: MailZugangEinstellung = v && typeof v === "object" ? { ...v, dauerZugang: v.dauerZugang === true } : { dauerZugang: false };
  cache = { at: Date.now(), wert };
  return wert;
}

/** Gilt der Dauer-Zugang? (alles andere als ein ausdrückliches Ja ist Nein) */
export const mailDauerZugang = async () => (await mailZugang()).dauerZugang;

export async function setMailDauerZugang(dauerZugang: boolean, von: string): Promise<MailZugangEinstellung> {
  const wert: MailZugangEinstellung = { dauerZugang, geaendert: new Date().toISOString(), von };
  await kv().put(NS, "mailZugang", wert);
  cache = { at: Date.now(), wert };
  return wert;
}

/** Zwischenspeicher leeren (Tests, anderer KvStore). */
export function clearEinstellungenCache() {
  cache = undefined;
}

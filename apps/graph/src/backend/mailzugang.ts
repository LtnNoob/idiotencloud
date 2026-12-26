// Mail-Zugang der Graph an die Anmeldung gebunden (Vorgabe des Betreibers: „einmal Passwörter generieren bei Anmeldung“,
// Dauer-Passwort nur noch mit Schalter im Admin Center, Standard aus).
// - Standard: je Postfach und Anmeldung (sid des Tokens) ein eigenes App-Passwort in Mailcow. Es entsteht beim ersten
//   Zugriff dieser Anmeldung und wird gelöscht, wenn sie endet (Abmelden, Back-Channel-Logout, Konto gesperrt) oder
//   IDLE_MS lang nichts mehr damit geschah. Ohne Anmeldung einer Person (Anwendung, Abo/Webhook, Hintergrund-Abgleich)
//   gibt es dann KEINEN Zugang zu Postfächern (403, StandingAccessRequired).
// - Dauer-Zugang eingeschaltet: wie früher ein App-Passwort je Postfach, das ohne Anmeldung gilt.
// Diese Datei führt Buch, welche Anmeldung für welches Postfach ein Passwort hat (KvStore "mailZugang", ohne Geheimnis –
// das Passwort selbst liegt verschlüsselt im Tresor), und räumt auf.
// Greppbar im Log: "mail-zugang angelegt|entfernt|aufgeräumt|dauer-passwörter entfernt|fehler".
import { createHash } from "node:crypto";
import { GraphError } from "../errors.js";
import { sessionEnded } from "../lib/sessions.js";
import { kv } from "../lib/store.js";
import type { AppPasswords } from "./apppass.js";

const NS = "mailZugang";
/** so lange bleibt das Passwort einer Anmeldung ohne Zugriff bestehen (danach entsteht beim nächsten Zugriff ein neues) */
export const IDLE_MS = 12 * 3600_000;
/** so oft wird der letzte Zugriff höchstens fortgeschrieben */
const TOUCH_MS = 10 * 60_000;

export interface ZugangEintrag {
  userId: string;
  sid: string;
  address: string;
  kuerzel: string;
  seit: number;
  zuletzt: number;
}

/** Ohne Anmeldung einer Person und ohne Dauer-Zugang: kein Postfach. */
export const StandingAccessRequired = () => new GraphError(403, "ErrorAccessDenied", "mail.standingAccessRequired");

/** Kürzel einer Anmeldung für den Namen des App-Passworts: nicht die sid selbst (sie steht in Mailcow im Klartext). */
export const sitzungsKuerzel = (sid: string) => createHash("sha256").update(`idiotencloud-mailzugang\u0000${sid}`).digest("base64url").slice(0, 16);

type Log = (msg: string, extra?: Record<string, unknown>) => void;

export class MailZugaenge {
  private touched = new Map<string, number>();

  constructor(
    private readonly passwords: AppPasswords,
    private readonly log: Log = () => {},
    private readonly now: () => number = () => Date.now(),
  ) {}

  private key(kuerzel: string, address: string) {
    return `${kuerzel}/${address.toLowerCase()}`;
  }

  /** App-Passwort dieser Anmeldung für das Postfach (legt es beim ersten Zugriff an) und Buch führen. */
  async passwort(userId: string, sid: string, address: string): Promise<string> {
    const kuerzel = sitzungsKuerzel(sid);
    const a = address.toLowerCase();
    const pass = await this.passwords.get(a, kuerzel);
    const k = this.key(kuerzel, a);
    const t = this.now();
    const last = this.touched.get(k);
    if (last === undefined || t - last > TOUCH_MS) {
      const alt = await kv().get<ZugangEintrag>(NS, k);
      await kv().put<ZugangEintrag>(NS, k, { userId, sid, address: a, kuerzel, seit: alt?.seit ?? t, zuletzt: t });
      this.touched.set(k, t);
      if (!alt) this.log("mail-zugang angelegt", { benutzer: userId, postfach: a, anmeldung: kuerzel });
      if (this.touched.size > 10_000) for (const [x, v] of this.touched) if (t - v > TOUCH_MS) this.touched.delete(x);
    }
    return pass;
  }

  private async entferne(e: ZugangEintrag, anlass: string): Promise<boolean> {
    try {
      await this.passwords.revoke(e.address, e.kuerzel);
      await kv().delete(NS, this.key(e.kuerzel, e.address));
      this.touched.delete(this.key(e.kuerzel, e.address));
      this.log("mail-zugang entfernt", { benutzer: e.userId, postfach: e.address, anmeldung: e.kuerzel, anlass });
      return true;
    } catch (err) {
      // bleibt im Buch und wird beim nächsten Aufräumen erneut versucht
      this.log("mail-zugang fehler", { postfach: e.address, anmeldung: e.kuerzel, anlass, grund: (err as Error).message });
      return false;
    }
  }

  /** Eine Anmeldung ist zu Ende: ihre App-Passwörter sofort löschen. */
  async beendeSitzung(userId: string, sid: string, anlass: string): Promise<number> {
    const kuerzel = sitzungsKuerzel(sid);
    let n = 0;
    for (const e of await kv().list<ZugangEintrag>(NS, `${kuerzel}/`)) if (e.value.userId === userId && (await this.entferne(e.value, anlass))) n++;
    return n;
  }

  /** Regelmässig: Passwörter beendeter Anmeldungen (auch auf anderem Weg beendet) und lange ungenutzte löschen. */
  async raeumeAuf(): Promise<{ geprueft: number; entfernt: number }> {
    const t = this.now();
    let entfernt = 0;
    const alle = await kv().list<ZugangEintrag>(NS);
    for (const { value: e } of alle) {
      const anlass = t - e.zuletzt > IDLE_MS ? "lange ungenutzt" : (await sessionEnded({ sub: e.userId, sid: e.sid, iat: Math.floor(e.seit / 1000) })) ? "anmeldung beendet" : undefined;
      if (anlass && (await this.entferne(e, anlass))) entfernt++;
    }
    if (entfernt) this.log("mail-zugang aufgeräumt", { geprueft: alle.length, entfernt });
    return { geprueft: alle.length, entfernt };
  }

  /** Alle Passwörter je Anmeldung löschen (Dauer-Zugang wurde eingeschaltet: sie werden nicht mehr gebraucht). */
  async entferneAlleSitzungen(anlass: string): Promise<number> {
    let n = 0;
    for (const { value: e } of await kv().list<ZugangEintrag>(NS)) if (await this.entferne(e, anlass)) n++;
    return n;
  }

  /** Dauer-Passwörter aller Postfächer löschen (Dauer-Zugang ist aus): danach liegt für kein Postfach mehr eines vor. */
  async entferneDauerPasswoerter(postfaecher: string[], anlass: string): Promise<number> {
    let n = 0;
    for (const a of postfaecher) {
      try {
        n += await this.passwords.revoke(a);
      } catch (err) {
        this.log("mail-zugang fehler", { postfach: a, anlass, grund: (err as Error).message });
      }
    }
    this.log("mail-zugang dauer-passwörter entfernt", { postfaecher: postfaecher.length, entfernt: n, anlass });
    return n;
  }

  /** Zahl der Passwörter je Anmeldung (Anzeige im Admin Center). */
  async anzahl(): Promise<number> {
    return (await kv().list<ZugangEintrag>(NS)).length;
  }
}

// ---------------------------------------------------------------- Betrieb (im Test nicht gesetzt)

/** Was das Umschalten im Admin Center im Betrieb zusätzlich tut; ohne Betrieb (Tests, Attrappen) nur die Einstellung. */
export interface MailZugangBetrieb {
  zugaenge: MailZugaenge;
  /** Dauer-Passwörter aller Postfächer löschen; liefert ihre Zahl */
  dauerPasswoerterEntfernen(anlass: string): Promise<number>;
}
let betrieb: MailZugangBetrieb | undefined;
export function setMailZugangBetrieb(b: MailZugangBetrieb | undefined) {
  betrieb = b;
}
export const mailZugangBetrieb = () => betrieb;

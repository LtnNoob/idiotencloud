// App-Passwort der Graph je Postfach: genau eins namens "IdiotenCloud Graph" (IMAP, SMTP, DAV, Sieve),
// verschlüsselt im Tresor. Selbstheilung: fehlt es in Mailcow, ist es abgeschaltet, fehlen Rechte oder schlägt die
// Anmeldung fehl -> alte Graph-App-Passwörter des Postfachs löschen, neues anlegen. Benutzerpasswörter nie.
import { randomInt } from "node:crypto";
import { Upstream } from "../errors.js";
import { meldung } from "../i18n/index.js";
import type { Vault } from "../lib/vault.js";
import { GRAPH_PROTOCOLS, type McAppPassword, type MailcowApi } from "./mailcow.js";

interface Stored {
  id: number;
  pass: string;
  created: string;
}

export type LoginCheck = (address: string, pass: string) => Promise<boolean>;

const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
const SPECIAL = "-_.!";

/** Zufallspasswort mit Gross-, Kleinbuchstaben, Ziffer und Sonderzeichen (Mailcow-Kennwortrichtlinie). */
export function generateAppPassword(len = 32): string {
  const all = ALPHA + SPECIAL;
  const pick = (s: string) => s[randomInt(s.length)];
  const chars = [pick("ABCDEFGHJKLMNPQRSTUVWXYZ"), pick("abcdefghijkmnopqrstuvwxyz"), pick("23456789"), pick(SPECIAL)];
  while (chars.length < len) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

const usable = (e: McAppPassword | undefined) => !!e && Number(e.active) === 1 && GRAPH_PROTOCOLS.every((p) => Number(e[p]) === 1);

export class AppPasswords {
  private verified = new Map<string, number>();
  private inflight = new Map<string, Promise<string>>();

  constructor(
    private readonly api: MailcowApi,
    private readonly vault: Vault,
    private readonly name: string,
    private readonly login: LoginCheck,
    private readonly opts: { verifyMs?: number; settleMs?: number; log?: (msg: string, extra?: Record<string, unknown>) => void } = {},
  ) {}

  private key(address: string) {
    return `mailcow-app-password:${address.toLowerCase()}`;
  }

  /** Gültiges App-Passwort des Postfachs (legt es bei Bedarf an oder heilt es). */
  get(address: string): Promise<string> {
    const a = address.toLowerCase();
    let p = this.inflight.get(a);
    if (!p) {
      p = this.ensure(a).finally(() => this.inflight.delete(a));
      this.inflight.set(a, p);
    }
    return p;
  }

  /** Nach einer fehlgeschlagenen Anmeldung: beim nächsten get() neu prüfen. */
  invalidate(address: string) {
    this.verified.delete(address.toLowerCase());
  }

  /** Graph-App-Passwörter des Postfachs in Mailcow und im Tresor entfernen (Echt-Tests ohne dauerhafte Ablage). */
  async revoke(address: string): Promise<void> {
    const a = address.toLowerCase();
    const mine = (await this.api.appPasswords(a)).filter((e) => e.name === this.name);
    await this.api.deleteAppPasswords(mine.map((e) => e.id));
    await this.vault.delete(this.key(a));
    this.verified.delete(a);
  }

  private async ensure(a: string): Promise<string> {
    const s = await this.vault.get<Stored>(this.key(a));
    const at = this.verified.get(a);
    if (s && at !== undefined && Date.now() - at < (this.opts.verifyMs ?? 10 * 60_000)) return s.pass;
    if (s) {
      const entry = (await this.api.appPasswords(a)).find((e) => e.id === s.id && e.name === this.name);
      if (usable(entry) && (await this.login(a, s.pass))) {
        this.verified.set(a, Date.now());
        return s.pass;
      }
      this.opts.log?.("App-Passwort ungültig, wird neu angelegt", { postfach: a, inMailcow: !!entry });
    }
    return this.heal(a);
  }

  private async heal(a: string): Promise<string> {
    const mine = (await this.api.appPasswords(a)).filter((e) => e.name === this.name);
    await this.api.deleteAppPasswords(mine.map((e) => e.id));
    await this.vault.delete(this.key(a));
    const pass = generateAppPassword();
    await this.api.addAppPassword(a, this.name, pass);
    const entry = (await this.api.appPasswords(a)).filter((e) => e.name === this.name).sort((x, y) => y.id - x.id)[0];
    if (!entry) throw Upstream("Mailcow-API", meldung("upstream.appPasswordMissing"));
    await this.vault.put(this.key(a), { id: entry.id, pass, created: new Date().toISOString() } satisfies Stored);
    // Dovecot übernimmt neue App-Passwörter nicht immer in derselben Sekunde
    for (let i = 0; i < 5; i++) {
      if (await this.login(a, pass)) {
        this.verified.set(a, Date.now());
        this.opts.log?.("App-Passwort angelegt", { postfach: a, id: entry.id });
        return pass;
      }
      await new Promise((r) => setTimeout(r, this.opts.settleMs ?? 1000));
    }
    throw Upstream("Mailcow", meldung("upstream.appPasswordLoginFailed"));
  }
}

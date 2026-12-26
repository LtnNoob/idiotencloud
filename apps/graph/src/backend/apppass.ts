// App-Passwörter der Graph (IMAP, SMTP, DAV, Sieve), verschlüsselt im Tresor. Standard: eines je Anmeldung
// ("IdiotenCloud Graph #<kürzel>", entsteht beim ersten Zugriff, endet mit der Anmeldung – backend/mailzugang.ts).
// Nur bei eingeschaltetem Dauer-Zugang (Admin Center): genau eins je Postfach namens "IdiotenCloud Graph".
// Selbstheilung: fehlt es in Mailcow, ist es abgeschaltet, fehlen Rechte oder schlägt die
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

  /** Name des Eintrags in Mailcow: ohne Sitzung das Dauer-Passwort, mit Sitzung eines je Anmeldung. */
  private nameOf(sitzung?: string) {
    return sitzung ? `${this.name} #${sitzung}` : this.name;
  }
  private key(address: string, sitzung?: string) {
    return `mailcow-app-password:${address.toLowerCase()}${sitzung ? `#${sitzung}` : ""}`;
  }
  private slot(address: string, sitzung?: string) {
    return `${address}|${sitzung ?? ""}`;
  }

  /**
   * Gültiges App-Passwort des Postfachs (legt es bei Bedarf an oder heilt es).
   * sitzung: Kürzel einer Anmeldung (backend/mailzugang.ts) – dann gilt das Passwort nur für diese und wird mit ihr
   * gelöscht. Ohne Kürzel ist es das Dauer-Passwort des Postfachs (nur bei eingeschaltetem Dauer-Zugang).
   */
  get(address: string, sitzung?: string): Promise<string> {
    const a = address.toLowerCase();
    const k = this.slot(a, sitzung);
    let p = this.inflight.get(k);
    if (!p) {
      p = this.ensure(a, sitzung).finally(() => this.inflight.delete(k));
      this.inflight.set(k, p);
    }
    return p;
  }

  /** Nach einer fehlgeschlagenen Anmeldung: beim nächsten get() neu prüfen (alle Passwörter des Postfachs). */
  invalidate(address: string) {
    const a = `${address.toLowerCase()}|`;
    for (const k of this.verified.keys()) if (k.startsWith(a)) this.verified.delete(k);
  }

  /** Ein Graph-App-Passwort des Postfachs in Mailcow und im Tresor entfernen (Dauer-Passwort bzw. das einer Anmeldung). */
  async revoke(address: string, sitzung?: string): Promise<number> {
    const a = address.toLowerCase();
    const name = this.nameOf(sitzung);
    const mine = (await this.api.appPasswords(a)).filter((e) => e.name === name);
    if (mine.length) await this.api.deleteAppPasswords(mine.map((e) => e.id));
    await this.vault.delete(this.key(a, sitzung));
    this.verified.delete(this.slot(a, sitzung));
    return mine.length;
  }

  private async ensure(a: string, sitzung?: string): Promise<string> {
    const name = this.nameOf(sitzung);
    const s = await this.vault.get<Stored>(this.key(a, sitzung));
    const at = this.verified.get(this.slot(a, sitzung));
    if (s && at !== undefined && Date.now() - at < (this.opts.verifyMs ?? 10 * 60_000)) return s.pass;
    if (s) {
      const entry = (await this.api.appPasswords(a)).find((e) => e.id === s.id && e.name === name);
      if (usable(entry) && (await this.login(a, s.pass))) {
        this.verified.set(this.slot(a, sitzung), Date.now());
        return s.pass;
      }
      this.opts.log?.("App-Passwort ungültig, wird neu angelegt", { postfach: a, inMailcow: !!entry, ...(sitzung ? { anmeldung: sitzung } : {}) });
    }
    return this.heal(a, sitzung);
  }

  private async heal(a: string, sitzung?: string): Promise<string> {
    const name = this.nameOf(sitzung);
    const mine = (await this.api.appPasswords(a)).filter((e) => e.name === name);
    await this.api.deleteAppPasswords(mine.map((e) => e.id));
    await this.vault.delete(this.key(a, sitzung));
    const pass = generateAppPassword();
    await this.api.addAppPassword(a, name, pass);
    const entry = (await this.api.appPasswords(a)).filter((e) => e.name === name).sort((x, y) => y.id - x.id)[0];
    if (!entry) throw Upstream("Mailcow-API", meldung("upstream.appPasswordMissing"));
    await this.vault.put(this.key(a, sitzung), { id: entry.id, pass, created: new Date().toISOString() } satisfies Stored);
    // Dovecot übernimmt neue App-Passwörter nicht immer in derselben Sekunde
    for (let i = 0; i < 5; i++) {
      if (await this.login(a, pass)) {
        this.verified.set(this.slot(a, sitzung), Date.now());
        this.opts.log?.("App-Passwort angelegt", { postfach: a, id: entry.id, ...(sitzung ? { anmeldung: sitzung } : {}) });
        return pass;
      }
      await new Promise((r) => setTimeout(r, this.opts.settleMs ?? 1000));
    }
    throw Upstream("Mailcow", meldung("upstream.appPasswordLoginFailed"));
  }
}

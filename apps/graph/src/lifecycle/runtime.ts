// Laufzeit des Lebenszyklus: Abgleich-Takt, Sofort-Abgleich nach Änderungen über die Graph-Routen.
// server.ts ruft nur startLifecycle({ log }) auf (Umgebungsvariablen: lifecycle/settings.ts); Tests setzen
// mit setLifecycleRuntime() Attrappen ein.
import { readFileSync } from "node:fs";
import { LdapDirectory, type DirectoryWriter } from "./ad.js";
import { ImapAcl, tempAppPasswords } from "./imapacl.js";
import { MailcowRest } from "./mailcow.js";
import type { Meldung } from "../i18n/index.js";
import type { PlanConfig } from "./model.js";
import { addressConflict, importCodexZuordnung, loadState, runLifecycle, type LifecycleDeps, type RunResult } from "./reconcile.js";
import { readSettings, type LifecycleSettings } from "./settings.js";

export interface LifecycleRuntime {
  settings: LifecycleSettings;
  /** AD-Schreibzugang; ohne → schreibende Graph-Routen antworten 501 */
  writer?: DirectoryWriter;
  /** Abgleich anstoßen: nur dieser Benutzer (objectGUID) oder alles */
  trigger(nur?: string): Promise<RunResult | undefined>;
  /** Grund, warum eine Adresse nicht frei ist (undefined = frei); fuer "rolle" = neues Funktionspostfach */
  addressConflict(address: string, exceptGuid?: string, fuer?: "person" | "rolle"): Promise<Meldung | undefined>;
}

let current: LifecycleRuntime | undefined;
export const setLifecycleRuntime = (r: LifecycleRuntime | undefined) => {
  current = r;
};
export const lifecycleRuntime = () => current;

const pending = new Set<Promise<unknown>>();
/** Hintergrund-Abgleich verfolgen (Tests warten mit lifecycleSettled darauf). */
export function track<T>(p: Promise<T>): Promise<T> {
  pending.add(p);
  void p.finally(() => pending.delete(p)).catch(() => {});
  return p;
}
export async function lifecycleSettled() {
  while (pending.size) await Promise.allSettled([...pending]);
}

export const planConfig = (s: LifecycleSettings): PlanConfig => ({ domain: s.domain, excludePrefixes: s.excludePrefixes, rights: s.rights });

/** Runtime aus fertigen Abhängigkeiten (auch für Tests mit Attrappen). Läufe werden hintereinander ausgeführt. */
export function createRuntime(settings: LifecycleSettings, deps: LifecycleDeps, writer?: DirectoryWriter): LifecycleRuntime {
  let chain: Promise<unknown> = Promise.resolve();
  const trigger = (nur?: string) => {
    const p = chain.then(() =>
      runLifecycle(deps, { trocken: settings.mode !== "scharf", nur, plan: planConfig(settings), quotaMiB: settings.quotaMiB, aclPruefStunden: settings.aclPruefStunden }),
    ).catch((e) => {
      deps.log(`lebenszyklus fehler meldung=${JSON.stringify((e as Error).message)}`);
      return undefined;
    });
    chain = p;
    return p;
  };
  return {
    settings,
    writer,
    trigger,
    addressConflict: (address, exceptGuid, fuer) => addressConflict(deps, planConfig(settings), address, exceptGuid, fuer),
  };
}

/**
 * Lebenszyklus starten. Ohne LDAP_BIND_DN/MAILCOW_URL bleibt er aus (schreibende Routen: 501).
 * LIFECYCLE_MODE=trocken (Standard) protokolliert nur den Plan; erst =scharf führt aus.
 */
export function startLifecycle(opts: { log: (line: string) => void; env?: NodeJS.ProcessEnv }): { stop(): void; runtime?: LifecycleRuntime } {
  const s = readSettings(opts.env);
  if (s.mode === "aus" || !s.ldap || !s.mailcow) {
    opts.log(`lebenszyklus aus grund=${s.mode === "aus" ? "LIFECYCLE_MODE=aus" : !s.ldap ? "LDAP_BIND_DN/LDAP_BIND_PASSWORD fehlt" : "MAILCOW_URL/MAILCOW_API_KEY fehlt"}`);
    return { stop() {} };
  }
  const ldap = new LdapDirectory(s.ldap);
  const mailcow = new MailcowRest(s.mailcow.url, s.mailcow.apiKey);
  const writer = ldap.canWrite ? ldap : undefined;
  const deps: LifecycleDeps = {
    directory: ldap,
    writer,
    mailcow,
    acl: s.imap ? new ImapAcl(s.imap.host, s.imap.port, tempAppPasswords(mailcow)) : undefined,
    log: opts.log,
  };
  const runtime = createRuntime(s, deps, writer);
  setLifecycleRuntime(runtime);
  opts.log(`lebenszyklus start modus=${s.mode} takt_s=${s.intervalS} ad_schreiben=${writer ? "ja" : "nein"} imap_acl=${deps.acl ? "ja" : "nein"}`);

  const boot = (async () => {
    if (s.codexZuordnung && !Object.keys((await loadState()).persons).length) {
      const n = await importCodexZuordnung(JSON.parse(readFileSync(s.codexZuordnung, "utf8")), opts.log);
      opts.log(`lebenszyklus zuordnung-import anzahl=${n}`);
    }
  })().catch((e) => opts.log(`lebenszyklus zuordnung-import ergebnis=fehler meldung=${JSON.stringify((e as Error).message)}`));

  let timer: NodeJS.Timeout | undefined;
  const first = setTimeout(() => void boot.then(() => runtime.trigger()), 10_000);
  if (s.intervalS > 0) timer = setInterval(() => void runtime.trigger(), s.intervalS * 1000);
  first.unref();
  timer?.unref();
  return {
    runtime,
    stop() {
      clearTimeout(first);
      if (timer) clearInterval(timer);
      setLifecycleRuntime(undefined);
    },
  };
}

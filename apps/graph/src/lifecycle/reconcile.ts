// Abgleich: Soll (AD) + Ist (Mailcow, IMAP-ACL) + Zustand (KvStore) → Plan → (Trockenlauf: nur Protokoll) Ausführung.
// Jeder Schritt ist idempotent und schreibt eine greppbare Zeile:
//   lebenszyklus [trocken] plan art=… …            (Plan)
//   lebenszyklus schritt art=… … ergebnis=ok|fehler|uebersprungen [meldung="…"]
//   lebenszyklus acl postfach=… ordner=… wer=… aktion=setzen|entfernen
import { kv, type KvStore } from "../lib/store.js";
import type { DirectoryReader, DirectoryWriter } from "./ad.js";
import type { AclFolder, AclPort, AclSession } from "./imapacl.js";
import { readAcl } from "./imapacl.js";
import { randomPassword, type MailcowPort } from "./mailcow.js";
import type { AclMap, AdSnapshot, IstSnapshot, LifecycleState, PersonState, Plan, PlanConfig, RoleState, Step } from "./model.js";
import { meldung, type Meldung } from "../i18n/index.js";
import { personalAddress } from "./naming.js";
import { computePlan, filterPlan, formatPlan, formatStep, isMailboxId, normRights, sameSet } from "./plan.js";

export const NS = "lebenszyklus";

// ---------------------------------------------------------------- Zustand im KvStore

export async function loadState(store: KvStore = kv()): Promise<LifecycleState> {
  const persons = await store.list<PersonState>(NS, "person:");
  const roles = await store.list<RoleState>(NS, "rolle:");
  return {
    persons: Object.fromEntries(persons.map((e) => [e.value.guid, e.value])),
    roles: Object.fromEntries(roles.map((e) => [e.value.guid, e.value])),
  };
}
const putPerson = (p: PersonState) => kv().put(NS, `person:${p.guid}`, p);
const putRole = (r: RoleState) => kv().put(NS, `rolle:${r.guid}`, r);

/** Codex' zuordnung.json ({ guid: { mail, sam, dn } }) als Zustand übernehmen – nur für noch unbekannte GUIDs. */
export async function importCodexZuordnung(json: Record<string, { mail: string; sam: string; dn: string }>, log?: (l: string) => void): Promise<number> {
  const state = await loadState();
  let n = 0;
  for (const [guid, e] of Object.entries(json)) {
    const g = guid.toLowerCase().replace(/[{}]/g, "");
    if (state.persons[g] || !e?.mail) continue;
    await putPerson({ guid: g, sam: e.sam, dn: e.dn, mail: e.mail.toLowerCase(), alteAdressen: [], seit: new Date().toISOString() });
    log?.(`lebenszyklus zuordnung-import guid=${g} sam=${e.sam} adresse=${e.mail.toLowerCase()}`);
    n++;
  }
  return n;
}

// ---------------------------------------------------------------- Sperre (ein Lauf zur Zeit, auch über Instanzen)

type MaybeAtomic = KvStore & { putIfAbsent?: (ns: string, key: string, value: unknown, ttl?: number) => Promise<boolean> };
let localBusy = false;
async function acquire(): Promise<boolean> {
  if (localBusy) return false;
  const s = kv() as MaybeAtomic;
  if (typeof s.putIfAbsent === "function" && !(await s.putIfAbsent(NS, "sperre", { seit: new Date().toISOString(), pid: process.pid }, 600))) return false;
  localBusy = true;
  return true;
}
async function release() {
  localBusy = false;
  await kv().delete(NS, "sperre").catch(() => {});
}

// ---------------------------------------------------------------- Lauf

export interface LifecycleDeps {
  directory: DirectoryReader;
  /** für ad.mail (mail-Attribut nach Namensregel); ohne → Schritt wird übersprungen */
  writer?: Pick<DirectoryWriter, "updateUser">;
  mailcow: MailcowPort;
  /** IMAP-ACL als Eigentümer; ohne → ACL-Schritte werden übersprungen */
  acl?: AclPort;
  /** fester Ist-Stand der ACL (Trockenlauf aus Datei) */
  aclSnapshot?: Record<string, AclMap>;
  opencloud?: () => Promise<string[]>;
  log: (line: string) => void;
}

export interface RunOptions {
  trocken: boolean;
  /** nur Schritte für diesen Benutzer (objectGUID) */
  nur?: string;
  plan: PlanConfig;
  quotaMiB: number;
  aclPruefStunden: number;
}

export type Ergebnis = "ok" | "fehler" | "uebersprungen";
export interface StepResult {
  schritt: Step;
  ergebnis: Ergebnis;
  meldung?: string;
}
export interface RunResult {
  plan: Plan;
  ergebnisse: StepResult[];
  trocken: boolean;
  /** Lauf nicht ausgeführt, weil ein anderer läuft */
  belegt?: boolean;
}

class Skip extends Error {}
const ERZEUGT = new Set<Step["art"]>(["postfach.anlegen", "postfach.umbenennen", "fp.anlegen", "zuordnung.uebernehmen", "postfach.authsource"]);

/** Ist einsammeln (ohne ACL). */
async function gather(deps: LifecycleDeps): Promise<{ ad: AdSnapshot; ist: IstSnapshot }> {
  const ad = await deps.directory.snapshot();
  if (!ad.persons.length) throw new Error("Benutzer-OU unerwartet leer – Abgleich abgebrochen, keine Sperren");
  const [mailboxes, aliases, opencloud] = await Promise.all([
    deps.mailcow.mailboxes(),
    deps.mailcow.aliases(),
    deps.opencloud ? deps.opencloud().catch(() => undefined) : Promise.resolve(undefined),
  ]);
  return { ad, ist: { mailboxes, aliases, acl: {}, opencloud } };
}

export async function runLifecycle(deps: LifecycleDeps, opts: RunOptions): Promise<RunResult> {
  if (!opts.trocken && !(await acquire())) {
    deps.log("lebenszyklus belegt: ein anderer Abgleich läuft");
    return { plan: { schritte: [], konflikte: [], hinweise: [], personen: [], rollen: [] }, ergebnisse: [], trocken: false, belegt: true };
  }
  const sessions = new Map<string, Promise<{ s: AclSession; folders: AclFolder[] }>>();
  const session = (owner: string) => {
    if (!deps.acl) throw new Skip("kein IMAP-ACL-Zugang eingerichtet (MAIL_HOST)");
    let p = sessions.get(owner);
    if (!p) {
      p = deps.acl.open(owner).then(async (s) => ({ s, folders: await s.folders() }));
      sessions.set(owner, p);
    }
    return p;
  };
  const t0 = Date.now();
  try {
    const state = await loadState();
    const { ad, ist } = await gather(deps);

    // ACL-Ist nur für Funktionspostfächer, deren Soll sich geändert hat oder deren Prüfung zu alt ist
    const vor = computePlan(ad, ist, state, opts.plan);
    const gelesen = new Set<string>();
    for (const r of vor.rollen) {
      if (r.konflikt || !ist.mailboxes.some((m) => m.address === r.adresse)) continue;
      if (deps.aclSnapshot) {
        ist.acl[r.adresse] = deps.aclSnapshot[r.adresse] ?? {};
        continue;
      }
      const st = state.roles[r.guid];
      const frisch = !!st?.geprueft && Date.now() - Date.parse(st.geprueft) < opts.aclPruefStunden * 3600_000 && st.adresse === r.adresse && sameSet(st.zustaendige ?? [], r.zustaendige);
      if (frisch) ist.acl[r.adresse] = "unveraendert";
      else if (!opts.trocken && deps.acl) {
        try {
          const { s } = await session(r.adresse);
          ist.acl[r.adresse] = await readAcl(s);
          gelesen.add(r.adresse);
        } catch (e) {
          deps.log(`lebenszyklus acl-lesen postfach=${r.adresse} ergebnis=fehler meldung=${JSON.stringify((e as Error).message)}`);
        }
      }
    }

    let plan = computePlan(ad, ist, state, opts.plan);
    if (opts.nur) plan = filterPlan(plan, opts.nur, state);
    for (const line of formatPlan(plan, opts.trocken ? "lebenszyklus trocken" : "lebenszyklus")) deps.log(line);
    if (opts.trocken) return { plan, ergebnisse: [], trocken: true };

    const ergebnisse: StepResult[] = [];
    const failed = new Set<string>();
    for (const s of plan.schritte) {
      const blockiert = s.betrifft.find((b) => failed.has(b.toLowerCase()));
      if (blockiert) {
        ergebnisse.push({ schritt: s, ergebnis: "uebersprungen", meldung: `vorheriger Schritt für ${blockiert} fehlgeschlagen` });
        deps.log(`lebenszyklus schritt ${formatStep(s)} ergebnis=uebersprungen meldung=${JSON.stringify(`vorheriger Schritt für ${blockiert} fehlgeschlagen`)}`);
        continue;
      }
      try {
        await runStep(s, deps, opts, session);
        ergebnisse.push({ schritt: s, ergebnis: "ok" });
        deps.log(`lebenszyklus schritt ${formatStep(s)} ergebnis=ok`);
      } catch (e) {
        const skip = e instanceof Skip;
        ergebnisse.push({ schritt: s, ergebnis: skip ? "uebersprungen" : "fehler", meldung: (e as Error).message });
        deps.log(`lebenszyklus schritt ${formatStep(s)} ergebnis=${skip ? "uebersprungen" : "fehler"} meldung=${JSON.stringify((e as Error).message)}`);
        if (!skip && ERZEUGT.has(s.art)) {
          const target = "neu" in s ? s.neu : "adresse" in s ? s.adresse : undefined;
          if (target) failed.add(target.toLowerCase());
        }
      }
    }
    await persist(plan, ergebnisse, state, gelesen, opts);
    const n = (x: Ergebnis) => ergebnisse.filter((e) => e.ergebnis === x).length;
    deps.log(`lebenszyklus lauf-ende schritte=${ergebnisse.length} ok=${n("ok")} fehler=${n("fehler")} uebersprungen=${n("uebersprungen")} konflikte=${plan.konflikte.length} dauer_ms=${Date.now() - t0}`);
    return { plan, ergebnisse, trocken: false };
  } finally {
    for (const p of sessions.values()) await p.then((x) => x.s.close()).catch(() => {});
    if (!opts.trocken) await release();
  }
}

async function runStep(s: Step, deps: LifecycleDeps, opts: RunOptions, session: (owner: string) => Promise<{ s: AclSession; folders: AclFolder[] }>) {
  const mc = deps.mailcow;
  switch (s.art) {
    case "zuordnung.uebernehmen":
      return; // nur Zustand (persist)
    case "ad.mail":
      if (!deps.writer) throw new Skip("kein AD-Schreibzugang (LDAP_WRITE_BIND_DN)");
      return deps.writer.updateUser(s.dn, { mail: s.nach });
    case "postfach.umbenennen":
      return mc.renameMailbox(s.alt, s.neu, true);
    case "postfach.anlegen":
      return mc.createMailbox({ address: s.adresse, name: s.name, authsource: "keycloak", quotaMiB: opts.quotaMiB, tags: ["Graph-verwaltet", "Persönlich"] });
    case "fp.anlegen":
      return mc.createMailbox({ address: s.adresse, name: s.name, authsource: "mailcow", password: randomPassword(), quotaMiB: opts.quotaMiB, tags: ["Graph-verwaltet", "Funktionspostfach"] });
    case "alias.anlegen":
      return mc.addAlias(s.adresse, s.ziel);
    case "postfach.authsource":
      return mc.editMailbox(s.adresse, s.nach === "mailcow" ? { authsource: "mailcow", password: randomPassword() } : { authsource: "keycloak" });
    case "postfach.aktivieren":
      return mc.editMailbox(s.adresse, { active: 1 });
    case "postfach.name":
      return mc.editMailbox(s.adresse, { name: s.nach });
    case "senden-als.setzen":
      return mc.editMailbox(s.adresse, { senderAcl: s.nach });
    case "postfach.sperren":
      // Anmeldung verbieten, Empfang läuft weiter (wie ein gesperrtes Entra-Konto); Daten bleiben
      return mc.editMailbox(s.adresse, { active: 2 });
    case "acl.setzen": {
      const { s: sess, folders } = await session(s.postfach);
      const f = folders.find((x) => x.path === s.ordner);
      if (!f) throw new Error(`Ordner ${s.ordner} nicht gefunden`);
      return sess.set(f, s.wer, s.rechte);
    }
    case "acl.entfernen": {
      const { s: sess, folders } = await session(s.postfach);
      const f = folders.find((x) => x.path === s.ordner);
      if (!f) return; // Ordner weg = Zugriff weg
      return sess.remove(f, s.wer);
    }
    case "acl.abgleichen": {
      const { s: sess, folders } = await session(s.postfach);
      for (const f of folders) {
        const have = await sess.get(f);
        const lower = new Map(Object.entries(have).map(([k, v]) => [k.toLowerCase(), { id: k, v }]));
        for (const z of s.soll) {
          if (normRights(lower.get(z)?.v) === normRights(s.rechte)) continue;
          await sess.set(f, z, s.rechte);
          deps.log(`lebenszyklus acl postfach=${s.postfach} ordner=${JSON.stringify(f.path)} wer=${z} aktion=setzen rechte=${s.rechte}`);
        }
        for (const [k, { id }] of lower) {
          if (!isMailboxId(k) || k === s.postfach || s.soll.includes(k)) continue;
          await sess.remove(f, id);
          deps.log(`lebenszyklus acl postfach=${s.postfach} ordner=${JSON.stringify(f.path)} wer=${k} aktion=entfernen`);
        }
      }
      return;
    }
  }
}

/** Zustand nach der Ausführung fortschreiben: nur, was wirklich durchgesetzt ist. */
async function persist(plan: Plan, res: StepResult[], state: LifecycleState, gelesen: Set<string>, opts: RunOptions) {
  const now = new Date().toISOString();
  const bad = (pred: (s: Step) => boolean, strict = false) => res.some((r) => pred(r.schritt) && (r.ergebnis === "fehler" || (strict && r.ergebnis === "uebersprungen")));
  for (const p of plan.personen) {
    if (opts.nur && p.guid !== opts.nur) continue;
    if (p.konflikt || !p.adresse) continue;
    const st = state.persons[p.guid];
    const tryAdopt = res.some((r) => r.schritt.art === "zuordnung.uebernehmen" && r.schritt.guid === p.guid);
    if (!st && !p.aktiv && !tryAdopt) continue;
    if (bad((s) => ERZEUGT.has(s.art) && s.betrifft.includes(p.guid))) continue;
    const alte = [...new Set([...(st?.alteAdressen ?? []), ...(p.alt ? [p.alt] : [])])].filter((a) => a !== p.adresse);
    const gesperrt = !p.aktiv ? !bad((s) => s.art === "postfach.sperren" && s.guid === p.guid) || !!st?.gesperrt : false;
    await putPerson({ guid: p.guid, sam: p.sam, dn: p.dn, mail: p.adresse, alteAdressen: alte, gesperrt, seit: st?.seit ?? now });
  }
  for (const r of plan.rollen) {
    if (r.konflikt) continue;
    const st = state.roles[r.guid];
    const aclSteps = (s: Step) => (s.art === "acl.setzen" || s.art === "acl.entfernen" || s.art === "acl.abgleichen") && s.postfach === r.adresse;
    const anyAcl = res.some((x) => aclSteps(x.schritt));
    const verified = !bad(aclSteps, true) && (gelesen.has(r.adresse) || anyAcl);
    if (r.entfernt) {
      if (verified || !anyAcl) await kv().delete(NS, `rolle:${r.guid}`);
      continue;
    }
    if (opts.nur && !anyAcl && st) continue;
    if (bad((s) => s.art === "fp.anlegen" && s.adresse === r.adresse)) continue;
    await putRole(verified ? { guid: r.guid, cn: r.cn, adresse: r.adresse, zustaendige: r.zustaendige, geprueft: now } : { ...(st ?? {}), guid: r.guid, cn: r.cn, adresse: r.adresse });
  }
}

// ---------------------------------------------------------------- Prüfung einer Adresse vor dem Anlegen/Umbenennen im AD

/**
 * Liefert den Grund (als übersetzbare Meldung), warum eine Adresse nicht frei ist (undefined = frei).
 * fuer "person": persönliche Adresse dieses Kontos; fuer "rolle": Adresse eines neuen Funktionspostfachs
 * (ein vorhandenes Postfach ohne Personen-Zuordnung darf eine Rolle übernehmen).
 */
export async function addressConflict(deps: Pick<LifecycleDeps, "directory" | "mailcow">, cfg: PlanConfig, address: string, exceptGuid?: string, fuer: "person" | "rolle" = "person"): Promise<Meldung | undefined> {
  const a = address.toLowerCase();
  const [{ persons, roles }, mailboxes, aliases, state] = await Promise.all([deps.directory.snapshot(), deps.mailcow.mailboxes(), deps.mailcow.aliases(), loadState()]);
  const excluded = (sam: string) => cfg.excludePrefixes.some((p) => sam.toLowerCase().startsWith(p.toLowerCase()));
  const other = persons.find((p) => p.guid !== exceptGuid && !excluded(p.sam) && (() => {
    const r = personalAddress(p.givenName, p.sn, cfg.domain);
    return r.ok && r.address === a;
  })());
  if (other) return meldung("conflict.nameCollision", { address: a, account: other.sam });
  const role = roles.find((r) => `${r.localPart}@${cfg.domain}`.toLowerCase() === a);
  if (role) return meldung("conflict.sharedMailbox", { address: a, role: role.cn });
  const owner = Object.values(state.persons).find((s) => s.guid !== exceptGuid && (s.mail === a || s.alteAdressen.includes(a)));
  if (owner) return meldung("conflict.ownedBy", { address: a, account: owner.sam });
  if (fuer === "rolle") return aliases.some((x) => x.address === a) ? meldung("conflict.alias", { address: a }) : undefined;
  const own = exceptGuid ? state.persons[exceptGuid] : undefined;
  if (mailboxes.some((m) => m.address === a) && own?.mail !== a) {
    const m = mailboxes.find((x) => x.address === a)!;
    if (m.authsource !== "keycloak" && !m.tags.includes("AD-verwaltet") && !m.tags.includes("Graph-verwaltet")) return meldung("conflict.foreignMailbox", { address: a });
  }
  if (aliases.some((x) => x.address === a)) return meldung("conflict.alias", { address: a });
  return undefined;
}

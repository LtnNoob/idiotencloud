// Plan-Berechnung: Soll (AD) gegen Ist (Mailcow, Dovecot-ACL) und gemerkten Zustand. Reine Funktion, ohne Netz.
// Grundsätze: Zuordnung über objectGUID; Umbenennung = Adresse ändern + alte Adresse als Alias; Austritt = sperren,
// nie löschen; Konflikte betreffen nur das betroffene Konto, der Rest des Abgleichs läuft weiter.
import { personalAddress } from "./naming.js";
import type {
  AclMap, AdPerson, IstSnapshot, Konflikt, LifecycleState, MailboxIst, PersonSoll, Plan, PlanConfig, RoleSoll, Step, StepArt,
} from "./model.js";

const ORDNUNG: Record<StepArt, number> = {
  "zuordnung.uebernehmen": 0,
  "ad.mail": 1,
  "postfach.umbenennen": 2,
  "postfach.anlegen": 3,
  "fp.anlegen": 3,
  "alias.anlegen": 4,
  "postfach.authsource": 5,
  "postfach.aktivieren": 6,
  "postfach.name": 7,
  "senden-als.setzen": 8,
  "acl.setzen": 9,
  "acl.entfernen": 9,
  "acl.abgleichen": 9,
  "postfach.sperren": 10,
};

const lc = (s: string) => s.toLowerCase();
export const uniqSorted = (xs: string[]) => [...new Set(xs.map(lc))].sort();
export const sameSet = (a: string[], b: string[]) => uniqSorted(a).join("\n") === uniqSorted(b).join("\n");
/** Rechte als sortierte Buchstabenmenge vergleichen. */
export const normRights = (r: string | null | undefined) => [...new Set((r ?? "").replace(/[^a-z]/g, ""))].sort().join("");
/** Kennungen in der ACL, die Personen-Postfächer sind (nicht owner/anyone/authenticated/$gruppe). */
export const isMailboxId = (id: string) => id.includes("@") && !id.startsWith("$");

/** Gesperrt heißt: Anmeldung verboten (2) oder ganz inaktiv (0). */
export const isLocked = (m: MailboxIst) => m.active !== 1;

export function computePlan(ad: { persons: AdPerson[]; roles: import("./model.js").AdRole[] }, ist: IstSnapshot, state: LifecycleState, cfg: PlanConfig): Plan {
  const dom = lc(cfg.domain);
  const schritte: Step[] = [];
  const konflikte: Konflikt[] = [];
  const hinweise: string[] = [];
  const personen: PersonSoll[] = [];
  const rollen: RoleSoll[] = [];

  const mb = new Map(ist.mailboxes.map((m) => [lc(m.address), m]));
  const al = new Map(ist.aliases.map((a) => [lc(a.address), a]));
  const excluded = (sam: string) => cfg.excludePrefixes.some((p) => lc(sam).startsWith(lc(p)));

  // Adressen, die im Zustand einer GUID gehören (aktuelle + frühere)
  const claim = new Map<string, string>();
  for (const s of Object.values(state.persons)) {
    claim.set(lc(s.mail), s.guid);
    for (const a of s.alteAdressen) claim.set(lc(a), s.guid);
  }
  const samOf = (guid: string) => ad.persons.find((p) => p.guid === guid)?.sam ?? state.persons[guid]?.sam ?? guid;

  // ---------------------------------------------------------------- Rollen (GG-FP-*)
  const roleSoll: (RoleSoll & { displayName?: string; members: string[] })[] = [];
  for (const r of ad.roles) {
    const lp = lc(r.localPart);
    const addr = `${lp}@${dom}`;
    if (!/^[a-z0-9][a-z0-9._+-]*$/.test(lp)) {
      konflikte.push({ wer: r.cn, adresse: addr, grund: `Gruppenname ergibt keinen gültigen Lokalteil („${r.localPart}")` });
      continue;
    }
    if (r.mail && lc(r.mail) !== addr) {
      konflikte.push({ wer: r.cn, adresse: addr, grund: `mail-Attribut der Gruppe (${r.mail}) passt nicht zum Gruppennamen (${addr})` });
      continue;
    }
    roleSoll.push({ guid: r.guid, cn: r.cn, adresse: addr, zustaendige: [], displayName: r.displayName, members: r.members });
  }
  const fpAddr = new Map(roleSoll.map((r) => [r.adresse, r]));
  const goneRoles = Object.values(state.roles).filter((s) => !ad.roles.some((r) => r.guid === s.guid));
  const managedFp = new Set([...fpAddr.keys(), ...goneRoles.map((r) => lc(r.adresse)), ...Object.values(state.roles).map((r) => lc(r.adresse))]);

  // ---------------------------------------------------------------- Personen: Soll-Adressen und Kollisionen
  const candidates = ad.persons.filter((p) => !excluded(p.sam));
  const computed = new Map<string, ReturnType<typeof personalAddress>>();
  const byAddr = new Map<string, AdPerson[]>();
  for (const p of candidates) {
    const res = personalAddress(p.givenName, p.sn, dom);
    computed.set(p.guid, res);
    if (res.ok) byAddr.set(res.address, [...(byAddr.get(res.address) ?? []), p]);
  }
  const reportedCollision = new Set<string>();

  const adoptable = (m: MailboxIst, p: AdPerson, addr: string) =>
    lc(m.authsource) === "keycloak" || m.tags.includes("AD-verwaltet") || m.tags.includes("Graph-verwaltet") || lc(p.mail ?? "") === addr;

  /** Soll-Senden-als einer Person: fremde Einträge bleiben, Funktionspostfächer folgen den Rollen. */
  const senderSoll = (current: string[], wanted: string[]) => uniqSorted([...current.filter((x) => !managedFp.has(lc(x))), ...wanted]);

  const departure = (guid: string, sam: string, dn: string, p?: AdPerson) => {
    const st = state.persons[guid];
    let addr = st ? lc(st.mail) : undefined;
    if (!addr && p) {
      // nie zugeordnet: nur übernehmen, wenn das Postfach nach der Regel eindeutig dieser Person gehört
      const res = computed.get(guid);
      const m = res?.ok ? mb.get(res.address) : undefined;
      if (res?.ok && m && !claim.has(res.address) && (byAddr.get(res.address)?.length ?? 0) < 2 && !fpAddr.has(res.address) && adoptable(m, p, res.address)) {
        addr = res.address;
        schritte.push({ art: "zuordnung.uebernehmen", guid, sam, adresse: addr, gesperrt: true, betrifft: [guid, addr], grund: "vorhandenes Postfach eines gesperrten Kontos übernehmen" });
      }
    }
    personen.push({ guid, sam, dn, adresse: addr, aktiv: false });
    if (!addr) return;
    const m = mb.get(addr);
    if (!m) return;
    if (!isLocked(m)) {
      const why = !p ? "Konto nicht mehr in der Benutzer-OU (gelöscht oder verschoben)" : p.expired ? "Konto abgelaufen (accountExpires)" : excluded(p.sam) ? "Konto ist jetzt ausgenommen (adm-/svc-/test-)" : "Konto im AD deaktiviert";
      schritte.push({ art: "postfach.sperren", adresse: addr, guid, betrifft: [guid, addr], grund: `Austritt: ${why}; Postfach wird gesperrt, nie gelöscht` });
    }
    const soll = senderSoll(m.senderAcl, []);
    if (!sameSet(m.senderAcl, soll)) {
      schritte.push({ art: "senden-als.setzen", adresse: addr, von: uniqSorted(m.senderAcl), nach: soll, betrifft: [guid, addr], grund: "Austritt: „Senden als“ für Funktionspostfächer entziehen" });
    }
  };

  for (const p of candidates) {
    const st = state.persons[p.guid];
    const aktiv = p.enabled && !p.expired;
    if (!aktiv) {
      departure(p.guid, p.sam, p.dn, p);
      continue;
    }
    const res = computed.get(p.guid)!;
    if (!res.ok) {
      konflikte.push({ wer: p.sam, grund: res.grund });
      personen.push({ guid: p.guid, sam: p.sam, dn: p.dn, adresse: st?.mail, aktiv: true, konflikt: true });
      continue;
    }
    const A = res.address;
    const others = byAddr.get(A)!;
    let problem: string | undefined;
    if (others.length > 1) {
      problem = `Namenskollision: ${A} ergäbe sich für ${others.map((o) => o.sam).join(", ")} – nichts wird angelegt, bitte Namen im AD eindeutig machen`;
      if (reportedCollision.has(A)) problem = "";
      reportedCollision.add(A);
    } else if (fpAddr.has(A)) {
      problem = `${A} ist ein Funktionspostfach (Rolle ${fpAddr.get(A)!.cn})`;
    } else if (claim.has(A) && claim.get(A) !== p.guid) {
      problem = `${A} gehört bereits dem Konto ${samOf(claim.get(A)!)} (auch als frühere Adresse)`;
    } else if (al.has(A) && !mb.has(A)) {
      problem = `${A} ist als Alias vergeben (→ ${al.get(A)!.goto.join(", ")})`;
    } else if (mb.has(A) && claim.get(A) !== p.guid && !(st && lc(st.mail) === A) && !adoptable(mb.get(A)!, p, A)) {
      problem = `${A} ist von einem fremden Postfach belegt (authsource ${mb.get(A)!.authsource}, nicht AD-verwaltet)`;
    }
    if (problem !== undefined) {
      if (problem) konflikte.push({ wer: others.length > 1 ? others.map((o) => o.sam).join(", ") : p.sam, adresse: A, grund: problem });
      personen.push({ guid: p.guid, sam: p.sam, dn: p.dn, adresse: st?.mail, aktiv: true, konflikt: true });
      continue;
    }

    const name = p.displayName || [p.givenName, p.sn].filter(Boolean).join(" ") || p.sam;
    let cur: MailboxIst | undefined;
    let alt: string | undefined;
    if (st && lc(st.mail) !== A) {
      const old = mb.get(lc(st.mail));
      if (old) {
        alt = lc(st.mail);
        cur = old;
        schritte.push({ art: "postfach.umbenennen", guid: p.guid, alt, neu: A, betrifft: [p.guid, alt, A], grund: `Name im AD geändert (${st.mail} → ${A}); alte Adresse bleibt als Alias` });
      } else {
        schritte.push({ art: "postfach.anlegen", guid: p.guid, adresse: A, name, betrifft: [p.guid, A], grund: `bisheriges Postfach ${st.mail} fehlt in Mailcow` });
      }
    } else if (mb.has(A)) {
      cur = mb.get(A);
      if (!st) schritte.push({ art: "zuordnung.uebernehmen", guid: p.guid, sam: p.sam, adresse: A, betrifft: [p.guid, A], grund: "vorhandenes Postfach nach Namensregel übernehmen" });
    } else {
      schritte.push({ art: "postfach.anlegen", guid: p.guid, adresse: A, name, betrifft: [p.guid, A], grund: st ? "Postfach fehlt in Mailcow" : "Eintritt: neues persönliches Postfach (Anmeldung über Keycloak)" });
    }
    if (cur) {
      if (lc(cur.authsource) !== "keycloak") schritte.push({ art: "postfach.authsource", adresse: A, von: cur.authsource, nach: "keycloak", betrifft: [p.guid, A], grund: "persönliche Postfächer melden sich über Keycloak an" });
      if (isLocked(cur)) schritte.push({ art: "postfach.aktivieren", adresse: A, von: cur.active, betrifft: [p.guid, A], grund: st?.gesperrt ? "Wiedereintritt: Konto im AD wieder aktiv" : "persönliches Postfach eines aktiven Kontos ist gesperrt" });
      if (cur.name !== name) schritte.push({ art: "postfach.name", adresse: A, von: cur.name, nach: name, betrifft: [p.guid, A], grund: "Anzeigename aus dem AD" });
    }
    for (const old of st?.alteAdressen ?? []) {
      const o = lc(old);
      if (o === A || o === alt) continue;
      if (!al.has(o) && !mb.has(o)) schritte.push({ art: "alias.anlegen", adresse: o, ziel: A, betrifft: [p.guid, A, o], grund: "frühere Adresse bleibt erreichbar" });
    }
    if (lc(p.mail ?? "") !== A) schritte.push({ art: "ad.mail", guid: p.guid, dn: p.dn, von: p.mail ?? null, nach: A, betrifft: [p.guid, A], grund: "mail-Attribut im AD folgt der Namensregel" });
    const wantedFp = roleSoll.filter((r) => r.members.includes(p.guid)).map((r) => r.adresse);
    const curSender = cur?.senderAcl ?? [];
    const soll = senderSoll(curSender, wantedFp);
    if (!sameSet(curSender, soll)) {
      schritte.push({ art: "senden-als.setzen", adresse: A, von: uniqSorted(curSender), nach: soll, betrifft: [p.guid, A, ...soll, ...curSender.map(lc)], grund: "„Senden als“ folgt den Rollen (GG-FP-*)" });
    }
    personen.push({ guid: p.guid, sam: p.sam, dn: p.dn, adresse: A, aktiv: true, alt });
  }

  // Zugeordnete Konten, die es im AD nicht mehr gibt (oder die jetzt ausgenommen sind)
  for (const st of Object.values(state.persons)) {
    if (candidates.some((p) => p.guid === st.guid)) continue;
    departure(st.guid, st.sam, st.dn, ad.persons.find((p) => p.guid === st.guid));
  }

  // ---------------------------------------------------------------- Funktionspostfächer und ACL
  const personAddr = new Map(personen.filter((x) => x.aktiv && !x.konflikt && x.adresse).map((x) => [x.guid, x.adresse!]));
  const personAddrs = new Set([...personen.map((x) => x.adresse).filter((x): x is string => !!x), ...claim.keys()]);
  const aclSteps = (addr: string, zust: string[], status: AclMap | "unveraendert" | undefined, isNew: boolean, guids: string[]) => {
    if (isNew || status === undefined) {
      schritte.push({ art: "acl.abgleichen", postfach: addr, soll: zust, rechte: cfg.rights, betrifft: [addr, ...zust, ...guids], grund: isNew ? "neues Funktionspostfach: Zugriff für die Zuständigen auf alle Ordner" : "Ist der IMAP-ACL unbekannt: beim Ausführen lesen und angleichen" });
      return;
    }
    if (status === "unveraendert") return;
    for (const [folder, ids] of Object.entries(status)) {
      const have = new Map(Object.entries(ids).map(([k, v]) => [lc(k), v]));
      for (const z of zust) {
        if (normRights(have.get(z)) !== normRights(cfg.rights)) {
          schritte.push({ art: "acl.setzen", postfach: addr, ordner: folder, wer: z, rechte: cfg.rights, vorher: have.get(z) ?? null, betrifft: [addr, z, ...guids], grund: have.has(z) ? "Rechte unvollständig" : "Zuständige(r) laut Rolle ohne Zugriff" });
        }
      }
      for (const [id, rights] of have) {
        // Rollen sind die Wahrheit: jede Postfach-Kennung außerhalb der Rolle verliert den Zugriff
        if (!isMailboxId(id) || id === addr || zust.includes(id)) continue;
        schritte.push({ art: "acl.entfernen", postfach: addr, ordner: folder, wer: id, vorher: rights, betrifft: [addr, id, ...guids], grund: "nicht (mehr) Mitglied der Rolle" });
      }
    }
  };

  for (const r of roleSoll) {
    const zust = uniqSorted(r.members.map((g) => personAddr.get(g)).filter((x): x is string => !!x));
    r.zustaendige = zust;
    const m = mb.get(r.adresse);
    const ohne = r.members.filter((g) => !personAddr.has(g)).map(samOf);
    if (ohne.length) hinweise.push(`Rolle ${r.cn}: ohne Zugriff, weil kein aktives persönliches Postfach: ${ohne.join(", ")}`);
    if (claim.has(r.adresse) || personen.some((x) => x.adresse === r.adresse)) {
      konflikte.push({ wer: r.cn, adresse: r.adresse, grund: `${r.adresse} ist ein persönliches Postfach (${samOf(claim.get(r.adresse) ?? "")})` });
      rollen.push({ guid: r.guid, cn: r.cn, adresse: r.adresse, zustaendige: zust, konflikt: true });
      continue;
    }
    let isNew = false;
    if (!m) {
      if (al.has(r.adresse)) {
        konflikte.push({ wer: r.cn, adresse: r.adresse, grund: `${r.adresse} ist als Alias vergeben (→ ${al.get(r.adresse)!.goto.join(", ")})` });
        rollen.push({ guid: r.guid, cn: r.cn, adresse: r.adresse, zustaendige: zust, konflikt: true });
        continue;
      }
      isNew = true;
      schritte.push({ art: "fp.anlegen", adresse: r.adresse, name: r.displayName && r.displayName !== r.cn ? r.displayName : `Funktionspostfach ${r.adresse.split("@")[0]}`, gruppe: r.cn, betrifft: [r.adresse, ...r.members], grund: `Rolle ${r.cn} ohne Postfach: Funktionspostfach anlegen (authsource mailcow, Zufallspasswort)` });
    } else {
      if (lc(m.authsource) !== "mailcow") schritte.push({ art: "postfach.authsource", adresse: r.adresse, von: m.authsource, nach: "mailcow", betrifft: [r.adresse], grund: "Funktionspostfächer melden sich nicht über Keycloak an (Zufallspasswort)" });
      if (isLocked(m)) schritte.push({ art: "postfach.aktivieren", adresse: r.adresse, von: m.active, betrifft: [r.adresse], grund: `Rolle ${r.cn} existiert, Funktionspostfach ist gesperrt` });
    }
    aclSteps(r.adresse, zust, ist.acl[r.adresse], isNew, r.members);
    rollen.push({ guid: r.guid, cn: r.cn, adresse: r.adresse, zustaendige: zust });
  }

  for (const g of goneRoles) {
    const addr = lc(g.adresse);
    if (fpAddr.has(addr)) continue; // Gruppe neu angelegt, gleiche Adresse
    hinweise.push(`Rolle ${g.cn} gibt es im AD nicht mehr: ${addr} bleibt bestehen, Zugriffe werden entzogen`);
    if (mb.has(addr)) aclSteps(addr, [], ist.acl[addr], false, []);
    rollen.push({ guid: g.guid, cn: g.cn, adresse: addr, zustaendige: [], entfernt: true });
  }

  // ---------------------------------------------------------------- Hinweise
  const known = new Set([...personAddrs, ...managedFp]);
  for (const m of ist.mailboxes) {
    const a = lc(m.address);
    if (a.endsWith(`@${dom}`) && !known.has(a)) hinweise.push(`Postfach ohne Zuordnung: ${a} (kein AD-Konto, keine Rolle GG-FP-${a.split("@")[0]}) – bleibt unverändert`);
  }
  const ign = ad.persons.filter((p) => excluded(p.sam)).map((p) => p.sam);
  if (ign.length) hinweise.push(`ausgenommen (adm-/svc-/test-): ${ign.join(", ")}`);
  if (ist.opencloud === undefined) hinweise.push("OpenCloud nicht geprüft: Konten entstehen beim ersten Login (Autoprovision)");
  else for (const x of personen.filter((y) => y.aktiv && !y.konflikt)) if (!ist.opencloud.map(lc).includes(lc(x.sam))) hinweise.push(`OpenCloud: ${x.sam} noch ohne Konto (entsteht beim ersten Login)`);

  schritte.sort((a, b) => ORDNUNG[a.art] - ORDNUNG[b.art]);
  return { schritte, konflikte, hinweise, personen, rollen };
}

/** Nur Schritte, die einen Benutzer (GUID) und seine Adressen betreffen – für den Sofort-Abgleich nach einer Änderung. */
export function filterPlan(plan: Plan, guid: string, state?: LifecycleState): Plan {
  const p = plan.personen.find((x) => x.guid === guid);
  const keys = new Set([guid, ...(p?.adresse ? [p.adresse] : []), ...(p?.alt ? [p.alt] : []), ...(state?.persons[guid] ? [lc(state.persons[guid].mail)] : [])]);
  const hit = (s: Step) => s.betrifft.some((b) => keys.has(lc(b)) || keys.has(b));
  const wer = new Set([p?.sam].filter(Boolean));
  return {
    ...plan,
    schritte: plan.schritte.filter(hit),
    konflikte: plan.konflikte.filter((k) => (k.adresse && keys.has(k.adresse)) || k.wer.split(", ").some((w) => wer.has(w))),
  };
}

// ---------------------------------------------------------------- Ausgabe (greppbar)

const q = (v: unknown) => {
  const s = Array.isArray(v) ? v.join(",") : v === null || v === undefined ? "-" : String(v);
  return /[\s"=]/.test(s) || s === "" ? JSON.stringify(s) : s;
};

/** Eine Zeile je Schritt: art=… key=value …; Werte mit Leerzeichen in Anführungszeichen. */
export function formatStep(s: Step): string {
  const { art, betrifft: _b, grund, ...rest } = s as Step & Record<string, unknown>;
  void _b;
  const kv = Object.entries(rest).map(([k, v]) => `${k}=${q(v)}`);
  return [`art=${art}`, ...kv, `grund=${q(grund)}`].join(" ");
}

export function formatPlan(plan: Plan, prefix = "lebenszyklus"): string[] {
  const out = plan.schritte.map((s) => `${prefix} plan ${formatStep(s)}`);
  for (const k of plan.konflikte) out.push(`${prefix} konflikt wer=${q(k.wer)} adresse=${q(k.adresse)} grund=${q(k.grund)}`);
  for (const h of plan.hinweise) out.push(`${prefix} hinweis ${q(h)}`);
  out.push(`${prefix} plan-summe schritte=${plan.schritte.length} konflikte=${plan.konflikte.length} hinweise=${plan.hinweise.length}`);
  return out;
}

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { MemoryKv, setKvStore } from "../lib/store.js";
import { FakeAcl, FakeDirectory, FakeMailcow } from "../lifecycle/fake.js";
import { DEFAULT_EXCLUDE, FP_RIGHTS, type Step } from "../lifecycle/model.js";
import { computePlan, formatPlan } from "../lifecycle/plan.js";
import { importCodexZuordnung, loadState, runLifecycle, type LifecycleDeps } from "../lifecycle/reconcile.js";
import { aclFromSnapshot, tempAppPasswords, TEMP_APP_PASSWORD } from "../lifecycle/imapacl.js";

const cfg = { domain: "wolke.example", excludePrefixes: DEFAULT_EXCLUDE, rights: FP_RIGHTS };
const G = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function world(opts: { writer?: boolean } = {}) {
  const ad = new FakeDirectory();
  const mc = new FakeMailcow();
  const acl = new FakeAcl();
  const lines: string[] = [];
  const deps: LifecycleDeps = { directory: ad, writer: opts.writer === false ? undefined : ad, mailcow: mc, acl, log: (l) => lines.push(l) };
  const run = (trocken = false, nur?: string) => runLifecycle(deps, { trocken, nur, plan: cfg, quotaMiB: 1024, aclPruefStunden: 24 });
  return { ad, mc, acl, lines, deps, run };
}
const label = (s: Step) => `${s.art} ${s.art === "ad.mail" ? s.nach : "adresse" in s ? s.adresse : "neu" in s ? `${s.alt}->${s.neu}` : "postfach" in s ? s.postfach + ("ordner" in s ? `/${s.ordner}/${s.wer}` : "") : ""}`.trim();
const labels = (r: { plan: { schritte: Step[] } }) => r.plan.schritte.map(label);

beforeEach(() => setKvStore(new MemoryKv()));

test("Eintritt: persönliches Postfach (keycloak), mail im AD nach Regel, Zuordnung gemerkt; zweiter Lauf ändert nichts", async () => {
  const w = world();
  const u = w.ad.addUser({ guid: G(1), sam: "muellerj", givenName: "Jürgen", sn: "Müller", displayName: "Jürgen Müller" });
  const r = await w.run();
  assert.deepEqual(labels(r), ["ad.mail juergen.mueller@wolke.example", "postfach.anlegen juergen.mueller@wolke.example"]);
  assert.deepEqual(r.ergebnisse.map((e) => e.ergebnis), ["ok", "ok"]);
  const box = w.mc.boxes.get("juergen.mueller@wolke.example")!;
  assert.equal(box.authsource, "keycloak");
  assert.equal(box.name, "Jürgen Müller");
  assert.ok(box.tags.includes("Graph-verwaltet"));
  assert.equal(u.mail, "juergen.mueller@wolke.example");
  const st = await loadState();
  assert.equal(st.persons[G(1)].mail, "juergen.mueller@wolke.example");
  assert.ok(w.lines.some((l) => /^lebenszyklus schritt art=postfach\.anlegen guid=\S+ adresse=juergen\.mueller@wolke\.example .*ergebnis=ok$/.test(l)));
  const r2 = await w.run();
  assert.deepEqual(labels(r2), []);
});

test("Trockenlauf: nur Plan im Protokoll, nichts geschrieben", async () => {
  const w = world();
  w.ad.addUser({ guid: G(1), sam: "bergf", givenName: "Fenja", sn: "Berg", mail: "fenja.berg@wolke.example" });
  const r = await w.run(true);
  assert.equal(r.trocken, true);
  assert.deepEqual(labels(r), ["postfach.anlegen fenja.berg@wolke.example"]);
  assert.deepEqual(w.mc.calls, []);
  assert.deepEqual(w.ad.calls, ["snapshot"]);
  assert.ok(w.lines.includes("lebenszyklus trocken plan-summe schritte=1 konflikte=0 hinweise=1"));
  assert.deepEqual((await loadState()).persons, {});
});

test("heutiger Bestand: Codex-Zuordnung übernommen, Funktionspostfächer mit ACL nur auf Trash → ACL auf alle Ordner", async () => {
  const w = world();
  const alex = w.ad.addUser({ guid: "11223344-5566-4788-99aa-bbccddeeff00", sam: "nordmanna", givenName: "Alex", sn: "Nordmann", displayName: "Alex Nordmann", mail: "alex.nordmann@wolke.example" });
  const chris = w.ad.addUser({ guid: "21222324-2526-4728-892a-2b2c2d2e2f30", sam: "cbeispiel", givenName: "Chris", sn: "Beispiel", displayName: "Chris Beispiel", mail: "chris.beispiel@wolke.example" });
  w.ad.addUser({ sam: "test-ad-app", givenName: "AD", sn: "Pruefung" });
  w.ad.addGroup("GG-FP-info", [alex.guid], { mail: "info@wolke.example" });
  w.ad.addGroup("GG-FP-admin", [alex.guid], { mail: "admin@wolke.example" });
  w.ad.addGroup("GG-FP-beispielteam", [chris.guid], { mail: "beispielteam@wolke.example" });
  w.mc.box("alex.nordmann@wolke.example", { name: "Alex Nordmann", senderAcl: ["info@wolke.example", "admin@wolke.example"], tags: ["AD-verwaltet"] });
  w.mc.box("chris.beispiel@wolke.example", { name: "Chris Beispiel", senderAcl: ["beispielteam@wolke.example"] });
  for (const a of ["info", "admin", "beispielteam"]) w.mc.box(`${a}@wolke.example`, { authsource: "mailcow", name: a });
  w.mc.box("graph-test@wolke.example", { authsource: "mailcow" });
  w.mc.aliasMap.set("cbeispiel@wolke.example", { address: "cbeispiel@wolke.example", goto: ["beispielteam@wolke.example"], active: true });
  const lrsw = "create expunge insert lookup post read write write-deleted write-seen";
  const snap = aclFromSnapshot({
    "info@wolke.example": { INBOX: {}, Trash: { "user=alex.nordmann@wolke.example": lrsw }, Sent: {} },
    "admin@wolke.example": { INBOX: {}, Trash: { "user=alex.nordmann@wolke.example": lrsw } },
    "beispielteam@wolke.example": { INBOX: { "user=chris.beispiel@wolke.example": lrsw } },
  });
  w.deps.aclSnapshot = snap;
  await importCodexZuordnung({
    "21222324-2526-4728-892a-2b2c2d2e2f30": { mail: "chris.beispiel@wolke.example", sam: "cbeispiel", dn: chris.dn },
    "11223344-5566-4788-99aa-bbccddeeff00": { mail: "alex.nordmann@wolke.example", sam: "nordmanna", dn: alex.dn },
  });
  const r = await w.run(true);
  assert.deepEqual(r.plan.konflikte, []);
  assert.deepEqual(labels(r), [
    "acl.setzen info@wolke.example/INBOX/alex.nordmann@wolke.example",
    "acl.setzen info@wolke.example/Trash/alex.nordmann@wolke.example",
    "acl.setzen info@wolke.example/Sent/alex.nordmann@wolke.example",
    "acl.setzen admin@wolke.example/INBOX/alex.nordmann@wolke.example",
    "acl.setzen admin@wolke.example/Trash/alex.nordmann@wolke.example",
    "acl.setzen beispielteam@wolke.example/INBOX/chris.beispiel@wolke.example",
  ]);
  const trash = r.plan.schritte[1] as Extract<Step, { art: "acl.setzen" }>;
  assert.equal(trash.vorher, "keilprwts"); // ohne x (Ordner löschen) → Rechte unvollständig
  assert.ok(r.plan.hinweise.some((h) => h.includes("Postfach ohne Zuordnung: graph-test@wolke.example")));
  assert.ok(r.plan.hinweise.some((h) => h.includes("ausgenommen (adm-/svc-/test-): test-ad-app")));
  assert.ok(formatPlan(r.plan).every((l) => l.startsWith("lebenszyklus ")));
});

test("Umbenennung: neue Adresse, alte bleibt als Alias, Zuordnung über objectGUID – kein Stopp", async () => {
  const w = world();
  const u = w.ad.addUser({ guid: G(2), sam: "annab", givenName: "Anna", sn: "Alt", mail: "anna.alt@wolke.example" });
  w.ad.addGroup("GG-FP-info", [u.guid]);
  await w.run();
  assert.ok(w.mc.boxes.has("anna.alt@wolke.example"));
  u.sn = "Neu";
  const r = await w.run();
  assert.deepEqual(labels(r).slice(0, 2), ["ad.mail anna.neu@wolke.example", "postfach.umbenennen anna.alt@wolke.example->anna.neu@wolke.example"]);
  assert.ok(w.mc.calls.includes("rename anna.alt@wolke.example anna.neu@wolke.example alias=true"));
  assert.deepEqual(w.mc.aliasMap.get("anna.alt@wolke.example")?.goto, ["anna.neu@wolke.example"]);
  assert.equal(u.mail, "anna.neu@wolke.example");
  const st = (await loadState()).persons[G(2)];
  assert.deepEqual([st.mail, st.alteAdressen], ["anna.neu@wolke.example", ["anna.alt@wolke.example"]]);
  assert.deepEqual(labels(await w.run()), []);
  // Alias verschwindet von außen → wird wieder angelegt
  w.mc.aliasMap.delete("anna.alt@wolke.example");
  assert.deepEqual(labels(await w.run()), ["alias.anlegen anna.alt@wolke.example"]);
});

test("Austritt (deaktiviert/gelöscht): Postfach gesperrt (active=2), nie gelöscht; Senden-als und ACL entzogen; Wiedereintritt aktiviert", async () => {
  const w = world();
  const u = w.ad.addUser({ guid: G(3), sam: "maxm", givenName: "Max", sn: "Muster" });
  w.ad.addUser({ sam: "bleibt", givenName: "Bleibt", sn: "Da" }); // OU nie leer (Schutz vor Massensperre)
  w.ad.addGroup("GG-FP-info", [u.guid]);
  await w.run();
  assert.deepEqual(w.mc.boxes.get("max.muster@wolke.example")!.senderAcl, ["info@wolke.example"]);
  assert.equal(w.acl.data["info@wolke.example"].INBOX["max.muster@wolke.example"], FP_RIGHTS);

  u.enabled = false;
  const r = await w.run();
  assert.deepEqual(labels(r), [
    "senden-als.setzen max.muster@wolke.example",
    "acl.entfernen info@wolke.example/INBOX/max.muster@wolke.example",
    "acl.entfernen info@wolke.example/Sent/max.muster@wolke.example",
    "acl.entfernen info@wolke.example/Trash/max.muster@wolke.example",
    "postfach.sperren max.muster@wolke.example",
  ]);
  const box = w.mc.boxes.get("max.muster@wolke.example")!;
  assert.equal(box.active, 2);
  assert.deepEqual(box.senderAcl, []);
  assert.ok(!w.mc.calls.some((c) => /delete/i.test(c)));
  assert.equal((await loadState()).persons[G(3)].gesperrt, true);
  assert.deepEqual(labels(await w.run()), []);

  u.enabled = true;
  assert.deepEqual(labels(await w.run()), [
    "postfach.aktivieren max.muster@wolke.example",
    "senden-als.setzen max.muster@wolke.example",
    "acl.setzen info@wolke.example/INBOX/max.muster@wolke.example",
    "acl.setzen info@wolke.example/Sent/max.muster@wolke.example",
    "acl.setzen info@wolke.example/Trash/max.muster@wolke.example",
  ]);
  assert.equal(w.mc.boxes.get("max.muster@wolke.example")!.active, 1);

  // aus dem AD gelöscht
  await w.ad.deleteUser(u.dn);
  const r3 = await w.run();
  assert.ok(labels(r3).includes("postfach.sperren max.muster@wolke.example"));
  assert.match((r3.plan.schritte.find((s) => s.art === "postfach.sperren")!).grund, /nicht mehr in der Benutzer-OU/);
  assert.ok(w.mc.boxes.has("max.muster@wolke.example"));
});

test("Rollenwechsel: Mitglied rein = Zugriff auf alle Ordner + Senden als; raus = beides weg", async () => {
  const w = world();
  const a = w.ad.addUser({ guid: G(4), sam: "evaa", givenName: "Eva", sn: "Adam" });
  const g = w.ad.addGroup("GG-FP-info", []);
  w.mc.box("info@wolke.example", { authsource: "mailcow" });
  w.acl.folders("info@wolke.example", "INBOX", "Sent", "Archiv/2026");
  await w.run();
  await w.ad.addMember(g.dn, a.dn);
  const r = await w.run();
  assert.deepEqual(labels(r), [
    "senden-als.setzen eva.adam@wolke.example",
    "acl.setzen info@wolke.example/INBOX/eva.adam@wolke.example",
    "acl.setzen info@wolke.example/Sent/eva.adam@wolke.example",
    "acl.setzen info@wolke.example/Archiv/2026/eva.adam@wolke.example",
  ]);
  assert.equal(w.acl.data["info@wolke.example"]["Archiv/2026"]["eva.adam@wolke.example"], FP_RIGHTS);
  // Prüfung frisch und Soll gleich → kein IMAP-Zugriff im nächsten Lauf
  const opened = w.acl.opened.length;
  assert.deepEqual(labels(await w.run()), []);
  assert.equal(w.acl.opened.length, opened);

  await w.ad.removeMember(g.dn, a.dn);
  const r2 = await w.run();
  assert.deepEqual(labels(r2)[0], "senden-als.setzen eva.adam@wolke.example");
  assert.equal(labels(r2).filter((l) => l.startsWith("acl.entfernen")).length, 3);
  assert.deepEqual(w.mc.boxes.get("eva.adam@wolke.example")!.senderAcl, []);
  assert.deepEqual(w.acl.data["info@wolke.example"].INBOX, {});
});

test("Funktionspostfach neu: Rolle ohne Postfach → authsource mailcow mit Zufallspasswort, ACL für Zuständige; fremde Senden-als-Einträge bleiben", async () => {
  const w = world();
  const a = w.ad.addUser({ guid: G(5), sam: "tomt", givenName: "Tom", sn: "Tal" });
  w.mc.box("tom.tal@wolke.example", { name: "Tom Tal", senderAcl: ["@wolke.example"], tags: ["AD-verwaltet"] });
  w.ad.addGroup("GG-FP-buchhaltung", [a.guid]);
  const r = await w.run();
  assert.deepEqual(labels(r), ["zuordnung.uebernehmen tom.tal@wolke.example", "ad.mail tom.tal@wolke.example", "fp.anlegen buchhaltung@wolke.example", "senden-als.setzen tom.tal@wolke.example", "acl.abgleichen buchhaltung@wolke.example"]);
  const fp = w.mc.boxes.get("buchhaltung@wolke.example")!;
  assert.equal(fp.authsource, "mailcow");
  assert.ok(fp.password && fp.password.length >= 32);
  assert.ok(fp.tags.includes("Funktionspostfach"));
  assert.deepEqual(w.mc.boxes.get("tom.tal@wolke.example")!.senderAcl, ["@wolke.example", "buchhaltung@wolke.example"]);
  assert.equal(w.acl.data["buchhaltung@wolke.example"].Sent["tom.tal@wolke.example"], FP_RIGHTS);
  assert.ok(w.lines.some((l) => /^lebenszyklus acl postfach=buchhaltung@wolke\.example ordner="INBOX" wer=tom\.tal@wolke\.example aktion=setzen/.test(l)));
});

test("Funktionspostfach mit authsource keycloak wird auf mailcow umgestellt; Gruppen-mail ≠ Name → Konflikt", async () => {
  const w = world();
  w.ad.addUser({ sam: "x", givenName: "X", sn: "Y" });
  w.ad.addGroup("GG-FP-info", []);
  w.ad.addGroup("GG-FP-shop", [], { mail: "laden@wolke.example" });
  w.mc.box("info@wolke.example", { authsource: "keycloak", active: 0 });
  const r = await w.run(true);
  assert.ok(labels(r).includes("postfach.authsource info@wolke.example"));
  assert.ok(labels(r).includes("postfach.aktivieren info@wolke.example"));
  assert.deepEqual(r.plan.konflikte.map((k) => k.wer), ["GG-FP-shop"]);
});

test("Kollision: Max Müller und Max Mueller → gemeldet, keiner bekommt ein Postfach, die anderen schon", async () => {
  const w = world();
  w.ad.addUser({ sam: "mm1", givenName: "Max", sn: "Müller" });
  w.ad.addUser({ sam: "mm2", givenName: "Max", sn: "Mueller" });
  w.ad.addUser({ sam: "ok", givenName: "Ida", sn: "Ok" });
  const r = await w.run();
  assert.equal(r.plan.konflikte.length, 1);
  assert.match(r.plan.konflikte[0].grund, /Namenskollision: max\.mueller@wolke\.example .*mm1, mm2/);
  assert.deepEqual([...w.mc.boxes.keys()], ["ida.ok@wolke.example"]);
  assert.ok(!w.mc.boxes.has("max.mueller2@wolke.example"));
});

test("Adresse belegt: Funktionspostfach, fremdes Postfach oder Alias → Konflikt; passendes AD-mail → Übernahme", async () => {
  const w = world();
  w.ad.addUser({ sam: "info1", givenName: "Info" });
  w.ad.addGroup("GG-FP-info", []);
  w.mc.box("info@wolke.example", { authsource: "mailcow" });
  w.ad.addUser({ sam: "lisa", givenName: "Lisa", sn: "Lau" });
  w.mc.box("lisa.lau@wolke.example", { authsource: "mailcow" });
  w.ad.addUser({ sam: "kai", givenName: "Kai", sn: "Kurz" });
  w.mc.aliasMap.set("kai.kurz@wolke.example", { address: "kai.kurz@wolke.example", goto: ["info@wolke.example"], active: true });
  w.ad.addUser({ sam: "olaf", givenName: "Olaf", sn: "Ost", mail: "olaf.ost@wolke.example" });
  w.mc.box("olaf.ost@wolke.example", { authsource: "mailcow" });
  const r = await w.run(true);
  const k = Object.fromEntries(r.plan.konflikte.map((x) => [x.wer, x.grund]));
  assert.match(k.info1, /Funktionspostfach/);
  assert.match(k.lisa, /fremden Postfach/);
  assert.match(k.kai, /Alias/);
  assert.ok(labels(r).includes("zuordnung.uebernehmen olaf.ost@wolke.example"));
  assert.ok(labels(r).includes("postfach.authsource olaf.ost@wolke.example"));
});

test("Fehler bleibt beim betroffenen Konto: Folgeschritte übersprungen, Zustand nicht gemerkt, andere laufen weiter", async () => {
  const w = world();
  const a = w.ad.addUser({ guid: G(6), sam: "aa", givenName: "Aaron", sn: "Fehl", mail: "aaron.fehl@wolke.example" });
  w.ad.addUser({ guid: G(7), sam: "bb", givenName: "Bea", sn: "Gut", mail: "bea.gut@wolke.example" });
  w.ad.addGroup("GG-FP-info", [a.guid]);
  w.mc.box("info@wolke.example", { authsource: "mailcow" });
  w.mc.failOn = (c) => c.startsWith("create aaron");
  const r = await w.run();
  const by = Object.fromEntries(r.ergebnisse.map((e) => [label(e.schritt), e.ergebnis]));
  assert.equal(by["postfach.anlegen aaron.fehl@wolke.example"], "fehler");
  assert.equal(by["senden-als.setzen aaron.fehl@wolke.example"], "uebersprungen");
  assert.equal(by["postfach.anlegen bea.gut@wolke.example"], "ok");
  const st = await loadState();
  assert.equal(st.persons[G(6)], undefined);
  assert.ok(st.persons[G(7)]);
  assert.ok(w.lines.some((l) => /lebenszyklus lauf-ende .*fehler=1/.test(l)));
});

test("ohne AD-Schreibzugang: ad.mail übersprungen, Postfach trotzdem angelegt", async () => {
  const w = world({ writer: false });
  w.ad.addUser({ sam: "nn", givenName: "Nina", sn: "Nord" });
  const r = await w.run();
  assert.deepEqual(r.ergebnisse.map((e) => `${e.schritt.art}:${e.ergebnis}`), ["ad.mail:uebersprungen", "postfach.anlegen:ok"]);
});

test("Sofort-Abgleich für einen Benutzer (nur=GUID) lässt andere Konten aus", async () => {
  const w = world();
  w.ad.addUser({ guid: G(8), sam: "p1", givenName: "Paul", sn: "Eins", mail: "paul.eins@wolke.example" });
  w.ad.addUser({ guid: G(9), sam: "p2", givenName: "Paula", sn: "Zwei", mail: "paula.zwei@wolke.example" });
  const r = await w.run(false, G(9));
  assert.deepEqual(labels(r), ["postfach.anlegen paula.zwei@wolke.example"]);
  assert.deepEqual(Object.keys((await loadState()).persons), [G(9)]);
});

test("Schutz: leere Benutzer-OU bricht ab (keine Massensperre); ausgenommene Konten bekommen nichts", async () => {
  const w = world();
  await assert.rejects(w.run(), /Benutzer-OU unerwartet leer/);
  w.ad.addUser({ sam: "adm-alex", givenName: "Alex", sn: "Admin" });
  w.ad.addUser({ sam: "svc-mailcow-ad" });
  w.ad.addUser({ sam: "test-infra-1", givenName: "Eigene", sn: "Probe" });
  const r = await w.run();
  assert.deepEqual(labels(r), []);
});

test("Rolle im AD gelöscht: Funktionspostfach bleibt, Zugriffe werden entzogen", async () => {
  const w = world();
  const a = w.ad.addUser({ sam: "zz", givenName: "Zoe", sn: "Zett" });
  const g = w.ad.addGroup("GG-FP-shop", [a.guid]);
  await w.run();
  assert.equal(w.acl.data["shop@wolke.example"].INBOX["zoe.zett@wolke.example"], FP_RIGHTS);
  w.ad.groups.delete(g.guid);
  const r = await w.run();
  assert.ok(r.plan.hinweise.some((h) => /Rolle GG-FP-shop gibt es im AD nicht mehr/.test(h)));
  assert.deepEqual(w.mc.boxes.get("zoe.zett@wolke.example")!.senderAcl, []);
  assert.deepEqual(w.acl.data["shop@wolke.example"].INBOX, {});
  assert.ok(w.mc.boxes.has("shop@wolke.example"));
});

test("IMAP-Zugang als Eigentümer: vorübergehendes App-Passwort (nur IMAP) wird danach gelöscht", async () => {
  const mc = new FakeMailcow();
  mc.box("info@wolke.example", { authsource: "mailcow" });
  mc.apps.push({ id: 99, mailbox: "info@wolke.example", name: `${TEMP_APP_PASSWORD} alt`, pass: "x" });
  mc.apps.push({ id: 98, mailbox: "info@wolke.example", name: "Thunderbird", pass: "y" });
  const cred = await tempAppPasswords(mc)("info@wolke.example");
  assert.equal(cred.user, "info@wolke.example");
  assert.ok(cred.pass.length >= 32);
  assert.equal(mc.apps.length, 3);
  await cred.release();
  assert.deepEqual(mc.apps.map((a) => a.name), ["Thunderbird"]);
});

test("computePlan ist rein: gleiche Eingabe, gleicher Plan; Reihenfolge der Schritte fest", () => {
  const ad = { persons: [{ guid: G(1), dn: "CN=a", sam: "a", givenName: "A", sn: "B", enabled: true, expired: false }], roles: [{ guid: G(2), dn: "CN=GG-FP-x", cn: "GG-FP-x", localPart: "x", members: [G(1)] }] };
  const ist = { mailboxes: [], aliases: [], acl: {} };
  const st = { persons: {}, roles: {} };
  const p1 = computePlan(ad, ist, st, cfg);
  assert.deepEqual(computePlan(ad, ist, st, cfg), p1);
  assert.deepEqual(p1.schritte.map((s) => s.art), ["ad.mail", "postfach.anlegen", "fp.anlegen", "senden-als.setzen", "acl.abgleichen"]);
});

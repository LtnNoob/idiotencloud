import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.PUBLIC_URL = "https://graph.test";
const { buildApp } = await import("../app.js");
const { installFakes, testCaller } = await import("../files/testing.js");
const { setAuthenticator } = await import("../files/runtime.js");
const { MemoryKv, setKvStore, kv } = await import("../lib/store.js");
const { FakeAcl, FakeDirectory, FakeMailcow } = await import("../lifecycle/fake.js");
const { createRuntime, lifecycleSettled, setLifecycleRuntime } = await import("../lifecycle/runtime.js");
const { readSettings } = await import("../lifecycle/settings.js");
type FakeHttp = import("../files/testing.js").FakeHttp;

let app: Awaited<ReturnType<typeof buildApp>>;
let f: FakeHttp;
let ad: InstanceType<typeof FakeDirectory>;
let mc: InstanceType<typeof FakeMailcow>;
let acl: InstanceType<typeof FakeAcl>;
let lines: string[];
let triggers: (string | undefined)[];

before(async () => {
  app = await buildApp();
});
after(async () => {
  setLifecycleRuntime(undefined);
  await app.close();
});

const admin = { ...testCaller, groups: ["/GR-Benutzer-Admins"] };
beforeEach(() => {
  f = installFakes();
  setAuthenticator(async () => admin);
  setKvStore(new MemoryKv());
  ad = new FakeDirectory();
  mc = new FakeMailcow();
  acl = new FakeAcl();
  lines = [];
  triggers = [];
  const settings = readSettings({ LDAP_BIND_DN: "CN=lesen", LDAP_BIND_PASSWORD: "x", LIFECYCLE_MODE: "scharf", GRAPH_ADMIN_GROUPS: "GR-Benutzer-Admins" });
  const rt = createRuntime(settings, { directory: ad, writer: ad, mailcow: mc, acl, log: (l) => lines.push(l) }, ad);
  const trigger = rt.trigger;
  rt.trigger = (nur?: string) => {
    triggers.push(nur);
    return trigger(nur);
  };
  setLifecycleRuntime(rt);
});
// Hintergrund-Abgleich nie in den nächsten Test laufen lassen (gemeinsamer KvStore)
afterEach(async () => {
  await lifecycleSettled();
});

const newUser = (x: Record<string, unknown> = {}) => ({
  accountEnabled: true,
  displayName: "Jürgen Groß",
  givenName: "Jürgen",
  surname: "Groß",
  mailNickname: "grossj",
  userPrincipalName: "grossj@wolke.int",
  passwordProfile: { password: "Sehr-geheim-2026!" },
  ...x,
});
const err = (r: { json(): { error: { code: string; message: string } } }) => r.json().error;

test("POST /users: Konto im AD (deaktiviert angelegt → Kennwort → aktiv), mail nach Namensregel, 201; Postfach folgt sofort", async () => {
  const r = await app.inject({ method: "POST", url: "/v1.0/users", payload: newUser({ jobTitle: "Koch", businessPhones: ["+49 30 1"] }) });
  assert.equal(r.statusCode, 201);
  const b = r.json();
  const u = (await ad.findUser({ sam: "grossj" }))! as Awaited<ReturnType<typeof ad.findUser>> & { password?: string; mustChange?: boolean };
  assert.equal(b["@odata.context"], "$metadata#users/$entity");
  assert.equal(b.id, u!.guid); // Keycloak kennt das Konto noch nicht → objectGUID
  assert.equal(b.mail, "juergen.gross@wolke.example");
  assert.equal(b.accountEnabled, true);
  assert.equal(b.onPremisesSamAccountName, "grossj");
  assert.deepEqual(b.businessPhones, ["+49 30 1"]);
  assert.equal(u!.upn, "grossj@wolke.int");
  assert.equal(u!.title, "Koch");
  assert.equal(u!.password, "Sehr-geheim-2026!");
  assert.equal(u!.mustChange, true); // Entra-Standard forceChangePasswordNextSignIn=true
  await lifecycleSettled();
  assert.deepEqual(triggers, [u!.guid]);
  assert.equal(mc.boxes.get("juergen.gross@wolke.example")?.authsource, "keycloak");
  assert.ok(lines.some((l) => /lebenszyklus schritt art=postfach\.anlegen .*juergen\.gross@wolke\.example.*ergebnis=ok/.test(l)));
});

test("POST /users: id aus Keycloak, sobald Keycloak das AD-Konto kennt", async () => {
  f.on("GET", /\/admin\/realms\/idiotencloud\/users/, (c) => {
    const q = new URL(c.url).searchParams;
    return { body: q.get("username") === "grossj" ? [{ id: "kc-1111", username: "grossj", email: "juergen.gross@wolke.example", firstName: "Jürgen", lastName: "Groß", enabled: true }] : [] };
  });
  const r = await app.inject({ method: "POST", url: "/v1.0/users", payload: newUser() });
  assert.equal(r.statusCode, 201);
  assert.equal(r.json().id, "kc-1111");
  assert.equal(r.json().userPrincipalName, "juergen.gross@wolke.example");
});

test("POST /users: Prüfungen wie Entra (Pflichtfelder, UPN-Domäne, Kennwortrichtlinie, Dubletten, unbekannte Eigenschaft)", async () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [newUser({ passwordProfile: undefined }), /passwordProfile/],
    [newUser({ accountEnabled: "ja" }), /accountEnabled/],
    [newUser({ mailNickname: "viel-zu-langer-name-fuer-sam" }), /mailNickname/],
    [newUser({ userPrincipalName: "grossj@fremd.example" }), /domain portion.*wolke\.int/],
    [newUser({ passwordProfile: { password: "kurz" } }), /password complexity/],
    [newUser({ givenName: undefined, surname: undefined }), /naming rule/],
    [newUser({ mail: "jg@wolke.example" }), /juergen\.gross@wolke\.example/],
    [newUser({ hireDate: "2026-01-01" }), /hireDate/],
  ];
  for (const [payload, msg] of cases) {
    const r = await app.inject({ method: "POST", url: "/v1.0/users", payload });
    assert.equal(r.statusCode, 400, JSON.stringify(payload));
    assert.equal(err(r).code, "Request_BadRequest");
    assert.match(err(r).message, msg);
  }
  assert.equal(ad.users.size, 0); // Kennwort abgelehnt → zurückgerollt bzw. gar nicht angelegt
  ad.addUser({ sam: "grossj", givenName: "Anderer", sn: "Name" });
  const dup = await app.inject({ method: "POST", url: "/v1.0/users", payload: newUser() });
  assert.equal(dup.statusCode, 400);
  assert.match(err(dup).message, /already exist/);
});

test("POST /users: Namenskollision wird gemeldet, nie durchnummeriert", async () => {
  ad.addUser({ sam: "mueller1", givenName: "Max", sn: "Müller" });
  const r = await app.inject({ method: "POST", url: "/v1.0/users", payload: newUser({ givenName: "Max", surname: "Mueller", mailNickname: "mueller2", userPrincipalName: "mueller2@wolke.int" }) });
  assert.equal(r.statusCode, 400);
  assert.match(err(r).message, /max\.mueller@wolke\.example.*mueller1.*never numbered/);
  assert.equal(ad.users.size, 1);
});

test("Rechte: ohne Admin-Gruppe 403; Anwendung mit User.ReadWrite.All darf; ohne AD-Schreibzugang 501", async () => {
  setAuthenticator(async () => testCaller);
  const r = await app.inject({ method: "POST", url: "/v1.0/users", payload: newUser() });
  assert.equal(r.statusCode, 403);
  assert.equal(err(r).code, "Authorization_RequestDenied");
  assert.deepEqual(ad.calls, []);
  setAuthenticator(async () => ({ ...testCaller, app: { clientId: "hr", roles: ["User.ReadWrite.All"] } }) as typeof testCaller);
  assert.equal((await app.inject({ method: "POST", url: "/v1.0/users", payload: newUser() })).statusCode, 201);
  setAuthenticator(async () => ({ ...testCaller, app: { clientId: "hr", roles: ["User.Read.All"] } }) as typeof testCaller);
  assert.equal((await app.inject({ method: "DELETE", url: "/v1.0/users/grossj" })).statusCode, 403);
  // Rechte gehen vor: erst eine App, die schreiben darf, sieht das fehlende AD-Schreibkonto (501)
  setAuthenticator(async () => ({ ...testCaller, app: { clientId: "hr", roles: ["User.ReadWrite.All"] } }) as typeof testCaller);
  setLifecycleRuntime(undefined);
  const n = await app.inject({ method: "POST", url: "/v1.0/users", payload: newUser() });
  assert.equal(n.statusCode, 501);
  assert.equal(err(n).code, "notImplemented");
  await lifecycleSettled();
});

test("PATCH /users/{id}: Nachname geändert → mail im AD neu, Postfach umbenannt (alte Adresse als Alias), 204", async () => {
  const u = ad.addUser({ sam: "annab", givenName: "Anna", sn: "Alt", displayName: "Anna Alt", mail: "anna.alt@wolke.example" });
  mc.box("anna.alt@wolke.example", { name: "Anna Alt", tags: ["Graph-verwaltet"] });
  await kv().put("lebenszyklus", `person:${u.guid}`, { guid: u.guid, sam: "annab", dn: u.dn, mail: "anna.alt@wolke.example", alteAdressen: [], seit: "x" });
  const r = await app.inject({ method: "PATCH", url: `/v1.0/users/${u.guid}`, payload: { surname: "Neu", displayName: "Anna Neu", department: "Küche" } });
  assert.equal(r.statusCode, 204);
  assert.equal(u.sn, "Neu");
  assert.equal(u.mail, "anna.neu@wolke.example");
  assert.equal(u.department, "Küche");
  await lifecycleSettled();
  assert.ok(mc.calls.includes("rename anna.alt@wolke.example anna.neu@wolke.example alias=true"));
  assert.deepEqual(mc.aliasMap.get("anna.alt@wolke.example")?.goto, ["anna.neu@wolke.example"]);
});

test("PATCH accountEnabled=false → AD deaktiviert, Postfach gesperrt (nicht gelöscht); Auflösung per UPN und Keycloak-ID", async () => {
  const u = ad.addUser({ sam: "maxm", upn: "maxm@wolke.int", givenName: "Max", sn: "Muster", displayName: "Max Muster", mail: "max.muster@wolke.example" });
  mc.box("max.muster@wolke.example", { name: "Max Muster" });
  await kv().put("lebenszyklus", `person:${u.guid}`, { guid: u.guid, sam: "maxm", dn: u.dn, mail: "max.muster@wolke.example", alteAdressen: [], seit: "x" });
  const r = await app.inject({ method: "PATCH", url: "/v1.0/users/maxm@wolke.int", payload: { accountEnabled: false } });
  assert.equal(r.statusCode, 204);
  assert.equal(u.enabled, false);
  await lifecycleSettled();
  assert.equal(mc.boxes.get("max.muster@wolke.example")?.active, 2);
  // Keycloak-ID → Attribut LDAP_ID → objectGUID
  const kcId = "dddddddd-0000-4000-8000-000000000042";
  f.on("GET", new RegExp(`/admin/realms/idiotencloud/users/${kcId}$`), { body: { id: kcId, username: "maxm", attributes: { LDAP_ID: [u.guid] } } });
  const r2 = await app.inject({ method: "PATCH", url: `/v1.0/users/${kcId}`, payload: { accountEnabled: true } });
  assert.equal(r2.statusCode, 204);
  assert.equal(u.enabled, true);
  await lifecycleSettled();
  assert.equal(mc.boxes.get("max.muster@wolke.example")?.active, 1);
});

test("Sperren und Löschen beenden sofort alle Anmeldungen der Person (Tokens, Upload-Adressen); Aktivieren nicht", async () => {
  const sessions = await import("../lib/sessions.js");
  const beendet: string[] = [];
  sessions.setUserSessions({ markEndedUser: async (id: string, anlass: string) => { beendet.push(`${id} ${anlass}`); } } as unknown as InstanceType<typeof sessions.UserSessions>);
  try {
    const u = ad.addUser({ sam: "petrap", upn: "petrap@wolke.int", givenName: "Petra", sn: "Probe", mail: "petra.probe@wolke.example" });
    const kcId = "dddddddd-0000-4000-8000-000000000077";
    f.on("GET", /\/admin\/realms\/idiotencloud\/users\?.*username=petrap/, { body: [{ id: kcId, username: "petrap" }] });
    assert.equal((await app.inject({ method: "PATCH", url: `/v1.0/users/${u.guid}`, payload: { jobTitle: "x" } })).statusCode, 204);
    assert.deepEqual(beendet, [], "eine gewöhnliche Änderung meldet niemanden ab");
    assert.equal((await app.inject({ method: "PATCH", url: `/v1.0/users/${u.guid}`, payload: { accountEnabled: false } })).statusCode, 204);
    assert.deepEqual(beendet, [`${kcId} konto gesperrt`]);
    assert.equal((await app.inject({ method: "PATCH", url: `/v1.0/users/${u.guid}`, payload: { accountEnabled: true } })).statusCode, 204);
    assert.equal(beendet.length, 1);
    assert.equal((await app.inject({ method: "DELETE", url: `/v1.0/users/${u.guid}` })).statusCode, 204);
    assert.deepEqual(beendet, [`${kcId} konto gesperrt`, `${kcId} konto gelöscht`]);
    // kennt Keycloak das Konto nicht, bleibt die Sperre im AD trotzdem bestehen
    const v = ad.addUser({ sam: "ohnekc", givenName: "Otto", sn: "Ohne", mail: "otto.ohne@wolke.example" });
    assert.equal((await app.inject({ method: "PATCH", url: `/v1.0/users/${v.guid}`, payload: { accountEnabled: false } })).statusCode, 204);
    assert.equal(v.enabled, false);
    assert.equal(beendet.length, 2);
    await lifecycleSettled();
  } finally {
    sessions.setUserSessions(undefined);
  }
});

test("PATCH: schreibgeschützt/unbekannt 400, Konto außerhalb der Benutzer-OU 403, unbekannt 404, schwaches Kennwort 400", async () => {
  const u = ad.addUser({ sam: "evaa", givenName: "Eva", sn: "Adam", mail: "eva.adam@wolke.example" });
  const adm = ad.addUser({ sam: "adm-eva", dn: "CN=adm-eva,OU=Admins,OU=Firma,DC=wolke,DC=int", givenName: "Eva", sn: "Admin" });
  const ro = await app.inject({ method: "PATCH", url: `/v1.0/users/${u.guid}`, payload: { id: "x" } });
  assert.equal(ro.statusCode, 400);
  assert.match(err(ro).message, /read-only/);
  assert.equal((await app.inject({ method: "PATCH", url: `/v1.0/users/${u.guid}`, payload: { mailNickname: "neu" } })).statusCode, 400);
  const out = await app.inject({ method: "PATCH", url: `/v1.0/users/${adm.guid}`, payload: { jobTitle: "x" } });
  assert.equal(out.statusCode, 403);
  const nf = await app.inject({ method: "PATCH", url: "/v1.0/users/niemand@wolke.example", payload: { jobTitle: "x" } });
  assert.equal(nf.statusCode, 404);
  assert.equal(err(nf).code, "Request_ResourceNotFound");
  const pw = await app.inject({ method: "PATCH", url: `/v1.0/users/${u.guid}`, payload: { passwordProfile: { password: "kurz", forceChangePasswordNextSignIn: false } } });
  assert.equal(pw.statusCode, 400);
  assert.match(err(pw).message, /password complexity/);
  const ok = await app.inject({ method: "PATCH", url: `/v1.0/users/${u.guid}`, payload: { passwordProfile: { password: "Lang-genug-2026", forceChangePasswordNextSignIn: false }, jobTitle: null } });
  assert.equal(ok.statusCode, 204);
  assert.equal((u as typeof u & { mustChange?: boolean }).mustChange, false);
  await lifecycleSettled();
});

test("Geschütztes Konto (adminCount) in der Benutzer-OU: kein Kennwort-Reset, kein Ändern, kein Sperren, kein Löschen (403)", async () => {
  const chef = ad.addUser({ sam: "chefin", givenName: "Carla", sn: "Chef", mail: "carla.chef@wolke.example", adminCount: 1 });
  const vorher = { ...chef };
  for (const payload of [
    { passwordProfile: { password: "Uebernahme-2026!", forceChangePasswordNextSignIn: false } },
    { jobTitle: "x" },
    { accountEnabled: false },
  ]) {
    const r = await app.inject({ method: "PATCH", url: `/v1.0/users/${chef.guid}`, payload });
    assert.equal(r.statusCode, 403, JSON.stringify(payload));
    assert.equal(err(r).code, "Authorization_RequestDenied");
    assert.match(err(r).message, /adminCount/);
  }
  assert.equal((await app.inject({ method: "DELETE", url: `/v1.0/users/${chef.guid}` })).statusCode, 403);
  assert.deepEqual({ ...ad.users.get(chef.guid) }, vorher);
  // adminCount 0 bzw. nicht gesetzt bleibt änderbar
  const frei = ad.addUser({ sam: "normalo", givenName: "Nora", sn: "Normal", mail: "nora.normal@wolke.example", adminCount: 0 });
  assert.equal((await app.inject({ method: "PATCH", url: `/v1.0/users/${frei.guid}`, payload: { jobTitle: "x" } })).statusCode, 204);
  await lifecycleSettled();
});

test("DELETE /users/{id}: AD-Konto weg, Postfach gesperrt und behalten; zweites Mal 404", async () => {
  const u = ad.addUser({ sam: "zoe", givenName: "Zoe", sn: "Zett", mail: "zoe.zett@wolke.example" });
  mc.box("zoe.zett@wolke.example", { name: "zoe" });
  await kv().put("lebenszyklus", `person:${u.guid}`, { guid: u.guid, sam: "zoe", dn: u.dn, mail: "zoe.zett@wolke.example", alteAdressen: [], seit: "x" });
  ad.addUser({ sam: "bleibt", givenName: "Bleibt", sn: "Da" }); // OU nicht leer
  const r = await app.inject({ method: "DELETE", url: `/v1.0/users/${u.guid}` });
  assert.equal(r.statusCode, 204);
  assert.equal(ad.users.has(u.guid), false);
  await lifecycleSettled();
  assert.equal(mc.boxes.get("zoe.zett@wolke.example")?.active, 2);
  const again = await app.inject({ method: "DELETE", url: `/v1.0/users/${u.guid}` });
  assert.equal(again.statusCode, 404);
});

test("POST /groups: Rolle GR-FP-<lokalteil> → Sicherheitsgruppe mit mail, 201; Funktionspostfach folgt; andere Gruppen 403", async () => {
  ad.addUser({ sam: "x", givenName: "X", sn: "Y" });
  const r = await app.inject({ method: "POST", url: "/v1.0/groups", payload: { displayName: "GR-FP-buchhaltung", mailEnabled: false, mailNickname: "GR-FP-buchhaltung", securityEnabled: true } });
  assert.equal(r.statusCode, 201);
  const b = r.json();
  assert.equal(b.mail, "buchhaltung@wolke.example");
  assert.equal(b.securityEnabled, true);
  assert.deepEqual(b.groupTypes, []);
  assert.equal((await ad.findGroup({ guid: b.id }))?.mail, "buchhaltung@wolke.example");
  await lifecycleSettled();
  assert.deepEqual(triggers, [undefined]);
  assert.equal(mc.boxes.get("buchhaltung@wolke.example")?.authsource, "mailcow");

  const other = await app.inject({ method: "POST", url: "/v1.0/groups", payload: { displayName: "GR-Linux-Admins2", mailEnabled: false, mailNickname: "x", securityEnabled: true } });
  assert.equal(other.statusCode, 403);
  const m365 = await app.inject({ method: "POST", url: "/v1.0/groups", payload: { displayName: "GR-FP-team", mailEnabled: true, mailNickname: "team", securityEnabled: false, groupTypes: ["Unified"] } });
  assert.equal(m365.statusCode, 400);
  const dl = await app.inject({ method: "POST", url: "/v1.0/groups", payload: { displayName: "GR-FP-team", mailEnabled: true, mailNickname: "team", securityEnabled: false } });
  assert.equal(dl.statusCode, 400);
});

test("members/$ref: Mitglied rein → Senden als + ACL; doppelt 400; raus → entzogen; nicht Mitglied 404; Nicht-Rolle 403", async () => {
  const u = ad.addUser({ sam: "evaa", givenName: "Eva", sn: "Adam", mail: "eva.adam@wolke.example" });
  const g = ad.addGroup("GR-FP-info", [], { mail: "info@wolke.example" });
  const basis = ad.addGroup("GR-App-Basis", []);
  mc.box("eva.adam@wolke.example", { name: "eva.adam", tags: ["Graph-verwaltet"] });
  mc.box("info@wolke.example", { authsource: "mailcow" });
  const ref = { "@odata.id": `https://graph.wolke.example/v1.0/directoryObjects/${u.guid}` };
  const r = await app.inject({ method: "POST", url: `/v1.0/groups/${g.guid}/members/$ref`, payload: ref });
  assert.equal(r.statusCode, 204);
  assert.ok(g.member.includes(u.dn));
  await lifecycleSettled();
  assert.deepEqual(triggers, [u.guid]);
  assert.deepEqual(mc.boxes.get("eva.adam@wolke.example")?.senderAcl, ["info@wolke.example"]);
  assert.equal(acl.data["info@wolke.example"].INBOX["eva.adam@wolke.example"], "lrswipkxte");

  const dup = await app.inject({ method: "POST", url: `/v1.0/groups/${g.guid}/members/$ref`, payload: { "@odata.id": `directoryObjects('${u.guid}')` } });
  assert.equal(dup.statusCode, 400);
  assert.match(err(dup).message, /already exist/);
  const bad = await app.inject({ method: "POST", url: `/v1.0/groups/${g.guid}/members/$ref`, payload: {} });
  assert.equal(bad.statusCode, 400);

  const del = await app.inject({ method: "DELETE", url: `/v1.0/groups/${g.guid}/members/${u.guid}/$ref` });
  assert.equal(del.statusCode, 204);
  await lifecycleSettled();
  assert.deepEqual(mc.boxes.get("eva.adam@wolke.example")?.senderAcl, []);
  assert.deepEqual(acl.data["info@wolke.example"].INBOX, {});
  assert.equal((await app.inject({ method: "DELETE", url: `/v1.0/groups/${g.guid}/members/${u.guid}/$ref` })).statusCode, 404);

  const nr = await app.inject({ method: "POST", url: `/v1.0/groups/${basis.guid}/members/$ref`, payload: ref });
  assert.equal(nr.statusCode, 403);
  assert.equal((await app.inject({ method: "POST", url: "/v1.0/groups/eeeeeeee-0000-4000-8000-000000000001/members/$ref", payload: ref })).statusCode, 404);
});

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.PUBLIC_URL = "https://graph.test";
const { buildApp } = await import("../app.js");
const { installFakes, testCaller } = await import("../files/testing.js");
type FakeHttp = import("../files/testing.js").FakeHttp;

const A = "aaaaaaaa-0000-0000-0000-000000000001";
const B = "bbbbbbbb-0000-0000-0000-000000000002";
const C = "cccccccc-0000-0000-0000-000000000003";
const users = [
  { id: A, username: "alex", email: "alex@wolke.example", firstName: "Ferdinand", lastName: "Nordmann", enabled: true, createdTimestamp: Date.UTC(2026, 0, 2) },
  { id: B, username: "fenja", email: "fenja@wolke.example", firstName: "Fenja", lastName: "Berg", enabled: false, createdTimestamp: Date.UTC(2026, 1, 3), attributes: { sAMAccountName: ["fberg"] } },
  { id: C, username: "max", email: "max@wolke.example", firstName: "Max", lastName: "Muster", enabled: true },
  { id: testCaller.id, username: "tester", email: "tester@wolke.example", firstName: "Tim", lastName: "Test" },
];
const groups: Record<string, { id: string; name: string; path: string; parentId?: string; subGroupCount: number; attributes?: Record<string, string[]> }> = {
  G1: { id: "G1", name: "Familie", path: "/Familie", subGroupCount: 1, attributes: { mail: ["familie@wolke.example"] } },
  G2: { id: "G2", name: "Kinder", path: "/Familie/Kinder", parentId: "G1", subGroupCount: 1 },
  G3: { id: "G3", name: "Kleine", path: "/Familie/Kinder/Kleine", parentId: "G2", subGroupCount: 0 },
};
const members: Record<string, string[]> = { G1: [A], G2: [B], G3: [C] };
const userGroups: Record<string, string[]> = { [A]: ["G1"], [B]: ["G2"], [C]: ["G3"], [testCaller.id]: ["G2"] };
const children: Record<string, string[]> = { G1: ["G2"], G2: ["G3"], G3: [] };

let app: Awaited<ReturnType<typeof buildApp>>;
let f: FakeHttp;
before(async () => {
  app = await buildApp();
});
after(async () => {
  await app.close();
});

function keycloak(f: FakeHttp) {
  f.on("GET", /^\/admin\/realms\/idiotencloud\//, (c) => {
    const u = new URL(c.url);
    const p = u.pathname.replace("/admin/realms/idiotencloud", "");
    const q = u.searchParams;
    const slice = <T>(xs: T[]) => xs.slice(Number(q.get("first") ?? 0), Number(q.get("first") ?? 0) + Number(q.get("max") ?? 100));
    let m: RegExpExecArray | null;
    if (p === "/users") {
      let xs = users;
      const s = q.get("search")?.toLowerCase();
      if (s) xs = xs.filter((x) => [x.username, x.email, x.firstName, x.lastName].some((v) => v?.toLowerCase().includes(s)));
      if (q.get("email")) xs = xs.filter((x) => x.email === q.get("email"));
      if (q.get("username")) xs = xs.filter((x) => x.username === q.get("username"));
      return { body: slice(xs) };
    }
    if (p === "/users/count") return { body: users.length };
    if ((m = /^\/users\/([^/]+)\/groups$/.exec(p))) return { body: slice((userGroups[m[1]] ?? []).map((g) => groups[g])) };
    if ((m = /^\/users\/([^/]+)$/.exec(p))) {
      const x = users.find((y) => y.id === m![1]);
      return x ? { body: x } : { status: 404, body: { error: "User not found" } };
    }
    if (p === "/groups") return { body: slice([groups.G1]) };
    if ((m = /^\/groups\/([^/]+)\/children$/.exec(p))) return { body: slice(children[m[1]].map((g) => groups[g])) };
    if ((m = /^\/groups\/([^/]+)\/members$/.exec(p))) return { body: slice(members[m[1]].map((id) => users.find((x) => x.id === id))) };
    if ((m = /^\/groups\/([^/]+)$/.exec(p))) return groups[m[1]] ? { body: groups[m[1]] } : { status: 404, body: {} };
    return { status: 599 };
  });
}

beforeEach(() => {
  f = installFakes();
  keycloak(f);
});

const ids = (b: { value: { id: string }[] }) => b.value.map((x) => x.id);

test("GET /users mit $filter startswith(displayName) -> Keycloak search + lokale Prüfung, Abbildung", async () => {
  const r = await app.inject({ method: "GET", url: "/v1.0/users?$filter=startswith(displayName,'Fe')" });
  assert.equal(r.statusCode, 200);
  const b = r.json();
  assert.deepEqual(ids(b), [A, B]);
  const call = f.calls.find((c) => c.path.endsWith("/users"))!;
  assert.equal(new URL(call.url).searchParams.get("search"), "Fe");
  assert.equal(call.headers.authorization, "Bearer svc-token");
  assert.deepEqual(b.value[1], {
    id: B,
    displayName: "Fenja Berg",
    givenName: "Fenja",
    surname: "Berg",
    mail: "fenja@wolke.example",
    userPrincipalName: "fenja@wolke.example",
    onPremisesSamAccountName: "fberg",
    accountEnabled: false,
    createdDateTime: "2026-02-03T00:00:00.000Z",
    // Profil aus dem AD (hier nicht erreichbar): wie Graph null bzw. leer
    businessPhones: [],
    jobTitle: null,
    department: null,
    officeLocation: null,
    companyName: null,
    mobilePhone: null,
  });
});

test("GET /users mit $filter mail eq und $select", async () => {
  const b = (await app.inject({ method: "GET", url: "/v1.0/users?$filter=mail%20eq%20'MAX@wolke.example'&$select=displayName" })).json();
  assert.deepEqual(b.value, [{ id: C, displayName: "Max Muster" }]);
});

test("GET /users mit $top/$skip -> serverseitig geblättert, nextLink, $count", async () => {
  const b = (await app.inject({ method: "GET", url: "/v1.0/users?$top=2&$count=true" })).json();
  assert.deepEqual(ids(b), [A, B]);
  assert.equal(b["@odata.count"], 4);
  assert.ok(decodeURIComponent(b["@odata.nextLink"]).includes("$skip=2"));
  const call = f.calls.find((c) => c.path.endsWith("/users"))!;
  assert.equal(new URL(call.url).searchParams.get("max"), "3");
});

test("GET /users mit $search \"displayName:Mus\"", async () => {
  const b = (await app.inject({ method: "GET", url: '/v1.0/users?$search=%22displayName:Mus%22' })).json();
  assert.deepEqual(ids(b), [C]);
});

test("GET /users/{id} und /users/{userPrincipalName}; unbekannt -> 404", async () => {
  assert.equal((await app.inject({ method: "GET", url: `/v1.0/users/${A}` })).json().displayName, "Ferdinand Nordmann");
  const r = await app.inject({ method: "GET", url: "/v1.0/users/fenja@wolke.example" });
  assert.equal(r.json().id, B);
  const n = await app.inject({ method: "GET", url: "/v1.0/users/dddddddd-0000-0000-0000-000000000009" });
  assert.equal(n.statusCode, 404);
  assert.equal(n.json().error.code, "Request_ResourceNotFound");
});

test("memberOf: direkte Gruppen als directoryObjects; /me/memberOf nutzt den Aufrufer", async () => {
  const b = (await app.inject({ method: "GET", url: `/v1.0/users/${C}/memberOf` })).json();
  assert.deepEqual(ids(b), ["G3"]);
  assert.equal(b.value[0]["@odata.type"], "#microsoft.graph.group");
  assert.equal(b.value[0].securityEnabled, true);
  assert.deepEqual(b.value[0].groupTypes, []);
  const me = (await app.inject({ method: "GET", url: "/v1.0/me/memberOf" })).json();
  assert.deepEqual(ids(me), ["G2"]);
  const tr = (await app.inject({ method: "GET", url: `/v1.0/users/${C}/transitiveMemberOf` })).json();
  assert.deepEqual(ids(tr).sort(), ["G1", "G2", "G3"]);
});

test("GET /groups: Baum flach, Abbildung mail/mailEnabled, $filter", async () => {
  const b = (await app.inject({ method: "GET", url: "/v1.0/groups" })).json();
  assert.deepEqual(ids(b), ["G1", "G2", "G3"]);
  assert.equal(b.value[0].mail, "familie@wolke.example");
  assert.equal(b.value[0].mailEnabled, true);
  assert.equal(b.value[1].mailEnabled, false);
  const f2 = (await app.inject({ method: "GET", url: "/v1.0/groups?$filter=displayName%20eq%20'Kinder'" })).json();
  assert.deepEqual(ids(f2), ["G2"]);
  assert.equal((await app.inject({ method: "GET", url: "/v1.0/groups/G3" })).json().displayName, "Kleine");
});

test("groups/{id}/members: direkte Benutzer + Untergruppen", async () => {
  const b = (await app.inject({ method: "GET", url: "/v1.0/groups/G1/members" })).json();
  assert.deepEqual(ids(b), [A, "G2"]);
  assert.equal(b.value[0]["@odata.type"], "#microsoft.graph.user");
  assert.equal(b.value[1]["@odata.type"], "#microsoft.graph.group");
});

test("groups/{id}/transitiveMembers: verschachtelt aufgelöst", async () => {
  const b = (await app.inject({ method: "GET", url: "/v1.0/groups/G1/transitiveMembers" })).json();
  assert.deepEqual(ids(b), [A, "G2", B, "G3", C]);
});

test("checkMemberGroups: transitive Mitgliedschaft über Obergruppen", async () => {
  const r = await app.inject({ method: "POST", url: `/v1.0/users/${C}/checkMemberGroups`, payload: { groupIds: ["G1", "GX", "G3"] } });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json().value, ["G1", "G3"]);
  const a = await app.inject({ method: "POST", url: `/v1.0/users/${A}/checkMemberGroups`, payload: { groupIds: ["G2", "G3"] } });
  assert.deepEqual(a.json().value, []);
  const bad = await app.inject({ method: "POST", url: `/v1.0/users/${A}/checkMemberGroups`, payload: {} });
  assert.equal(bad.statusCode, 400);
});

test("schreibende Benutzer-/Gruppen-Endpunkte ohne AD-Schreibzugang bzw. noch nicht freigeschaltet: 501", async () => {
  const cases: [string, string][] = [
    ["POST", "/v1.0/users"],
    ["PATCH", `/v1.0/users/${A}`],
    ["DELETE", `/v1.0/users/${A}`],
    ["POST", "/v1.0/groups"],
    ["PATCH", "/v1.0/groups/G1"],
    ["DELETE", "/v1.0/groups/G1"],
    ["POST", "/v1.0/groups/G1/members/$ref"],
    ["DELETE", `/v1.0/groups/G1/members/${A}/$ref`],
  ];
  for (const [method, url] of cases) {
    const r = await app.inject({ method: method as "POST", url, payload: method === "DELETE" ? undefined : { displayName: "x" } });
    assert.equal(r.statusCode, 501, `${method} ${url}`);
    assert.equal(r.json().error.code, "notImplemented");
    assert.match(r.json().error.message, /Active Directory write access is not configured|Not implemented yet/);
  }
  assert.equal(f.calls.length, 0);
});

test("Keycloak lehnt das Dienstkonto ab (401/403) -> 502 statt 401, damit die Oberfläche nicht zur Anmeldung springt", async () => {
  for (const status of [401, 403]) {
    f = installFakes();
    f.on("GET", /^\/admin\/realms\/idiotencloud\//, () => ({ status, body: { error: "HTTP 401 Unauthorized" } }));
    for (const url of ["/v1.0/users", "/v1.0/groups"]) {
      const r = await app.inject({ method: "GET", url });
      assert.equal(r.statusCode, 502, `${status} ${url}`);
      assert.equal(r.json().error.code, "serviceNotAvailable");
      assert.equal(r.headers["www-authenticate"], undefined);
    }
  }
});

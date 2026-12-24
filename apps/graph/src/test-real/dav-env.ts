// Gemeinsames für die Echt-Tests gegen SOGo: Zugang aus der Umgebung (DAV_TEST_URL/USER/PASS, nie im Repo),
// Graph-App mit echtem CalDavBackend, Aufräumen. Nur das Testpostfach graph-test@wolke.example ist erlaubt.
process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.LOG_LEVEL ??= "silent";

const { CalDavBackend } = await import("../dav/caldav.js");
const { setDavAuthenticator, setDavBackendFactory } = await import("../dav/context.js");
const { setAuthOverride } = await import("../auth.js");

export const OWNER = "graph-test@wolke.example";
export const OWNER_NAME = "Graph Test";
/** Präfix aller angelegten Sammlungen; Reste früherer Läufe mit diesem Präfix werden beim Start entfernt. */
export const PREFIX = "graphtest-";

const url = process.env.DAV_TEST_URL ?? "";
const user = process.env.DAV_TEST_USER ?? "";
const pass = process.env.DAV_TEST_PASS ?? "";

/** false = Tests laufen; sonst Grund zum Überspringen. */
export const skip: string | false = !url || !user || !pass ? "DAV_TEST_URL/DAV_TEST_USER/DAV_TEST_PASS fehlen" : false;
if (!skip && user.toLowerCase() !== OWNER) throw new Error(`Echt-Tests nur mit ${OWNER}, nicht mit ${user}`);

export function realBackend() {
  return new CalDavBackend({ baseUrl: url, user, pass }, OWNER, OWNER_NAME);
}

export const caller = { id: "graph-test-id", username: "graph-test", email: OWNER, name: OWNER_NAME, groups: [], scopes: [], token: "t", claims: {} };

/** Graph-App, deren Kalender-/Kontakt-/Aufgaben-Routen das echte SOGo benutzen. */
export async function realApp() {
  setDavAuthenticator(async () => caller);
  setAuthOverride(async () => caller);
  setDavBackendFactory(async () => realBackend());
  const { buildApp } = await import("../app.js");
  return buildApp();
}

/** Entfernt Sammlungen früherer, abgebrochener Läufe (nur mit PREFIX im Anzeigenamen). */
export async function removeLeftovers() {
  const b = realBackend();
  for (const kind of ["calendar", "addressbook"] as const) {
    for (const c of await b.listCollections(kind)) {
      if (c.displayName.startsWith(PREFIX)) { await b.deleteCollection(c.path).catch(() => undefined); continue; }
      if (!/\/personal$/.test(c.path)) continue;
      // Testobjekte in den Standardsammlungen (Betreff/Name mit PREFIX)
      for (const o of await b.listObjects(c.path)) {
        if (new RegExp(`^(SUMMARY|FN)[^:\\r\\n]*:${PREFIX}`, "m").test(o.data)) await b.deleteObject(c.path, o.name).catch(() => undefined);
      }
    }
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const name = (s: string) => `${PREFIX}${s}-${Date.now().toString(36)}`;

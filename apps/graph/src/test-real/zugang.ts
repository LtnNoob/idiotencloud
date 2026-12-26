// Zugang für die Echt-Tests der Bereiche (test:real:mail, test:real:dav) über den Tresor der echten Anbindung:
// holt das App-Passwort "IdiotenCloud Graph" des Testpostfachs (legt es bei Bedarf an), startet den Befehl mit
// GRAPH_TEST_USER/GRAPH_TEST_PASS und DAV_TEST_URL/USER/PASS in der Umgebung (nie ausgegeben).
// Ohne SQL Server ist der Tresor flüchtig: dann wird das App-Passwort danach wieder abgeräumt.
// Aufruf (aus apps/graph, mit geladener dev.env): node dist/test-real/zugang.js <befehl> [argumente…]
import { spawnSync } from "node:child_process";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
const { config } = await import("../config.js");
const { RealServices } = await import("../backend/real.js");
const { setServices } = await import("../lib/services.js");
const { setKvStore } = await import("../lib/store.js");
const { MssqlKv, hasMssql } = await import("../lib/mssqlstore.js");

const cmd = process.argv.slice(2);
if (!cmd.length) { console.error("Befehl fehlt"); process.exit(2); }
const user = (process.env.GRAPH_TEST_USER ?? "graph-test").replace(/@.*$/, "");
const mailbox = `${user}@wolke.example`;
if (mailbox !== "graph-test@wolke.example") throw new Error("nur das Testpostfach graph-test@wolke.example");

const store = hasMssql(config.mssql) ? await MssqlKv.connect(config.mssql, { sweepSeconds: 0 }) : undefined;
if (store) setKvStore(store);
const real = new RealServices(config);
setServices(real);
// Dieser Zugang läuft ohne Anmeldung einer Person: das geht nur mit dem Dauer-Zugang – hier für diesen Lauf festgelegt,
// ohne die Einstellung der Installation zu ändern.
(await import("../lib/einstellungen.js")).setMailDauerZugangFest(true);
// Aufrufer wie aus dem Token des Testbenutzers, aber ohne Token: der Mail-/DAV-Zugang kommt allein aus dem Tresor
const caller = { id: "graph-test", username: user, email: mailbox, groups: [], scopes: [], token: "", claims: {} };
let code = 1;
try {
  const acc = await real.mail(caller);
  const r = spawnSync(cmd[0], cmd.slice(1), {
    stdio: "inherit",
    env: {
      ...process.env,
      GRAPH_TEST_USER: acc.user,
      GRAPH_TEST_PASS: acc.pass,
      DAV_TEST_URL: `${config.sogoDavUrl}/${acc.user}/`,
      DAV_TEST_USER: acc.user,
      DAV_TEST_PASS: acc.pass,
    },
  });
  code = r.status ?? 1;
} finally {
  if (!store) {
    await real.appPasswords.revoke(mailbox).catch((e) => console.error("App-Passwort: Abräumen fehlgeschlagen:", (e as Error).message));
    const rest = (await real.mailcow.appPasswords(mailbox)).filter((e) => e.name === config.mailcow.appPasswordName);
    console.error(`App-Passwort abgeräumt (übrig: ${rest.map((e) => e.id).join(",") || "keins"})`);
  }
  await store?.close();
}
process.exit(code);

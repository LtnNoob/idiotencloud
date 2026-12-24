// Start des Läufers (assistant/laeufer.ts) im eigenen Container: `node dist/assistant/laeufer-main.js`.
// Dasselbe Image wie die Graph, aber ohne deren Umgebung und Volumes. Läuft als root mit genau vier Fähigkeiten
// (CAP_SETUID, CAP_SETGID, CAP_CHOWN, CAP_KILL – siehe deploy/rz/docker-compose.yml), damit er je Person einen eigenen
// Betriebssystem-Benutzer nehmen kann; die Programme der Personen haben keine Fähigkeit und keinen Weg zurück
// (no-new-privileges). Ohne root startet er nicht – ausser ausdrücklich ohne Trennung (LAEUFER_OHNE_TRENNUNG=1, nur
// Entwicklung).
//   ASSISTANT_RUNNER_SECRET   Geheimnis der Schnittstelle (mindestens 32 Zeichen, dasselbe wie in der Graph)
//   LAEUFER_PORT (8090), LAEUFER_HOST (0.0.0.0 – erreichbar nur im internen Netz Graph<->Läufer, kein veröffentlichter Port)
//   LAEUFER_DATA_DIR (/var/lib/laeufer)   Verzeichnisse der Personen (u-…) und die uid-Zuordnung (.uids.json)
//   LAEUFER_OPENCODE_BIN, LAEUFER_CLAUDE_BIN (leer = Claude-Abo aus), LAEUFER_CLAUDE_PTY (script|none)
//   LAEUFER_MAX_PROCESSES (40)  opencode-Prozesse insgesamt;  LAEUFER_MAX_NPROC (512)  Prozesse/Threads je Person
// Einmalig beim Umstieg: `node dist/assistant/laeufer-main.js umzug` übergibt vorhandene Verzeichnisse u-… ihren
// Personen (braucht dafür zusätzlich CAP_DAC_OVERRIDE, CAP_DAC_READ_SEARCH, CAP_FOWNER – nur für diesen einen Lauf).
import { chmod, chown, lchown, lstat, mkdir, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { USER_KEY } from "./dirs.js";
import { createLaeufer } from "./laeufer.js";
import { LokalerStarter, UidKarte } from "./starter.js";

const env = (name: string, fallback = "") => process.env[name] ?? fallback;
const zahl = (name: string, fallback: number) => { const n = Number(process.env[name]); return Number.isInteger(n) && n > 0 ? n : fallback; };
const log = (msg: string, extra?: Record<string, unknown>) => { process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), msg, ...extra })}\n`); };
const ende = (text: string): never => { console.error(text); process.exit(1); };

const dataDir = resolve(env("LAEUFER_DATA_DIR", "/var/lib/laeufer"));
const root = process.getuid?.() === 0;
if (!root && env("LAEUFER_OHNE_TRENNUNG") !== "1") ende("Läufer: läuft nicht als root – ohne eigene Benutzer je Person gibt es keine Trennung (nur Entwicklung: LAEUFER_OHNE_TRENNUNG=1)");
const uids = root ? new UidKarte(join(dataDir, ".uids.json")) : undefined;

/** Vorhandene Verzeichnisse (aus der Zeit im Container der Graph, alle demselben Benutzer) je Person übergeben. */
async function umzug() {
  if (!uids) ende("Läufer umzug: nur als root");
  await mkdir(dataDir, { recursive: true });
  await chown(dataDir, 0, 0);
  await chmod(dataDir, 0o711);
  for (const name of (await readdir(dataDir)).sort()) {
    const dir = join(dataDir, name);
    if (!USER_KEY.test(name) || !(await lstat(dir)).isDirectory()) continue;
    const ids = (await uids!.fuer(name))!;
    for (const sub of ["home", "work", "claude", "tmp"]) await mkdir(join(dir, sub), { recursive: true, mode: 0o700 });
    let n = 0;
    // lchown/lstat: Verweisen wird nie gefolgt (ein altes Verzeichnis kann beliebige enthalten)
    const gehe = async (p: string) => {
      await lchown(p, ids.uid, ids.gid);
      n++;
      if ((await lstat(p)).isDirectory()) for (const e of await readdir(p)) await gehe(join(p, e));
    };
    await gehe(dir);
    await chmod(dir, 0o700);
    log("laeufer umzug", { person: name, uid: ids.uid, dateien: n });
  }
}

if (process.argv[2] === "umzug") {
  await umzug();
  process.exit(0);
}

const secret = env("ASSISTANT_RUNNER_SECRET");
delete process.env.ASSISTANT_RUNNER_SECRET;
if (secret.length < 32) ende("Läufer: ASSISTANT_RUNNER_SECRET fehlt oder ist zu kurz (mindestens 32 Zeichen)");

await mkdir(dataDir, { recursive: true });
if (root) {
  // Die Wurzel gehört dem Läufer: Personen kommen hindurch (0711), sehen aber weder die Liste noch die uid-Zuordnung.
  if ((await stat(dataDir)).uid !== 0) ende(`Läufer: ${dataDir} gehört nicht root – erst umziehen (laeufer-main.js umzug)`);
  await chmod(dataDir, 0o711);
}

const claudeBin = env("LAEUFER_CLAUDE_BIN", "/usr/local/bin/claude");
const starter = new LokalerStarter({
  dataDir,
  ordner: (key) => join(dataDir, key),
  opencode: { command: env("LAEUFER_OPENCODE_BIN", "/usr/local/bin/opencode") },
  claude: claudeBin ? { command: claudeBin, pty: env("LAEUFER_CLAUDE_PTY", "script") === "none" ? "none" : "script" } : undefined,
  passEnv: ["NODE_EXTRA_CA_CERTS", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy"],
  uids,
  maxProzesse: zahl("LAEUFER_MAX_NPROC", 512),
});
const server = createLaeufer({
  secret,
  starter,
  claudeModule: new URL("./claude-provider.js", import.meta.url).href,
  maxProcesses: zahl("LAEUFER_MAX_PROCESSES", 40),
  log,
});
const port = zahl("LAEUFER_PORT", 8090);
server.listen(port, env("LAEUFER_HOST", "0.0.0.0"), () => log("laeufer lauscht", { port, trennung: root ? "uid je person" : "KEINE (LAEUFER_OHNE_TRENNUNG)", claude: !!claudeBin }));

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    void server.schliessen().catch(() => undefined).then(() => process.exit(0));
    setTimeout(() => process.exit(0), 8000).unref();
  });
}

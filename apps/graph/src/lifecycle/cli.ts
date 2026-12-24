// Abgleich von Hand: node dist/lifecycle/cli.js [--ausfuehren] [--acl-ist datei.json] [--codex-zuordnung datei.json] [--nur <guid>] [--json]
// Standard ist der Trockenlauf: AD und Mailcow werden nur gelesen, der Plan wird ausgegeben.
// Umgebungsvariablen wie im Betrieb (lifecycle/settings.ts). Zustand: Arbeitsspeicher, optional aus Codex' Zuordnung.
import { readFileSync } from "node:fs";
import { LdapDirectory } from "./ad.js";
import { aclFromSnapshot, ImapAcl, tempAppPasswords } from "./imapacl.js";
import { MailcowRest } from "./mailcow.js";
import { importCodexZuordnung, runLifecycle } from "./reconcile.js";
import { planConfig } from "./runtime.js";
import { readSettings } from "./settings.js";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const ausfuehren = args.includes("--ausfuehren");
const s = readSettings();
if (!s.ldap || !s.mailcow) {
  console.error("LDAP_BIND_DN/LDAP_BIND_PASSWORD und MAILCOW_URL/MAILCOW_API_KEY werden gebraucht.");
  process.exit(2);
}
const ldap = new LdapDirectory(s.ldap);
const mailcow = new MailcowRest(s.mailcow.url, s.mailcow.apiKey);
const log = (l: string) => console.log(l);

const zuordnung = opt("--codex-zuordnung");
if (zuordnung) await importCodexZuordnung(JSON.parse(readFileSync(zuordnung, "utf8")), log);
const aclIst = opt("--acl-ist");

const r = await runLifecycle(
  {
    directory: ldap,
    writer: ausfuehren && ldap.canWrite ? ldap : undefined,
    mailcow,
    acl: ausfuehren && s.imap ? new ImapAcl(s.imap.host, s.imap.port, tempAppPasswords(mailcow)) : undefined,
    aclSnapshot: aclIst ? aclFromSnapshot(JSON.parse(readFileSync(aclIst, "utf8"))) : undefined,
    log,
  },
  { trocken: !ausfuehren, nur: opt("--nur"), plan: planConfig(s), quotaMiB: s.quotaMiB, aclPruefStunden: s.aclPruefStunden },
);
if (args.includes("--json")) console.log(JSON.stringify({ schritte: r.plan.schritte, konflikte: r.plan.konflikte, hinweise: r.plan.hinweise, personen: r.plan.personen, rollen: r.plan.rollen }, null, 2));

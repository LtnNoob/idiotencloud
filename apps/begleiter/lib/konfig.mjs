// Konfiguration des Begleiters: eine JSON-Datei im Benutzerverzeichnis, nur für die Person lesbar (0600, Ordner 0700).
//   Linux/macOS: ${XDG_CONFIG_HOME:-~/.config}/idiotencloud-begleiter/konfig.json
//   Windows:     %APPDATA%\IdiotenCloud\Begleiter\konfig.json (liegt im Benutzerprofil; die Datei wird beim Speichern und
//                beim Start von "lauf" per icacls auf die Person beschränkt, siehe schuetzeDatei)
// Inhalt: Server, Geräte-ID, Geräte-Token und Einstellungen. Claude-Zugangsdaten stehen hier NIE drin und werden vom
// Begleiter weder gelesen noch kopiert – das lokal angemeldete `claude` verwendet sie selbst.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";

export const STANDARD = {
  server: "https://graph.wolke.example",
  geraetId: null,
  token: null,
  name: null,
  /** null = automatisch suchen; sonst Pfad (String) oder Befehl als Liste, z. B. ["node", "/pfad/cli.js"] */
  claudeBefehl: null,
  /** zusätzliche Projektordner, in denen neue Sitzungen beginnen dürfen */
  projekte: [],
  /**
   * true = nur Ordner aus "projekte" (auch bekannte Sitzungen anderer Ordner sind dann gesperrt). Das ist die
   * Positivliste der Arbeitsverzeichnisse: wer den Befehlskanal hat, kommt dann nur in diese Ordner. Standard false
   * (alle bekannten Projekte), damit ein bestehender Arbeitsweg nicht bricht.
   */
  nurListe: false,
  /** Freigabe-Modi, die die Oberfläche wählen darf (nie bypassPermissions) */
  erlaubteModi: ["default", "auto", "acceptEdits", "plan"],
  /** so lange wartet eine Freigabe-Frage auf Antwort, danach gilt sie als abgelehnt */
  freigabeMinuten: 30,
  maxLaeufe: 4,
  /** Ordner der Claude-Konfiguration (Standard: CLAUDE_CONFIG_DIR bzw. ~/.claude) */
  claudeKonfigDir: null,
  /** Einträge je Verlauf (die neuesten) */
  verlaufMax: 400,
  /**
   * Ende-zu-Ende-Bestätigung (lib/vertrauen.mjs): Befehle, die etwas auslösen oder erlauben, gelten nur mit der
   * Unterschrift eines Browsers aus "schluessel". Abschalten (false) geht NUR hier in der Datei, nie über den Kanal –
   * dann vertraut der Begleiter wieder allem, was die Graph schickt.
   */
  signaturPflicht: true,
  /** vertraute Browser: [{ kennung, schluessel, name, seit }] – eintragen mit `begleiter.mjs schluessel hinzufuegen` */
  schluessel: [],
  /** so weit darf der Zeitstempel einer Unterschrift von der Uhr dieses Rechners abweichen */
  signaturFensterSekunden: 300,
};

export function konfigPfad(explizit) {
  if (explizit) return explizit;
  if (process.env.IC_BEGLEITER_KONFIG) return process.env.IC_BEGLEITER_KONFIG;
  if (process.platform === "win32") {
    const base = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
    return join(base, "IdiotenCloud", "Begleiter", "konfig.json");
  }
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "idiotencloud-begleiter", "konfig.json");
}

export function ladeKonfig(pfad) {
  if (!existsSync(pfad)) return { ...STANDARD };
  if (process.platform !== "win32") {
    const m = statSync(pfad).mode & 0o777;
    if (m & 0o077) {
      chmodSync(pfad, 0o600);
      console.error(`begleiter warnung: ${pfad} war für andere lesbar (${m.toString(8)}), jetzt 0600`);
    }
  }
  const roh = JSON.parse(readFileSync(pfad, "utf8"));
  return { ...STANDARD, ...roh };
}

export function speichereKonfig(pfad, k) {
  const dir = dirname(pfad);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  const tmp = `${pfad}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(k, null, 2) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(tmp, 0o600);
  renameSync(tmp, pfad);
  schuetzeDatei(pfad);
}

/**
 * Windows: Zugriff auf die Datei mit dem Geräte-Token auf die Person beschränken (icacls: erst das eigene Recht
 * ausdrücklich eintragen, dann die geerbten Rechte entfernen – in dieser Reihenfolge, damit ein Fehler die Datei nie
 * unlesbar zurücklässt). Fehler sind nur eine Warnung: der Begleiter läuft weiter. Unter Linux/macOS gilt 0600.
 */
export function schuetzeDatei(pfad) {
  if (process.platform !== "win32" || !existsSync(pfad)) return true;
  const person = process.env.USERDOMAIN && process.env.USERNAME ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : userInfo().username;
  const icacls = (...args) => execFileSync("icacls", [pfad, ...args], { stdio: "ignore", windowsHide: true, timeout: 15_000 });
  try {
    icacls("/grant:r", `${person}:F`);
    icacls("/inheritance:r");
    try {
      readFileSync(pfad);
    } catch (e) {
      icacls("/inheritance:e"); // nicht mehr lesbar: Vererbung wieder einschalten
      throw e;
    }
    return true;
  } catch (e) {
    console.error(`begleiter warnung: Rechte von ${pfad} liessen sich nicht auf ${person} beschränken (${e?.message ?? e})`);
    return false;
  }
}

/** Ordner der Claude-Konfiguration (nur projects/ wird gelesen). */
export const claudeDir = (k) => k.claudeKonfigDir || process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");

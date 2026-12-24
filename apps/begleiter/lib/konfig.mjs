// Konfiguration des Begleiters: eine JSON-Datei im Benutzerverzeichnis, nur für die Person lesbar (0600, Ordner 0700).
//   Linux/macOS: ${XDG_CONFIG_HOME:-~/.config}/idiotencloud-begleiter/konfig.json
//   Windows:     %APPDATA%\IdiotenCloud\Begleiter\konfig.json (liegt im Benutzerprofil, NTFS-Rechte nur für die Person)
// Inhalt: Server, Geräte-ID, Geräte-Token und Einstellungen. Claude-Zugangsdaten stehen hier NIE drin und werden vom
// Begleiter weder gelesen noch kopiert – das lokal angemeldete `claude` verwendet sie selbst.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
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
  /** true = nur Ordner aus "projekte" (auch bekannte Sitzungen anderer Ordner sind dann gesperrt) */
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
}

/** Ordner der Claude-Konfiguration (nur projects/ wird gelesen). */
export const claudeDir = (k) => k.claudeKonfigDir || process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");

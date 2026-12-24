// Benutzerverzeichnisse des Assistenten: dataDir/u-<sha256(userId)[:32]>/{home,work,claude}
// home   = HOME von opencode (Verlauf), work = Arbeitsverzeichnis, claude = HOME von Claude Code (Anmeldung + Verlauf).
// Im Betrieb liegen sie im Container des Läufers (assistant/laeufer.ts), nicht in dem der Graph; der Läufer kennt eine
// Person nur unter diesem Schlüssel (u-…), nie unter ihrer Kennung.
import { createHash } from "node:crypto";
import { join } from "node:path";

/** Schlüssel einer Person (Verzeichnisname) */
export const userKey = (userId: string) => `u-${createHash("sha256").update(userId).digest("hex").slice(0, 32)}`;
export const USER_KEY = /^u-[0-9a-f]{32}$/;

export const userDir = (root: string, userId: string) => join(root, userKey(userId));

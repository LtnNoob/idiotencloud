// Benutzerverzeichnisse des Assistenten: dataDir/u-<sha256(userId)[:32]>/{home,work,claude}
// home   = HOME von opencode (Verlauf), work = Arbeitsverzeichnis, claude = HOME von Claude Code (Anmeldung + Verlauf).
import { createHash } from "node:crypto";
import { join } from "node:path";

export const userDir = (root: string, userId: string) => join(root, `u-${createHash("sha256").update(userId).digest("hex").slice(0, 32)}`);

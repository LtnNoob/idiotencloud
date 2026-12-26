// IMAP-ACL (RFC 4314) der Funktionspostfächer – ohne doveadm, über Standard-IMAP als Postfach-Eigentümer.
// Die Mailcow-API kennt keine IMAP-ACL; der Eigentümer darf seine ACL aber selbst setzen (GETACL/SETACL/DELETEACL,
// Dovecot-Plugin imap_acl ist in Mailcow aktiv). Zugang: ein vorübergehendes App-Passwort des Funktionspostfachs
// (nur IMAP), das nach dem Abgleich wieder gelöscht wird – es bleibt kein Geheimnis liegen.
// Dovecot pflegt dabei das Verzeichnis geteilter Postfächer (acl_shared_dict) selbst mit.
import { ImapFlow } from "imapflow";
import type { AclMap } from "./model.js";
import { randomPassword, type MailcowPort } from "./mailcow.js";

export interface AclFolder {
  /** Pfad wie angezeigt */
  path: string;
  /** Pfad wie vom Server gelistet (mUTF-7) – für Befehle */
  raw: string;
}

export interface AclSession {
  folders(): Promise<AclFolder[]>;
  get(folder: AclFolder): Promise<Record<string, string>>;
  set(folder: AclFolder, id: string, rights: string): Promise<void>;
  remove(folder: AclFolder, id: string): Promise<void>;
  close(): Promise<void>;
}

export interface AclPort {
  open(owner: string): Promise<AclSession>;
}

/** ACL eines Postfachs vollständig lesen (alle eigenen Ordner). */
export async function readAcl(s: AclSession): Promise<AclMap> {
  const out: AclMap = {};
  for (const f of await s.folders()) out[f.path] = await s.get(f);
  return out;
}

/** Zugangsdaten eines Postfachs für IMAP; release() räumt auf. */
export interface ImapCredentials {
  user: string;
  pass: string;
  release(): Promise<void>;
}
export type CredentialProvider = (owner: string) => Promise<ImapCredentials>;

export const TEMP_APP_PASSWORD = "IdiotenCloud Graph Lebenszyklus";

/** Vorübergehendes App-Passwort (nur IMAP) über die Mailcow-API; Reste früherer Läufe werden mit entfernt. */
export function tempAppPasswords(mc: MailcowPort): CredentialProvider {
  return async (owner) => {
    const pass = randomPassword(40);
    const name = `${TEMP_APP_PASSWORD} ${new Date().toISOString()}`;
    await mc.addAppPassword(owner, name, pass, ["imap_access"]);
    return {
      user: owner,
      pass,
      release: async () => {
        const ids = (await mc.appPasswords(owner)).filter((a) => a.name.startsWith(TEMP_APP_PASSWORD)).map((a) => a.id);
        await mc.deleteAppPasswords(ids);
      },
    };
  };
}

interface Untagged {
  attributes?: { value?: unknown }[];
}
type Exec = (cmd: string, attrs: { type: string; value: string }[], opts?: { untagged?: Record<string, (u: Untagged) => Promise<void>> }) => Promise<unknown>;

/** Geteilte Ordner anderer Postfächer (Mailcow: Namensraum „Shared/") gehören nicht zur eigenen ACL. */
const SHARED_PREFIX = "Shared/";

export class ImapAcl implements AclPort {
  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly credentials: CredentialProvider,
  ) {}

  async open(owner: string): Promise<AclSession> {
    const cred = await this.credentials(owner);
    const c = new ImapFlow({ host: this.host, port: this.port, secure: this.port === 993, auth: { user: cred.user, pass: cred.pass }, logger: false, connectionTimeout: 15000 });
    try {
      await c.connect();
    } catch (e) {
      c.close();
      await cred.release().catch(() => {});
      throw new Error(`IMAP-Anmeldung als ${owner} fehlgeschlagen: ${(e as Error).message}`, { cause: e });
    }
    // imapflow-intern wie seine eigenen Befehle: nach dem getaggten OK den Parser mit next() freigeben
    const raw = (c as unknown as { exec: Exec }).exec.bind(c);
    const exec: Exec = async (cmd, attrs, opts) => {
      const r = (await raw(cmd, attrs, opts)) as { next?: () => void } | undefined;
      r?.next?.();
      return r;
    };
    const str = (value: string) => ({ type: "STRING", value });
    return {
      folders: async () => {
        const l = await c.list();
        return l
          .filter((x) => !x.flags.has("\\Noselect") && !x.flags.has("\\NonExistent") && !x.path.startsWith(SHARED_PREFIX))
          .map((x) => ({ path: x.path, raw: (x as { pathAsListed?: string }).pathAsListed || x.path }));
      },
      get: async (f) => {
        const out: Record<string, string> = {};
        await exec("GETACL", [str(f.raw)], {
          untagged: {
            ACL: async (u) => {
              const a = (u.attributes ?? []).map((x) => String(x?.value ?? ""));
              for (let i = 1; i + 1 < a.length; i += 2) out[a[i]] = a[i + 1];
            },
          },
        });
        return out;
      },
      set: async (f, id, rights) => {
        await exec("SETACL", [str(f.raw), str(id), str(rights)]);
      },
      remove: async (f, id) => {
        await exec("DELETEACL", [str(f.raw), str(id)]);
      },
      close: async () => {
        await c.logout().catch(() => c.close());
        await cred.release();
      },
    };
  }
}

// ---------------------------------------------------------------- fester Ist-Stand (Trockenlauf)

const RECHTE_NAMEN: Record<string, string> = {
  lookup: "l", read: "r", "write-seen": "s", write: "w", insert: "i", post: "p", create: "k", delete: "x",
  "write-deleted": "t", expunge: "e", admin: "a",
};

/** doveadm-Rechtenamen („lookup read write …") → RFC-4314-Buchstaben. */
export function rightsFromNames(names: string): string {
  return names.split(/\s+/).filter(Boolean).map((n) => RECHTE_NAMEN[n] ?? (n.length === 1 ? n : "")).join("");
}

/**
 * Ist-Stand aus einer Datei (tools/lifecycle/acl-ist.sh auf der Mailcow-VM, nur lesend):
 * { "<postfach>": { "<ordner>": { "user=<kennung>": "lookup read …" } } } → AclMap je Postfach.
 */
export function aclFromSnapshot(json: Record<string, Record<string, Record<string, string>>>): Record<string, AclMap> {
  const out: Record<string, AclMap> = {};
  for (const [owner, folders] of Object.entries(json)) {
    const m: AclMap = {};
    for (const [folder, ids] of Object.entries(folders)) {
      m[folder] = {};
      for (const [id, rights] of Object.entries(ids)) {
        const isNames = /\s/.test(rights.trim()) || rights.trim() in RECHTE_NAMEN;
        m[folder][id.replace(/^user=/, "").toLowerCase()] = isNames ? rightsFromNames(rights) : rights.trim();
      }
    }
    out[owner.toLowerCase()] = m;
  }
  return out;
}

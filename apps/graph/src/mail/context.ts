// Verdrahtung: Anmeldung, Postfach-Adapter und Sieve-Einstellungen. Tests ersetzen alles über setMailTestHooks().
import type { FastifyRequest } from "fastify";
import { authenticate, type Caller } from "../auth.js";
import { services } from "../lib/services.js";
import { ImapBackend } from "./imap.js";
import { accessFor, type ExternalAccount } from "./external.js";
import { ManageSieveRepo, SieveSettingsStore } from "./sieve.js";
import type { MailBackend } from "./types.js";
import { davBackendFor } from "../dav/context.js";
import { parseCard } from "../dav/contact.js";
import { props } from "../dav/ical.js";

export interface MailHooks {
  auth: (req: FastifyRequest) => Promise<Caller>;
  backend: (caller: Caller, mailbox?: string) => Promise<MailBackend>;
  settings: (caller: Caller, mailbox?: string) => Promise<SieveSettingsStore>;
  /** E-Mail-Adressen der persönlichen Kontakte des Postfachs (Einordnung Relevant/Sonstige, /people) */
  contacts: (caller: Caller, mailbox?: string) => Promise<{ name: string; address: string }[]>;
  /** Weiteres E-Mail-Konto des Aufrufers (/me/externalMailAccounts/{id}/…): fremder IMAP/SMTP-Server statt Mailcow */
  external: (caller: Caller, account: ExternalAccount) => Promise<MailBackend>;
}

/** Alle EMAIL-Einträge aller Adressbücher (SOGo CardDAV). */
async function davContacts(caller: Caller, mailbox?: string) {
  const b = await davBackendFor(caller, mailbox);
  const out: { name: string; address: string }[] = [];
  for (const book of await b.listCollections("addressbook")) {
    for (const obj of await b.listObjects(book.path)) {
      try {
        const card = parseCard(obj.data);
        const name = props(card, "FN")[0]?.value ?? "";
        for (const e of props(card, "EMAIL")) if (e.value) out.push({ name, address: e.value.trim() });
      } catch { /* kaputte Karte überspringen */ }
    }
  }
  return out;
}

/** ManageSieve läuft auf demselben Host wie IMAP (Mailcow: Port 4190, STARTTLS). */
const SIEVE_PORT = Number(process.env.MAIL_SIEVE_PORT ?? 4190);

const defaults: MailHooks = {
  auth: authenticate,
  backend: async (caller, mailbox) => new ImapBackend(await services().mail(caller, mailbox)),
  settings: async (caller, mailbox) => {
    const acc = await services().mail(caller, mailbox);
    return new SieveSettingsStore(new ManageSieveRepo({ host: acc.host, port: SIEVE_PORT, user: acc.user, pass: acc.pass }), acc.user);
  },
  contacts: davContacts,
  external: async (caller, account) => new ImapBackend(await accessFor(caller.id, account)),
};

let hooks: MailHooks = { ...defaults };

export function setMailTestHooks(h: Partial<MailHooks>) {
  hooks = { ...hooks, ...h };
}
export function resetMailHooks() {
  hooks = { ...defaults };
}
export function mailHooks(): MailHooks {
  return hooks;
}

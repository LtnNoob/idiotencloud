// Weitere E-Mail-Konten (IdiotenCloud-Erweiterung, Microsoft Graph hat dafür nichts): /v1.0/me/externalMailAccounts
// Liste, anlegen (mit Verbindungsprüfung), lesen, ändern, entfernen, prüfen und Servereinstellungen vorschlagen.
// Die Mail-Routen des Kontos selbst (Ordner, Nachrichten, Senden …) liegen in routes/mail.ts unter demselben Präfix.
// Nur delegiert: Anwendungen bekommen 403 (lib/permissions.ts), jeder sieht nur seine eigenen Konten.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { requireTrustedClient, type Caller } from "../auth.js";
import { config } from "../config.js";
import { BadRequest, GraphError, spracheDerAnfrage } from "../errors.js";
import { text, type Schluessel } from "../i18n/index.js";
import { mailHooks } from "../mail/context.js";
import { discover, type Discovery } from "../mail/discover.js";
import {
  checkEmail, checkPassword, checkServer, createAccount, deleteAccount, getAccount, listAccounts, ownerOnly, testAccount,
  updateAccount, type CreateInput, type ExternalAccount, type PatchInput, type ServerSettings,
} from "../mail/external.js";

const BASE = "/v1.0/me/externalMailAccounts";
const tags = ["Mail"];
const security = [{ bearer: [] }];
const ctx = (frag = "") => `${config.publicUrl.replace(/\/$/, "")}/v1.0/$metadata#externalMailAccounts${frag}`;

type Body = Record<string, unknown>;
const bodyOf = (req: FastifyRequest): Body => {
  const b = req.body;
  if (b === undefined || b === null) return {};
  if (typeof b !== "object" || Array.isArray(b)) throw BadRequest("request.bodyNotObject");
  return b as Body;
};

async function delegated(req: FastifyRequest): Promise<Caller> {
  const c = await mailHooks().auth(req);
  ownerOnly(c);
  return c;
}

/** Wie delegated, dazu nur mit einem Token aus einem vertrauten Client (auth.ts): Zugangsdaten hinterlegen, Verbindungen auslösen. */
async function trusted(req: FastifyRequest): Promise<Caller> {
  const c = await delegated(req);
  requireTrustedClient(c);
  return c;
}

/** Ausgabe: nie das Passwort; letzter Fehler in der Sprache der Anfrage. */
export function accountOut(a: ExternalAccount, lang: string) {
  return {
    id: a.id,
    displayName: a.displayName,
    senderName: a.senderName ?? null,
    emailAddress: a.emailAddress,
    userName: a.userName,
    imap: a.imap,
    smtp: a.smtp,
    saveToSentItems: a.saveToSentItems,
    status: a.status,
    lastError: a.lastError
      ? { code: a.lastError.code, message: text(lang, a.lastError.key, { host: a.lastError.host, port: a.lastError.port ?? "" }), dateTime: a.lastError.dateTime }
      : null,
    lastCheckedDateTime: a.lastCheckedDateTime ?? null,
    createdDateTime: a.createdDateTime,
  };
}

const HINT: Record<Discovery["hints"][number], Schluessel> = {
  appPassword: "mail.externalHintAppPassword",
  enableImap: "mail.externalHintEnableImap",
  mailPassword: "mail.externalHintMailPassword",
  oauthOnly: "mail.externalProviderUnsupported",
  guess: "mail.externalHintGuess",
};

function discoveryOut(d: Discovery, lang: string) {
  const provider = d.provider ?? d.domain;
  return {
    "@odata.context": ctx("/discover"),
    emailAddress: d.emailAddress,
    source: d.source,
    provider: d.provider ?? null,
    supported: d.supported,
    userName: d.userName,
    imap: d.imap ?? null,
    smtp: d.smtp ?? null,
    saveToSentItems: d.saveToSentItems,
    appPasswordRequired: d.appPasswordRequired,
    hints: d.hints.map((h) => ({ code: h, message: text(lang, HINT[h], { provider, domain: d.domain }) })),
  };
}

const optBool = (v: unknown, name: string) => {
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw BadRequest("request.missingOrInvalid", { name });
  return v;
};
const optText = (v: unknown, name: string, max: number): string | null | undefined => {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "string" || v.length > max || /[\r\n\0]/.test(v)) throw BadRequest("request.missingOrInvalid", { name });
  return v.trim() || null;
};

const KNOWN_FIELDS = new Set(["displayName", "senderName", "emailAddress", "userName", "password", "imap", "smtp", "saveToSentItems", "@odata.context"]);
function onlyKnown(b: Body) {
  for (const k of Object.keys(b)) if (!KNOWN_FIELDS.has(k)) throw BadRequest("mail.settingNotChangeable", { name: k });
}

async function createInput(b: Body): Promise<CreateInput> {
  onlyKnown(b);
  const emailAddress = checkEmail(b.emailAddress);
  const password = checkPassword(b.password);
  let imap = b.imap === undefined ? undefined : checkServer(b.imap, "imap");
  let smtp = b.smtp === undefined ? undefined : checkServer(b.smtp, "smtp");
  let saveToSentItems = optBool(b.saveToSentItems, "saveToSentItems");
  let userName = optText(b.userName, "userName", 320) ?? undefined;
  if (!imap || !smtp) {
    // ohne Serverangaben: Vorschlag der Erkennung übernehmen (nur sichere Quellen, nie geratene Namen)
    const d = await discover(emailAddress);
    if (!d.supported) throw new GraphError(400, "ErrorExternalProviderUnsupported", "mail.externalProviderUnsupported", { provider: d.provider ?? d.domain });
    if (d.source === "guess" || !d.imap || !d.smtp) throw BadRequest("mail.externalServerRequired", { domain: d.domain });
    // Vorschläge stammen aus fremden Quellen (Autoconfig-XML): dieselbe Prüfung wie Eingaben, sonst manuell angeben
    let si: ServerSettings, ss: ServerSettings;
    try {
      si = checkServer(d.imap, "imap");
      ss = checkServer(d.smtp, "smtp");
    } catch {
      throw BadRequest("mail.externalServerRequired", { domain: d.domain });
    }
    imap ??= si;
    smtp ??= ss;
    saveToSentItems ??= d.saveToSentItems;
    userName ??= d.userName;
  }
  return {
    emailAddress, password, imap, smtp, userName,
    displayName: optText(b.displayName, "displayName", 120) ?? undefined,
    senderName: optText(b.senderName, "senderName", 120) ?? undefined,
    saveToSentItems: saveToSentItems ?? true,
  };
}

function patchInput(b: Body): PatchInput {
  onlyKnown(b);
  if (b.emailAddress !== undefined) throw BadRequest("mail.externalAddressFixed");
  const userName = optText(b.userName, "userName", 320);
  if (userName === null) throw BadRequest("request.missingOrInvalid", { name: "userName" });
  return {
    displayName: optText(b.displayName, "displayName", 120),
    senderName: optText(b.senderName, "senderName", 120),
    userName,
    password: b.password === undefined ? undefined : checkPassword(b.password),
    imap: b.imap === undefined ? undefined : checkServer(b.imap, "imap"),
    smtp: b.smtp === undefined ? undefined : checkServer(b.smtp, "smtp"),
    saveToSentItems: optBool(b.saveToSentItems, "saveToSentItems"),
  };
}

export async function externalAccountRoutes(app: FastifyInstance) {
  // leere Körper (POST …/test) zulassen
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string", bodyLimit: 64 * 1024 }, (_req, b, done) => {
    const s = String(b);
    if (!s.trim()) return done(null, {});
    try { done(null, JSON.parse(s)); } catch { done(BadRequest("request.invalidJson"), undefined); }
  });

  const id = (req: FastifyRequest) => (req.params as { accountId: string }).accountId;
  const lang = (req: FastifyRequest) => spracheDerAnfrage(req);

  app.get(BASE, { schema: { summary: "List external mail accounts of the signed-in user", tags, security } }, async (req) => {
    const c = await delegated(req);
    return { "@odata.context": ctx(), value: (await listAccounts(c.id)).map((a) => accountOut(a, lang(req))) };
  });

  app.get(`${BASE}/discover`, { schema: { summary: "Suggest server settings for an external mail address", tags, security } }, async (req) => {
    await trusted(req);
    const email = checkEmail((req.query as Record<string, unknown>).emailAddress);
    return discoveryOut(await discover(email), lang(req));
  });

  app.post(BASE, { schema: { summary: "Add an external mail account (connection is tested first)", tags, security } }, async (req, reply: FastifyReply) => {
    const c = await trusted(req);
    const a = await createAccount(c.id, await createInput(bodyOf(req)));
    reply.status(201);
    return { "@odata.context": ctx("/$entity"), ...accountOut(a, lang(req)) };
  });

  app.get(`${BASE}/:accountId`, { schema: { summary: "Get an external mail account", tags, security } }, async (req) => {
    const c = await delegated(req);
    return { "@odata.context": ctx("/$entity"), ...accountOut(await getAccount(c.id, id(req)), lang(req)) };
  });

  app.patch(`${BASE}/:accountId`, { schema: { summary: "Update an external mail account (new server or password is tested first)", tags, security } }, async (req) => {
    const c = await trusted(req);
    const a = await updateAccount(c.id, id(req), patchInput(bodyOf(req)));
    return { "@odata.context": ctx("/$entity"), ...accountOut(a, lang(req)) };
  });

  app.delete(`${BASE}/:accountId`, { schema: { summary: "Remove an external mail account and its stored password", tags, security } }, async (req, reply) => {
    const c = await trusted(req);
    await deleteAccount(c.id, id(req));
    return reply.status(204).send();
  });

  app.post(`${BASE}/:accountId/test`, { schema: { summary: "Test the connection of an external mail account", tags, security } }, async (req) => {
    const c = await trusted(req);
    return { "@odata.context": ctx("/$entity"), ...accountOut(await testAccount(c.id, id(req)), lang(req)) };
  });
}

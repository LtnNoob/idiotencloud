// Meine Sitzungen: eigene Claude-Code-Sitzungen auf eigenen Rechnern über die IdiotenCloud fortsetzen.
// Die Graph vermittelt nur: der Begleiter (apps/begleiter) läuft als die Person auf ihrem Rechner, baut die Verbindung
// selbst auf und startet dort das unveränderte `claude` mit dem lokalen Login. Claude-Zugangsdaten sieht die Graph nie.
//
// Oberfläche (delegiert, nur Benutzer aus FERN_SITZUNGEN_BENUTZER, keine Anwendungen, keine Vertretung, optional MFA):
//   GET    /v1.0/me/companions                                   Geräte (online/offline)
//   POST   /v1.0/me/companions/pairingCodes                      einmaliger Kopplungscode
//   DELETE /v1.0/me/companions/{id}                              Gerät entfernen (Token widerrufen)
//   GET    /v1.0/me/companions/{id}/projects                     Projekte + Sitzungen (nur Metadaten, vom Gerät)
//   GET    /v1.0/me/companions/{id}/projects/{pid}/sessions/{sid}/messages   Verlauf einer Sitzung (vom Gerät)
//   GET    /v1.0/me/companions/{id}/runs                         laufende Läufe (Wiederanschluss)
//   POST   /v1.0/me/companions/{id}/runs                         { projectId, sessionId?, message:{text}, permissionMode?, model? }
//   GET    /v1.0/me/companions/{id}/runs/{rid}/events?after=n    Ereignisse als Server-Sent Events
//   POST   /v1.0/me/companions/{id}/runs/{rid}/cancel
//   POST   /v1.0/me/companions/{id}/runs/{rid}/permissions/{pid} { decision: allow | allowAlways | deny, answers?, message? }
//   GET    /v1.0/me/companions/{id}/keys                         bestätigte Browser (vom Gerät) + wartende Schlüssel
//   POST   /v1.0/me/companions/{id}/keys                         { key, name, sig } Schlüssel freigeben (unterschrieben)
//   POST   /v1.0/me/companions/{id}/keys/{kid}/remove            { sig } Schlüssel entfernen (unterschrieben)
//   POST   /v1.0/me/companions/{id}/keys/pending                 { key, name } neuer Browser wartet auf Freigabe
//   DELETE /v1.0/me/companions/{id}/keys/pending/{kid}
// Ende-zu-Ende-Bestätigung: alles, was auf dem Rechner etwas auslöst oder erlaubt (runs, cancel, permissions, Umbenennen,
// keys), trägt ein Feld "sig" { kid, ts, nonce, sig } – die Unterschrift des Browsers. Die Graph prüft nur Form und
// Grösse und reicht sie unverändert durch; sie kann sie weder prüfen noch bilden. Ob ein Befehl gilt, entscheidet allein
// der Begleiter (apps/begleiter/lib/vertrauen.mjs).
// Begleiter (Geräte-Token, kein Benutzer-Token; lib/permissions.ts lässt /companion/ durch):
//   POST   /companion/v1/pair      { code, displayName, platform, version } -> { deviceId, token }
//   GET    /companion/v1/events    Aufträge als Server-Sent Events
//   POST   /companion/v1/report    { items: [ { kind: reply|run|active, … } ] }
// Greppbar: "fern gekoppelt|getrennt|verbunden|offline|sitzung gestartet|sitzung beendet|abgelehnt|fehler".
// Nachrichteninhalte, Pfade und Tokens erscheinen nie im Log.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { authenticate, fromTrustedClient, type Caller } from "../auth.js";
import { config } from "../config.js";
import { BadRequest, GraphError, NotFound, Unauthorized } from "../errors.js";
import type { Schluessel } from "../i18n/index.js";
import { sessionEnded } from "../lib/sessions.js";
import { ownerOnly } from "../mail/external.js";
import { fernConfig, fernErlaubt, starkAngemeldet } from "./config.js";
import { pushConfig, listSubscriptions, removeSubscription, saveSubscription, sendPush, validSubscription, type PushMessage } from "./push.js";
import { fernRelay, type FernLog, type Run, type RunEvent } from "./relay.js";
import {
  addPendingKey, createDevice, createPairingCode, deleteDevice, deviceByToken, getDevice, keyId, listDevices, listPendingKeys, redeemPairingCode, removePendingKey, touchDevice, type Device,
} from "./store.js";

const TAG = "Remote sessions";
const security = [{ bearer: [] }];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Projekt = Ordnername unter ~/.claude/projects (kodierter Pfad) */
const PROJECT = /^[A-Za-z0-9._-]{1,255}$/;
const PERM = /^p-[A-Za-z0-9_-]{8,64}$/;
const MODEL = /^[a-z0-9][a-z0-9.\-[\]]{0,79}$/i;
const MODES = new Set(["default", "auto", "acceptEdits", "plan"]);
const DECISIONS = new Set(["allow", "allowAlways", "deny"]);
const EVENT_TYPES = new Set(["init", "delta", "text", "thinking", "tool", "toolResult", "permission", "permissionClosed", "result", "error", "retry", "end", "usage", "task"]);
const TASK_ID = /^[A-Za-z0-9_-]{3,60}$/;
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const B64 = /^[A-Za-z0-9+/]+=*$/;
const MAX_TEXT = 100_000;
const MAX_EVENT_BYTES = 256 * 1024;
const PING_MS = 20_000;
/** so oft prüft ein offener Ereignisstrom der Oberfläche, ob seine Anmeldung noch besteht */
const ABMELDE_PRUEFUNG_MS = Number(process.env.FERN_ABMELDE_PRUEFUNG_MS ?? 5_000);

let log: FernLog | undefined;
/** Protokoll der Fern-Sitzungen (Tests); ohne Angabe das Fastify-Log */
export function setFernLog(f: FernLog | undefined) { log = f; }
let pairDelayMs: number | undefined;
/** Verzögerung gedrosselter Kopplungsversuche (nur Tests; ohne Angabe 1 s) */
export function setPairDelayMs(ms: number | undefined) { pairDelayMs = ms; }

// ---------------------------------------------------------------- Prüfungen

/** Fehler des Begleiters (Code aus einer festen Liste) -> Graph-Fehler */
const DEVICE_ERRORS: Record<string, [number, string, Schluessel]> = {
  projectUnknown: [404, "itemNotFound", "fern.projectNotFound"],
  sessionUnknown: [404, "itemNotFound", "fern.sessionNotFound"],
  sessionActive: [409, "conflict", "fern.sessionActiveElsewhere"],
  sessionBusy: [409, "conflict", "fern.sessionBusy"],
  claudeMissing: [503, "serviceNotAvailable", "fern.claudeMissing"],
  modeNotAllowed: [400, "invalidRequest", "fern.modeNotAllowed"],
  tooManyRuns: [429, "TooManyRequests", "fern.tooManyRuns"],
  imageUnknown: [404, "itemNotFound", "fern.imageNotFound"],
  invalid: [400, "invalidRequest", "fern.invalidOnDevice"],
  taskUnknown: [404, "itemNotFound", "fern.taskNotFound"],
  permissionUnknown: [404, "itemNotFound", "fern.permissionNotFound"],
  // Ende-zu-Ende-Bestätigung: der Begleiter hat die Unterschrift des Browsers nicht angenommen
  signatureNoKeys: [403, "signatureNoKeys", "fern.signatureNoKeys"],
  signatureRequired: [403, "signatureRequired", "fern.signatureRequired"],
  signatureKeyUnknown: [403, "signatureKeyUnknown", "fern.signatureKeyUnknown"],
  signatureInvalid: [403, "signatureInvalid", "fern.signatureInvalid"],
  signatureExpired: [403, "signatureExpired", "fern.signatureExpired"],
  signatureReplay: [409, "signatureReplay", "fern.signatureReplay"],
  keyInvalid: [400, "invalidRequest", "fern.keyInvalid"],
  keyUnknown: [404, "itemNotFound", "fern.keyNotFound"],
  tooManyKeys: [409, "conflict", "fern.tooManyKeys"],
};
const KID = /^[A-Za-z0-9_-]{43}$/;
const NONCE = /^[A-Za-z0-9_-]{16,64}$/;
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/;

/**
 * Unterschrift des Browsers aus dem Rumpf: nur die vier bekannten Felder in fester Form und Grösse, sonst unverändert.
 * Fehlt sie, geht der Befehl ohne sie weiter – der Begleiter lehnt dann ab (und meldet das verständlich).
 */
function sigOf(b: Record<string, unknown>): { sig?: { kid: string; ts: number; nonce: string; sig: string } } {
  const s = b.sig;
  if (s === undefined || s === null) return {};
  const o = (typeof s === "object" && !Array.isArray(s) ? s : {}) as Record<string, unknown>;
  if (typeof o.kid !== "string" || !KID.test(o.kid) || typeof o.ts !== "number" || !Number.isSafeInteger(o.ts) || o.ts <= 0
    || typeof o.nonce !== "string" || !NONCE.test(o.nonce) || typeof o.sig !== "string" || !SIGNATURE.test(o.sig)) throw BadRequest("request.missingOrInvalid", { name: "sig" });
  return { sig: { kid: o.kid, ts: o.ts, nonce: o.nonce, sig: o.sig } };
}

/** Beantwortet der Begleiter an dieser Verbindung jeden Auftrag und kennt er Schlüssel (ab Version 1.1)? */
function neuerBegleiter(version: string | undefined): boolean {
  const m = /^(\d+)\.(\d+)/.exec(version ?? "");
  return !!m && (Number(m[1]) > 1 || (Number(m[1]) === 1 && Number(m[2]) >= 1));
}
const IMAGE_REF = /^\d{1,13}-\d{1,3}(-\d{1,3})?$/;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function deviceFailure(e: unknown): GraphError {
  const m = (e as Error)?.message;
  if (m === "offline") return new GraphError(409, "conflict", "fern.deviceOffline");
  if (m === "timeout") return new GraphError(504, "gatewayTimeout", "fern.deviceTimeout");
  const code = String((e as { code?: unknown })?.code ?? "error");
  const known = DEVICE_ERRORS[code];
  if (known) return new GraphError(known[0], known[1], known[2]);
  return new GraphError(502, "serviceNotAvailable", "fern.deviceError", { code: code.replace(/[^\w.-]/g, "").slice(0, 40) || "error" });
}

function body(req: FastifyRequest): Record<string, unknown> {
  const b = req.body;
  if (b === undefined || b === null || b === "") return {};
  if (typeof b !== "object" || Array.isArray(b)) throw BadRequest("request.bodyNotObject");
  return b as Record<string, unknown>;
}

const iso = (ms?: number) => (ms ? new Date(ms).toISOString() : null);

/** Anzeigename eines Projekts aus seiner ID (kodierter Pfad "C--Users-alex" -> "alex") */
const projectName = (pid: string) => pid.split("-").filter(Boolean).pop() ?? pid;

/** Meldung aufs Handy zu einem Lauf-Ereignis (nur Freigabe nötig / Ende); undefined = keine Meldung */
export function pushFor(run: Run, type: string, data: Record<string, unknown>): ((lang: "de" | "en") => PushMessage) | undefined {
  const url = `/sitzungen?d=${encodeURIComponent(run.deviceId)}&p=${encodeURIComponent(run.projectId)}${run.sessionId ? `&s=${encodeURIComponent(run.sessionId)}` : ""}`;
  const tag = `fern-${run.sessionId ?? run.id}`;
  const p = projectName(run.projectId);
  if (type === "permission") {
    const tool = String(data.tool ?? "").slice(0, 60);
    return (l) => ({
      title: tool === "AskUserQuestion" ? (l === "de" ? "Claude Code fragt" : "Claude Code asks")
        : tool === "ExitPlanMode" ? (l === "de" ? "Plan zur Freigabe" : "Plan for approval")
          : (l === "de" ? `Freigabe nötig: ${tool}` : `Permission needed: ${tool}`),
      body: l === "de" ? `${p} · Tippen zum Antworten` : `${p} · Tap to answer`,
      url, tag,
    });
  }
  if (type === "end") {
    const ok = data.reason === "done";
    if (data.reason === "cancelled") return undefined;
    return (l) => ({ title: ok ? (l === "de" ? "Claude Code ist fertig" : "Claude Code is done") : (l === "de" ? "Claude Code: mit Fehler beendet" : "Claude Code: ended with an error"), body: p, url, tag });
  }
  return undefined;
}

// ---------------------------------------------------------------- Ausgabe

function deviceOut(d: Device) {
  const r = fernRelay();
  return {
    id: d.id,
    displayName: d.displayName,
    platform: d.platform,
    version: d.version ?? null,
    online: r.online(d.id),
    activeRuns: r.activeRuns(d.id).length,
    lastSeenDateTime: r.online(d.id) ? new Date().toISOString() : (d.lastSeenDateTime ?? null),
    createdDateTime: d.createdDateTime,
  };
}

const runOut = (r: Run) => ({
  id: r.id,
  projectId: r.projectId,
  sessionId: r.sessionId ?? null,
  state: r.state,
  createdDateTime: iso(r.createdAt),
  endedDateTime: iso(r.endedAt),
  pendingPermissions: r.permissions.size,
});

/** Antwort als Server-Sent Events öffnen; liefert send/close und meldet das Schliessen der Gegenseite. */
function openSse(req: FastifyRequest, reply: FastifyReply, onClose: () => void, beendet?: () => Promise<boolean>) {
  reply.hijack();
  const raw = reply.raw;
  raw.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no", "request-id": req.id, connection: "keep-alive" });
  let open = true;
  const ping = setInterval(() => { if (open) raw.write(": ping\n\n"); }, PING_MS);
  ping.unref();
  // Ströme der Oberfläche hängen an einer Anmeldung: endet sie (Abmelden, Back-Channel-Logout), schliesst der Strom,
  // statt bis zum Ende des Laufs weiter Ereignisse zu liefern.
  const pruef = beendet ? setInterval(() => { void beendet().then((x) => { if (x) close(); }, () => undefined); }, ABMELDE_PRUEFUNG_MS) : undefined;
  pruef?.unref();
  const close = () => {
    if (!open) return;
    open = false;
    clearInterval(ping);
    clearInterval(pruef);
    raw.end();
  };
  raw.on("close", () => {
    open = false;
    clearInterval(ping);
    clearInterval(pruef);
    onClose();
  });
  const send = (event: string, data: unknown, id?: number) => {
    if (!open) return;
    raw.write(`${id !== undefined ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  raw.write(": offen\n\n");
  return { send, close, get open() { return open; } };
}

// ---------------------------------------------------------------- Routen

export async function fernRoutes(app: FastifyInstance) {
  const L: FernLog = (msg, extra) => {
    if (log) return log(msg, extra);
    if (/abgelehnt|fehler/.test(msg)) app.log.warn(extra ?? {}, msg);
    else app.log.info(extra ?? {}, msg);
  };
  const relay = () => {
    const r = fernRelay();
    r.setLog(L);
    return r;
  };

  /** Aufrufer der Oberfläche: delegiert, freigeschaltet, keine Vertretung, ggf. starke Anmeldung. */
  async function fernCaller(req: FastifyRequest): Promise<Caller> {
    const c = await authenticate(req);
    if (c.claims?.impersonator !== undefined) {
      L("fern abgelehnt", { userId: c.id, grund: "vertretung" });
      throw new GraphError(403, "ErrorAccessDenied", "fern.impersonationDenied");
    }
    ownerOnly(c); // dieselbe Sperre wie bei den weiteren Mailkonten: keine Anwendung, keine Vertretung
    // nur aus der Oberfläche: ein Token eines angebundenen MCP-Clients (Connector) darf keinen Rechner steuern
    if (!fromTrustedClient(c)) {
      L("fern abgelehnt", { userId: c.id, grund: "client nicht vertraut" });
      throw new GraphError(403, "ErrorAccessDenied", "auth.clientNotTrusted");
    }
    if (!fernErlaubt(c.username)) {
      L("fern abgelehnt", { userId: c.id, grund: "nicht freigeschaltet" });
      throw new GraphError(403, "ErrorAccessDenied", "fern.notEnabled");
    }
    if (fernConfig.mfaPflicht && !starkAngemeldet(c.claims as Record<string, unknown>)) {
      L("fern abgelehnt", { userId: c.id, grund: "keine starke anmeldung" });
      throw new GraphError(403, "ErrorAccessDenied", "fern.mfaRequired");
    }
    return c;
  }

  /** Gerät des Aufrufers; fremde und unbekannte Geräte sind gleichermassen 404. */
  async function ownDevice(c: Caller, id: string): Promise<Device> {
    if (!UUID.test(id)) throw NotFound("fern.deviceNotFound");
    const d = await getDevice(c.id, id);
    if (!d || d.userId !== c.id) throw NotFound("fern.deviceNotFound");
    return d;
  }

  function ownRun(c: Caller, d: Device, rid: string): Run {
    const r = UUID.test(rid) ? fernRelay().runs.get(rid) : undefined;
    if (!r || r.userId !== c.id || r.deviceId !== d.id) throw NotFound("fern.runNotFound");
    return r;
  }

  /** Begleiter: Geräte-Token prüfen (nur als Hash bekannt). */
  async function deviceAuth(req: FastifyRequest): Promise<Device> {
    const h = req.headers.authorization;
    const token = h?.startsWith("Bearer ") ? h.slice(7).trim() : "";
    const d = token ? await deviceByToken(token) : undefined;
    if (!d) {
      L("fern abgelehnt", { grund: "geraete-token ungueltig", ip: req.ip });
      throw Unauthorized("fern.deviceTokenInvalid");
    }
    if (!fernErlaubt(d.username)) {
      L("fern abgelehnt", { userId: d.userId, deviceId: d.id, grund: "nicht freigeschaltet" });
      throw new GraphError(403, "ErrorAccessDenied", "fern.notEnabled");
    }
    // optionales Höchstalter (FERN_GERAET_MAX_TAGE): danach gilt das Token nicht mehr, der Begleiter muss neu gekoppelt werden
    const max = fernConfig.geraetMaxMs;
    if (max > 0 && Date.now() - Date.parse(d.createdDateTime) > max) {
      L("fern abgelehnt", { userId: d.userId, deviceId: d.id, grund: "geraete-token zu alt" });
      throw Unauthorized("fern.deviceTokenInvalid");
    }
    return d;
  }

  const s = (summary: string) => ({ schema: { summary, tags: [TAG], security } });
  const hidden = { schema: { hide: true } };

  // ---- Geräte

  app.get("/v1.0/me/companions", s("List own paired companion devices"), async (req) => {
    const c = await fernCaller(req);
    return { value: (await listDevices(c.id)).map(deviceOut) };
  });

  app.post("/v1.0/me/companions/pairingCodes", s("Create a one-time pairing code for a companion device"), async (req, reply) => {
    const c = await fernCaller(req);
    if ((await listDevices(c.id)).length >= fernConfig.maxGeraete) throw new GraphError(409, "conflict", "fern.tooManyDevices", { max: fernConfig.maxGeraete });
    const p = await createPairingCode(c.id, c.username, fernConfig.koppelcodeMs);
    L("fern koppelcode erzeugt", { userId: c.id });
    return reply.code(201).send({ code: p.code, expiresDateTime: new Date(p.expires).toISOString(), serverUrl: config.publicUrl.replace(/\/+$/, "") });
  });

  app.delete<{ Params: { id: string } }>("/v1.0/me/companions/:id", s("Remove a companion device and revoke its token"), async (req, reply) => {
    const c = await fernCaller(req);
    const d = await ownDevice(c, req.params.id);
    await deleteDevice(d);
    relay().revoke(d.id, !neuerBegleiter(relay().connection(d.id)?.version));
    L("fern getrennt", { userId: c.id, deviceId: d.id, grund: "entfernt" });
    return reply.code(204).send();
  });

  // ---- Meldungen aufs Handy (Web Push)

  app.get("/v1.0/me/companions/push", s("Web push settings for remote sessions"), async (req) => {
    const c = await fernCaller(req);
    return { enabled: pushConfig.enabled, publicKey: pushConfig.publicKey, subscriptions: pushConfig.enabled ? (await listSubscriptions(c.id)).length : 0 };
  });

  app.post("/v1.0/me/companions/push/subscriptions", s("Subscribe this browser to web push for remote sessions"), async (req, reply) => {
    const c = await fernCaller(req);
    if (!pushConfig.enabled) throw new GraphError(501, "notSupported", "fern.pushDisabled");
    const b = body(req);
    const sub = validSubscription(b);
    if (!sub) throw BadRequest("request.missingOrInvalid", { name: "subscription" });
    if ((await listSubscriptions(c.id)).length >= 20) throw new GraphError(409, "conflict", "fern.tooManyPushSubscriptions");
    await saveSubscription(c.id, sub, b.lang === "en" ? "en" : "de");
    L("fern push abo", { userId: c.id, host: new URL(sub.endpoint).hostname });
    return reply.code(201).send({ ok: true });
  });

  app.post("/v1.0/me/companions/push/subscriptions/remove", s("Remove a web push subscription"), async (req, reply) => {
    const c = await fernCaller(req);
    const b = body(req);
    if (typeof b.endpoint !== "string" || b.endpoint.length > 2000) throw BadRequest("request.missingOrInvalid", { name: "endpoint" });
    await removeSubscription(c.id, b.endpoint);
    return reply.code(204).send();
  });

  app.post("/v1.0/me/companions/push/test", s("Send a test notification to own subscriptions"), async (req) => {
    const c = await fernCaller(req);
    if (!pushConfig.enabled) throw new GraphError(501, "notSupported", "fern.pushDisabled");
    const sent = await sendPush(c.id, (l) => ({ title: l === "de" ? "IdiotenCloud" : "IdiotenCloud", body: l === "de" ? "Meldungen für Meine Sitzungen sind eingeschaltet." : "Notifications for My sessions are on.", url: "/sitzungen", tag: "fern-test" }), L);
    return { sent };
  });

  // ---- Projekte, Sitzungen, Verlauf (vom Gerät, nichts wird gespeichert)

  app.get<{ Params: { id: string } }>("/v1.0/me/companions/:id/projects", s("Projects and sessions on a companion device"), async (req) => {
    const c = await fernCaller(req);
    const d = await ownDevice(c, req.params.id);
    try {
      const data = await relay().request<Record<string, unknown>>(d.id, { op: "list" });
      return { value: Array.isArray(data?.projects) ? data.projects : [], claude: data?.claude ?? null };
    } catch (e) { throw deviceFailure(e); }
  });

  app.get<{ Params: { id: string; pid: string; sid: string }; Querystring: { top?: string } }>("/v1.0/me/companions/:id/projects/:pid/sessions/:sid/messages", s("Messages of a session on a companion device"), async (req) => {
    const c = await fernCaller(req);
    const d = await ownDevice(c, req.params.id);
    if (!PROJECT.test(req.params.pid)) throw NotFound("fern.projectNotFound");
    if (!UUID.test(req.params.sid)) throw NotFound("fern.sessionNotFound");
    // ?top=n: so viele der neuesten Nachrichten (ältere nachladen), 50–5000
    const top = req.query.top === undefined ? undefined : Number(req.query.top);
    if (top !== undefined && (!Number.isInteger(top) || top < 50 || top > 5000)) throw BadRequest("request.missingOrInvalid", { name: "top" });
    try {
      const data = await relay().request<Record<string, unknown>>(d.id, { op: "history", projectId: req.params.pid, sessionId: req.params.sid.toLowerCase(), ...(top ? { max: top } : {}) }, 60_000);
      return { value: Array.isArray(data?.messages) ? data.messages : [], truncated: !!data?.truncated, context: data?.context ?? null };
    } catch (e) { throw deviceFailure(e); }
  });

  app.get<{ Params: { id: string; pid: string; sid: string; tid: string } }>("/v1.0/me/companions/:id/projects/:pid/sessions/:sid/tasks/:tid/output", s("Interim output of a background task of a session"), async (req) => {
    const c = await fernCaller(req);
    const d = await ownDevice(c, req.params.id);
    if (!PROJECT.test(req.params.pid)) throw NotFound("fern.projectNotFound");
    if (!UUID.test(req.params.sid)) throw NotFound("fern.sessionNotFound");
    if (!TASK_ID.test(req.params.tid)) throw NotFound("fern.taskNotFound");
    try {
      const data = await relay().request<Record<string, unknown>>(d.id, { op: "taskOutput", projectId: req.params.pid, sessionId: req.params.sid.toLowerCase(), taskId: req.params.tid }, 20_000);
      return { text: typeof data?.text === "string" ? data.text : "", size: Number(data?.size) || 0, truncated: !!data?.truncated, lastModifiedDateTime: typeof data?.lastModifiedDateTime === "string" ? data.lastModifiedDateTime : null };
    } catch (e) { throw deviceFailure(e); }
  });

  app.patch<{ Params: { id: string; pid: string; sid: string } }>("/v1.0/me/companions/:id/projects/:pid/sessions/:sid",s("Rename a session on a companion device"), async (req) => {
    const c = await fernCaller(req);
    const d = await ownDevice(c, req.params.id);
    if (!PROJECT.test(req.params.pid)) throw NotFound("fern.projectNotFound");
    if (!UUID.test(req.params.sid)) throw NotFound("fern.sessionNotFound");
    const b = body(req);
    if (typeof b.title !== "string" || !b.title.trim() || b.title.length > 200) throw BadRequest("request.missingOrInvalid", { name: "title" });
    try {
      await relay().request(d.id, { op: "rename", projectId: req.params.pid, sessionId: req.params.sid.toLowerCase(), title: b.title, ...sigOf(b) }, 20_000);
    } catch (e) { throw deviceFailure(e); }
    L("fern sitzung umbenannt", { userId: c.id, deviceId: d.id });
    return { id: req.params.sid.toLowerCase(), title: b.title.trim() };
  });

  app.get<{ Params: { id: string; pid: string; sid: string; ref: string } }>("/v1.0/me/companions/:id/projects/:pid/sessions/:sid/images/:ref", s("An image of a session on a companion device"), async (req, reply) => {
    const c = await fernCaller(req);
    const d = await ownDevice(c, req.params.id);
    if (!PROJECT.test(req.params.pid)) throw NotFound("fern.projectNotFound");
    if (!UUID.test(req.params.sid)) throw NotFound("fern.sessionNotFound");
    if (!IMAGE_REF.test(req.params.ref)) throw NotFound("fern.imageNotFound");
    let data: { mediaType?: unknown; data?: unknown };
    try {
      data = await relay().request<{ mediaType?: unknown; data?: unknown }>(d.id, { op: "image", projectId: req.params.pid, sessionId: req.params.sid.toLowerCase(), ref: req.params.ref }, 30_000);
    } catch (e) { throw deviceFailure(e); }
    if (typeof data?.mediaType !== "string" || !IMAGE_TYPES.has(data.mediaType) || typeof data.data !== "string") throw NotFound("fern.imageNotFound");
    const buf = Buffer.from(data.data, "base64");
    // Inhalt einer Sitzungszeile ändert sich nie: privat zwischenspeichern
    return reply.header("content-type", data.mediaType).header("cache-control", "private, max-age=604800, immutable").header("x-content-type-options", "nosniff").send(buf);
  });

  // ---- Läufe

  app.get<{ Params: { id: string } }>("/v1.0/me/companions/:id/runs",s("Runs on a companion device"), async (req) => {
    const c = await fernCaller(req);
    const d = await ownDevice(c, req.params.id);
    const value = [...fernRelay().runs.values()].filter((r) => r.userId === c.id && r.deviceId === d.id).sort((a, b) => b.createdAt - a.createdAt).map(runOut);
    return { value };
  });

  app.post<{ Params: { id: string } }>("/v1.0/me/companions/:id/runs", { ...s("Continue a session or start a new one on a companion device"), bodyLimit: 16 * 1024 * 1024 }, async (req, reply) => {
    const c = await fernCaller(req);
    const d = await ownDevice(c, req.params.id);
    const b = body(req);
    if (typeof b.projectId !== "string" || !PROJECT.test(b.projectId)) throw BadRequest("request.missingOrInvalid", { name: "projectId" });
    let sessionId: string | undefined;
    if (b.sessionId !== undefined && b.sessionId !== null) {
      if (typeof b.sessionId !== "string" || !UUID.test(b.sessionId)) throw BadRequest("request.missingOrInvalid", { name: "sessionId" });
      sessionId = b.sessionId.toLowerCase();
    }
    const msg = b.message as { text?: unknown } | undefined;
    const text = typeof msg?.text === "string" ? msg.text : undefined;
    if (!text || !text.trim() || text.length > MAX_TEXT) throw BadRequest("request.missingOrInvalid", { name: "message.text" });
    const permissionMode = b.permissionMode === undefined || b.permissionMode === null ? "default" : b.permissionMode;
    if (typeof permissionMode !== "string" || !MODES.has(permissionMode)) throw BadRequest("request.missingOrInvalid", { name: "permissionMode" });
    let model: string | undefined;
    if (b.model !== undefined && b.model !== null && b.model !== "") {
      if (typeof b.model !== "string" || !MODEL.test(b.model)) throw BadRequest("request.missingOrInvalid", { name: "model" });
      model = b.model;
    }
    let effort: string | undefined;
    if (b.effort !== undefined && b.effort !== null && b.effort !== "") {
      if (typeof b.effort !== "string" || !EFFORTS.has(b.effort)) throw BadRequest("request.missingOrInvalid", { name: "effort" });
      effort = b.effort;
    }
    // Bilder zur Nachricht: höchstens 4, PNG/JPEG/GIF/WebP, base64, je ≤ 5 MB, zusammen ≤ 12 MB
    const imgs = (msg as { images?: unknown } | undefined)?.images;
    let images: { mediaType: string; data: string }[] | undefined;
    if (imgs !== undefined && imgs !== null) {
      const ok = Array.isArray(imgs) && imgs.length > 0 && imgs.length <= 4 && imgs.every((x) => x && typeof x === "object"
        && IMAGE_TYPES.has((x as { mediaType?: string }).mediaType ?? "") && typeof (x as { data?: unknown }).data === "string"
        && (x as { data: string }).data.length <= 7_000_000 && B64.test((x as { data: string }).data));
      if (!ok || (imgs as { data: string }[]).reduce((n, x) => n + x.data.length, 0) > 16_000_000) throw BadRequest("request.missingOrInvalid", { name: "message.images" });
      images = (imgs as { mediaType: string; data: string }[]).map((x) => ({ mediaType: x.mediaType, data: x.data }));
    }
    const sig = sigOf(b);
    const r0 = relay();
    if (!r0.online(d.id)) throw new GraphError(409, "conflict", "fern.deviceOffline");
    if (sessionId && r0.sessionBusy(d.id, sessionId)) throw new GraphError(409, "conflict", "fern.sessionBusy");
    if (!r0.canStart(d.id)) throw new GraphError(429, "TooManyRequests", "fern.tooManyRuns");
    const run = r0.createRun({ userId: c.id, deviceId: d.id, projectId: b.projectId, sessionId });
    try {
      const ack = await r0.request<{ sessionId?: string }>(d.id, { op: "start", runId: run.id, projectId: b.projectId, sessionId, text, permissionMode, model, effort, ...(images ? { images } : {}), ...sig }, 30_000);
      if (!run.sessionId && typeof ack?.sessionId === "string" && UUID.test(ack.sessionId)) run.sessionId = ack.sessionId;
    } catch (e) {
      r0.runs.delete(run.id);
      const g = deviceFailure(e);
      L(g.status >= 500 ? "fern fehler" : "fern abgelehnt", { userId: c.id, deviceId: d.id, runId: run.id, grund: g.schluessel });
      throw g;
    }
    L("fern sitzung gestartet", { userId: c.id, deviceId: d.id, runId: run.id, neu: !sessionId, modus: permissionMode });
    return reply.code(201).send(runOut(run));
  });

  app.get<{ Params: { id: string; rid: string }; Querystring: { after?: string } }>("/v1.0/me/companions/:id/runs/:rid/events", s("Events of a run as server-sent events"), async (req, reply) => {
    const c = await fernCaller(req);
    const d = await ownDevice(c, req.params.id);
    const run = ownRun(c, d, req.params.rid);
    const after = Math.max(0, Number(req.query.after ?? 0) || 0);
    let sse: ReturnType<typeof openSse> | undefined;
    const listener = (e: RunEvent) => {
      if (!sse) return;
      if (e.type === "closed") return sse.close();
      sse.send(e.type, e.data, e.seq);
      if (e.type === "end") sse.close();
    };
    sse = openSse(req, reply, () => run.listeners.delete(listener), () => sessionEnded(c.claims));
    sse.send("run", { ...runOut(run), truncated: run.truncated });
    for (const e of run.events) if (e.seq > after) sse.send(e.type, e.data, e.seq);
    if (fernRelay().ended(run)) sse.close();
    else if (sse.open) run.listeners.add(listener);
    return reply;
  });

  app.post<{ Params: { id: string; rid: string } }>("/v1.0/me/companions/:id/runs/:rid/cancel", s("Cancel a run"), async (req, reply) => {
    const c = await fernCaller(req);
    const d = await ownDevice(c, req.params.id);
    const run = ownRun(c, d, req.params.rid);
    const sig = sigOf(body(req));
    const r = relay();
    if (!r.ended(run)) {
      const conn = r.connection(d.id);
      if (!conn) r.finish(run, "cancelled", { reason: "offline" });
      else if (neuerBegleiter(conn.version)) {
        // der Begleiter prüft die Unterschrift und sagt, ob er abbricht (sonst bliebe ein abgelehnter Abbruch unbemerkt)
        try { await r.request(d.id, { op: "cancel", runId: run.id, ...sig }, 15_000); } catch (e) {
          const g = deviceFailure(e);
          L("fern abgelehnt", { userId: c.id, deviceId: d.id, runId: run.id, grund: g.schluessel });
          throw g;
        }
      } else conn.send({ op: "cancel", runId: run.id, ...sig });
    }
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string; rid: string; pid: string } }>("/v1.0/me/companions/:id/runs/:rid/permissions/:pid", s("Answer a permission request of a run"), async (req, reply) => {
    const c = await fernCaller(req);
    const d = await ownDevice(c, req.params.id);
    const run = ownRun(c, d, req.params.rid);
    const b = body(req);
    if (typeof b.decision !== "string" || !DECISIONS.has(b.decision)) throw BadRequest("request.missingOrInvalid", { name: "decision" });
    // Antworten auf eine Rückfrage (AskUserQuestion): { Fragetext: Antwort }, höchstens 8, nur Texte
    let answers: Record<string, string> | undefined;
    if (b.answers !== undefined && b.answers !== null) {
      const a = b.answers;
      const ok = typeof a === "object" && !Array.isArray(a) && Object.keys(a).length > 0 && Object.keys(a).length <= 8
        && Object.entries(a as Record<string, unknown>).every(([k, v]) => k.length > 0 && k.length <= 2000 && typeof v === "string" && v.length <= 4000);
      if (!ok || b.decision === "deny") throw BadRequest("request.missingOrInvalid", { name: "answers" });
      answers = a as Record<string, string>;
    }
    // Rückmeldung beim Ablehnen (z. B. "weiter planen: …")
    let message: string | undefined;
    if (b.message !== undefined && b.message !== null && b.message !== "") {
      if (typeof b.message !== "string" || b.message.length > 2000 || b.decision !== "deny") throw BadRequest("request.missingOrInvalid", { name: "message" });
      message = b.message;
    }
    const sig = sigOf(b);
    const pid = req.params.pid;
    const offen = PERM.test(pid) ? run.permissions.get(pid) : undefined;
    if (!offen) throw NotFound("fern.permissionNotFound");
    const r = relay();
    const conn = r.connection(d.id);
    if (!conn) throw new GraphError(409, "conflict", "fern.deviceOffline");
    run.permissions.delete(pid);
    const cmd = { op: "permission", runId: run.id, permissionId: pid, decision: b.decision, ...(answers ? { answers } : {}), ...(message ? { message } : {}), ...sig };
    if (neuerBegleiter(conn.version)) {
      // der Begleiter prüft die Unterschrift; lehnt er ab, bleibt die Frage offen und die Oberfläche erfährt den Grund
      try { await r.request(d.id, cmd, 15_000); } catch (e) {
        const g = deviceFailure(e);
        if (!r.ended(run) && g.schluessel !== "fern.permissionNotFound") run.permissions.set(pid, offen);
        L("fern abgelehnt", { userId: c.id, deviceId: d.id, runId: run.id, grund: g.schluessel });
        throw g;
      }
    } else conn.send(cmd);
    r.push(run, "permissionReplied", { id: pid, decision: b.decision });
    L("fern freigabe beantwortet", { userId: c.id, deviceId: d.id, runId: run.id, entscheidung: b.decision });
    return reply.code(204).send();
  });

  // ---- Bestätigte Browser (Ende-zu-Ende-Bestätigung). Die Liste führt der Begleiter; die Graph lagert nur wartende
  //      Schlüssel zwischen und reicht unterschriebene Änderungen durch.

  app.get<{ Params: { id: string } }>("/v1.0/me/companions/:id/keys", s("Browsers confirmed on a companion device and keys waiting for approval"), async (req) => {
    const c = await fernCaller(req);
    const d = await ownDevice(c, req.params.id);
    const conn = relay().connection(d.id);
    if (!conn) throw new GraphError(409, "conflict", "fern.deviceOffline");
    const pending = await listPendingKeys(c.id, d.id);
    // älterer Begleiter: kennt keine Schlüssel und prüft nichts
    if (!neuerBegleiter(conn.version)) return { supported: false, required: false, value: [], pending };
    try {
      const data = await relay().request<{ required?: unknown; keys?: unknown }>(d.id, { op: "keys" });
      const value = (Array.isArray(data?.keys) ? data.keys : []).slice(0, 50).flatMap((k: unknown) => {
        const o = (k ?? {}) as Record<string, unknown>;
        return typeof o.kid === "string" && KID.test(o.kid) ? [{ kid: o.kid, name: typeof o.name === "string" ? o.name.slice(0, 80) : "", addedDateTime: typeof o.addedDateTime === "string" ? o.addedDateTime.slice(0, 40) : null }] : [];
      });
      return { supported: true, required: data?.required !== false, value, pending: pending.filter((p) => !value.some((v) => v.kid === p.kid)) };
    } catch (e) { throw deviceFailure(e); }
  });

  const keyName = (v: unknown) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60) : "");

  app.post<{ Params: { id: string } }>("/v1.0/me/companions/:id/keys/pending", s("Ask for approval of this browser's key on a companion device"), async (req, reply) => {
    const c = await fernCaller(req);
    const d = await ownDevice(c, req.params.id);
    const b = body(req);
    const kid = typeof b.key === "string" ? keyId(b.key) : undefined;
    if (!kid) throw BadRequest("fern.keyInvalid");
    if (!(await addPendingKey(c.id, d.id, { kid, key: b.key as string, name: keyName(b.name) || "Browser" }))) throw new GraphError(409, "conflict", "fern.tooManyPendingKeys");
    L("fern schluessel wartet", { userId: c.id, deviceId: d.id });
    return reply.code(201).send({ kid });
  });

  app.delete<{ Params: { id: string; kid: string } }>("/v1.0/me/companions/:id/keys/pending/:kid", s("Withdraw a key waiting for approval"), async (req, reply) => {
    const c = await fernCaller(req);
    const d = await ownDevice(c, req.params.id);
    if (!KID.test(req.params.kid)) throw NotFound("fern.keyNotFound");
    await removePendingKey(c.id, d.id, req.params.kid);
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>("/v1.0/me/companions/:id/keys", s("Approve a browser key on a companion device (signed by a confirmed browser)"), async (req, reply) => {
    const c = await fernCaller(req);
    const d = await ownDevice(c, req.params.id);
    const b = body(req);
    const kid = typeof b.key === "string" ? keyId(b.key) : undefined;
    if (!kid || typeof b.name !== "string" || b.name.length > 60) throw BadRequest("fern.keyInvalid");
    try {
      // key und name unverändert: beides ist unterschrieben
      await relay().request(d.id, { op: "keyAdd", key: b.key, name: b.name, ...sigOf(b) });
    } catch (e) {
      const g = deviceFailure(e);
      L("fern abgelehnt", { userId: c.id, deviceId: d.id, grund: g.schluessel });
      throw g;
    }
    await removePendingKey(c.id, d.id, kid);
    L("fern schluessel freigegeben", { userId: c.id, deviceId: d.id });
    return reply.code(201).send({ kid });
  });

  app.post<{ Params: { id: string; kid: string } }>("/v1.0/me/companions/:id/keys/:kid/remove", s("Remove a confirmed browser from a companion device (signed)"), async (req, reply) => {
    const c = await fernCaller(req);
    const d = await ownDevice(c, req.params.id);
    if (!KID.test(req.params.kid)) throw NotFound("fern.keyNotFound");
    try {
      await relay().request(d.id, { op: "keyRemove", kid: req.params.kid, ...sigOf(body(req)) });
    } catch (e) {
      const g = deviceFailure(e);
      L("fern abgelehnt", { userId: c.id, deviceId: d.id, grund: g.schluessel });
      throw g;
    }
    L("fern schluessel entfernt", { userId: c.id, deviceId: d.id });
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------- Begleiter

  // Kopplung: Gegen das Durchprobieren schützt der Code selbst (10 Zeichen aus 32 = 50 Bit, gilt Minuten und einmal:
  // selbst 1000 Versuche je Sekunde treffen in 10 Minuten mit rund 1 : 2 Milliarden). Fehlversuche je Adresse werden
  // gezählt, aber die Zählung sperrt NIE einen gültigen Code: hinter dem Proxy teilen sich alle dieselbe Adresse, und
  // eine harte Sperre liesse jeden mit zehn falschen Codes die Kopplung für alle abschalten. Über der Grenze wird ein
  // falscher Code verzögert und mit 429 beantwortet; die Zahl gleichzeitig verzögerter Antworten ist begrenzt.
  const fails = new Map<string, { n: number; since: number }>();
  const FAIL_WINDOW = 15 * 60_000;
  const FAIL_MAX = 10;
  const FAIL_DELAY_MS = 1000;
  const FAIL_DELAY_MAX = 50;
  let delayed = 0;

  app.post("/companion/v1/pair", hidden, async (req, reply) => {
    const now = Date.now();
    const f = fails.get(req.ip);
    const b = body(req);
    const p = typeof b.code === "string" && b.code.length <= 40 ? await redeemPairingCode(b.code) : undefined;
    if (!p) {
      const x = f && now - f.since < FAIL_WINDOW ? f : { n: 0, since: now };
      x.n++;
      fails.set(req.ip, x);
      if (fails.size > 10_000) for (const [k, v] of fails) if (now - v.since > FAIL_WINDOW) fails.delete(k);
      if (x.n > FAIL_MAX) {
        L("fern abgelehnt", { grund: "kopplung gedrosselt", ip: req.ip });
        if (delayed < FAIL_DELAY_MAX) {
          delayed++;
          try { await new Promise((ok) => setTimeout(ok, pairDelayMs ?? FAIL_DELAY_MS)); } finally { delayed--; }
        }
        const e = new GraphError(429, "TooManyRequests", "fern.pairingThrottled");
        (e as GraphError & { retryAfter?: number }).retryAfter = Math.ceil((x.since + FAIL_WINDOW - now) / 1000);
        throw e;
      }
      L("fern abgelehnt", { grund: "koppelcode ungueltig", ip: req.ip });
      throw BadRequest("fern.pairingCodeInvalid");
    }
    if (!fernErlaubt(p.username)) {
      L("fern abgelehnt", { userId: p.userId, grund: "nicht freigeschaltet" });
      throw new GraphError(403, "ErrorAccessDenied", "fern.notEnabled");
    }
    if ((await listDevices(p.userId)).length >= fernConfig.maxGeraete) throw new GraphError(409, "conflict", "fern.tooManyDevices", { max: fernConfig.maxGeraete });
    const clean = (v: unknown, max: number, fallback: string) => (typeof v === "string" && v.trim() ? v.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max) : fallback);
    const { device, token } = await createDevice({
      userId: p.userId,
      username: p.username,
      displayName: clean(b.displayName, 80, "Rechner"),
      platform: clean(b.platform, 20, "unbekannt"),
      version: clean(b.version, 40, ""),
    });
    L("fern gekoppelt", { userId: p.userId, deviceId: device.id, plattform: device.platform });
    return reply.code(201).send({ deviceId: device.id, token, displayName: device.displayName });
  });

  app.get<{ Querystring: { version?: string } }>("/companion/v1/events", hidden, async (req, reply) => {
    const d = await deviceAuth(req);
    const version = typeof req.query.version === "string" ? req.query.version.replace(/[^\w.+-]/g, "").slice(0, 40) : undefined;
    await touchDevice(d, version);
    const r = relay();
    let conn: ReturnType<typeof r.attach> | undefined;
    const sse = openSse(req, reply, () => {
      if (conn && r.detach(conn)) L("fern offline", { userId: d.userId, deviceId: d.id });
    });
    conn = r.attach({ deviceId: d.id, userId: d.userId, version, send: (cmd) => sse.send("cmd", cmd), close: () => sse.close() });
    L("fern verbunden", { userId: d.userId, deviceId: d.id, version });
    sse.send("hello", { deviceId: d.id, displayName: d.displayName });
    return reply;
  });

  app.post("/companion/v1/report", { ...hidden, bodyLimit: 16 * 1024 * 1024 }, async (req) => {
    const d = await deviceAuth(req);
    void touchDevice(d).catch(() => undefined);
    const b = body(req);
    const items = Array.isArray(b.items) ? b.items : [];
    if (items.length > 2000) throw BadRequest("request.missingOrInvalid", { name: "items" });
    const r = relay();
    const unknownRuns = new Set<string>();
    for (const it of items as Record<string, unknown>[]) {
      if (!it || typeof it !== "object") continue;
      if (it.kind === "reply" && typeof it.id === "string") {
        r.reply(d.id, it.id, it.ok === true, it.data, typeof it.error === "string" ? it.error : undefined);
      } else if (it.kind === "run" && typeof it.runId === "string") {
        const run = r.runs.get(it.runId);
        if (!run || run.deviceId !== d.id) { unknownRuns.add(it.runId); continue; }
        const type = String(it.type ?? "");
        if (!EVENT_TYPES.has(type)) continue;
        let data = it.data && typeof it.data === "object" && !Array.isArray(it.data) ? (it.data as Record<string, unknown>) : {};
        if (JSON.stringify(data).length > MAX_EVENT_BYTES) data = { truncated: true, ...(typeof data.id === "string" ? { id: data.id } : {}) };
        if (type === "error") L("fern fehler", { userId: d.userId, deviceId: d.id, runId: run.id, code: typeof data.code === "string" ? data.code.slice(0, 40) : "claude" });
        const wasEnded = r.ended(run);
        r.deviceEvent(run, type, data);
        const msg = !wasEnded ? pushFor(run, type, data) : undefined;
        if (msg) void sendPush(run.userId, msg, L).catch(() => undefined);
      } else if (it.kind === "active" && Array.isArray(it.runs)) {
        // nach (Wieder-)Verbindung: Läufe, die das Gerät nicht mehr kennt, sind verloren
        const alive = new Set(it.runs.filter((x): x is string => typeof x === "string"));
        for (const run of r.activeRuns(d.id)) if (!alive.has(run.id) && Date.now() - run.createdAt > 30_000) r.finish(run, "error", { reason: "lost" });
      }
    }
    return { unknownRuns: [...unknownRuns] };
  });
}

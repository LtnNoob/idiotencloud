// Kleine IMAP-/SMTP-Server für Tests (wahlweise mit TLS und Testzertifikat für mail.test.example): echte Verbindungen
// für ImapBackend, Pool, Grenzen und SMTP, inklusive bösartiger Antworten (endlose Zeile, riesiges Literal, Tröpfeln).
import { createServer as netServer, type AddressInfo, type Server, type Socket } from "node:net";
import { createServer as tlsServer } from "node:tls";

/** Selbst signiert, nur für Tests (CN/SAN mail.test.example, gültig bis 2126). Kein Geheimnis. */
export const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBrTCCAVOgAwIBAgIUBB1HoNH4D+S3LTNqI0diS6WtcNgwCgYIKoZIzj0EAwIw
HDEaMBgGA1UEAwwRbWFpbC50ZXN0LmV4YW1wbGUwIBcNMjYxMTEwMTI0NjIwWhgP
MjEyNjEwMTcxMjQ2MjBaMBwxGjAYBgNVBAMMEW1haWwudGVzdC5leGFtcGxlMFkw
EwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEj91xe/kN+jUrHc6gmZzLkWq1nG9EXyAS
9QoEAy6h3ddSD6aeU3bc9Whmsu/YTyIvWu22E9lF8Lc2a0hH6r/dDaNxMG8wHQYD
VR0OBBYEFIRSvPt1j3xMT4LSljdncEzer/LrMB8GA1UdIwQYMBaAFIRSvPt1j3xM
T4LSljdncEzer/LrMA8GA1UdEwEB/wQFMAMBAf8wHAYDVR0RBBUwE4IRbWFpbC50
ZXN0LmV4YW1wbGUwCgYIKoZIzj0EAwIDSAAwRQIgF0e2Gf+3wdFSDkq8CKllOmn9
QHr1jJC99H/3qSgkIowCIQC0OyTfuR28AEDXWKMprSjTX0BXerMAvf1LclHE1G1Q
yQ==
-----END CERTIFICATE-----
`;
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgWHBOn+ntpGT3qnj1
nekZAYSL5daVNNSV9e3eyyCuBCGhRANCAASP3XF7+Q36NSsdzqCZnMuRarWcb0Rf
IBL1CgQDLqHd11IPpp5Tdtz1aGay79hPIi9a7bYT2UXwtzZrSEfqv90N
-----END PRIVATE KEY-----
`;

export interface Running {
  port: number;
  /** gleichzeitig offene Verbindungen (höchster Stand) und insgesamt angenommene */
  stats: { open: number; maxOpen: number; total: number };
  seen: string[];
  close(): Promise<void>;
}

function start(server: Server, sockets: Set<Socket>, stats: Running["stats"], seen: string[]): Promise<Running> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    port: (server.address() as AddressInfo).port,
    stats,
    seen,
    close: () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  })));
}

function wrap(tls: boolean, onConn: (s: Socket) => void) {
  return tls ? tlsServer({ key: TEST_KEY, cert: TEST_CERT }, onConn) : netServer(onConn);
}

export interface ImapOpts {
  tls?: boolean;
  password?: string;
  /** NAMESPACE-Antwort ohne "* NAMESPACE " (fehlt = Server kann kein NAMESPACE) */
  namespace?: string;
  /** LIST-Zeilen (ohne "* LIST ") */
  list?: string[];
  uidplus?: boolean;
  /** UIDs, die UID SEARCH liefert */
  searchUids?: number[];
  delayListMs?: number;
  /** eigenes Verhalten bei LIST (z. B. bösartig); true = erledigt */
  onList?: (s: Socket, tag: string) => boolean;
  /** Nachrichtenspeicher je Ordner: dann echte Antworten auf SELECT, UID FETCH (ganz/teilweise), UID STORE, APPEND */
  store?: Record<string, StoredMsg[]>;
}

export interface StoredMsg { uid: number; flags: string[]; source: Buffer }

/** UID-Menge ("3", "1:5,9", "1:*") gegen vorhandene UIDs */
function uidSet(set: string, all: number[]): number[] {
  const max = Math.max(0, ...all);
  const want = new Set<number>();
  for (const part of set.split(",")) {
    const [a, b] = part.split(":").map((v) => (v === "*" ? max : Number(v)));
    for (let u = Math.min(a, b ?? a); u <= Math.max(a, b ?? a); u++) want.add(u);
  }
  return all.filter((u) => want.has(u));
}

/** IMAP-Attrappe: LOGIN, CAPABILITY, NAMESPACE, LIST/LSUB, SELECT, STATUS, APPEND (Literal), UID SEARCH, LOGOUT. */
export function fakeImap(o: ImapOpts = {}): Promise<Running> {
  const sockets = new Set<Socket>();
  const stats = { open: 0, maxOpen: 0, total: 0 };
  const seen: string[] = [];
  const caps = ["IMAP4rev1", ...(o.namespace ? ["NAMESPACE"] : []), ...(o.uidplus ? ["UIDPLUS"] : [])].join(" ");
  const server = wrap(!!o.tls, (s: Socket) => {
    sockets.add(s);
    stats.total++;
    stats.open++;
    stats.maxOpen = Math.max(stats.maxOpen, stats.open);
    s.on("close", () => { sockets.delete(s); stats.open--; });
    s.on("error", () => undefined);
    s.write(`* OK [CAPABILITY ${caps}] Attrappe bereit\r\n`);
    let buf = Buffer.alloc(0);
    let literal: { n: number; tag: string; box: string; flags: string[] } | undefined;
    let selected = "";
    const box = () => o.store?.[selected] ?? [];
    const fetchLine = (m: StoredMsg, seq: number, items: string) => {
      const parts = [`UID ${m.uid}`, `FLAGS (${m.flags.join(" ")})`, `INTERNALDATE "10-Nov-2026 10:00:00 +0000"`, `RFC822.SIZE ${m.source.length}`];
      let lit: Buffer | undefined;
      let key = "";
      const partial = /BODY\.PEEK\[\]<(\d+)\.(\d+)>/i.exec(items);
      if (partial) { const s0 = Number(partial[1]); lit = m.source.subarray(s0, s0 + Number(partial[2])); key = `BODY[]<${s0}>`; }
      else if (/BODY\.PEEK\[\](?!<)/i.test(items)) { lit = m.source; key = "BODY[]"; }
      const head = `* ${seq} FETCH (${parts.join(" ")}${lit ? ` ${key} {${lit.length}}\r\n` : ")\r\n"}`;
      s.write(head);
      if (lit) { s.write(lit); s.write(")\r\n"); }
    };
    s.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (literal) {
          if (buf.length < literal.n + 2) return;
          const raw = buf.subarray(0, literal.n).toString("latin1");
          buf = buf.subarray(literal.n + 2);
          const { tag, box, flags: literal_flags } = literal;
          literal = undefined;
          seen.push(`APPEND-DATA ${box} ${/^message-id:\s*(\S+)/im.exec(raw)?.[1] ?? ""}`);
          let newUid = 41;
          if (o.store) {
            const list = (o.store[box] ??= []);
            newUid = Math.max(40, ...list.map((m) => m.uid)) + 1;
            list.push({ uid: newUid, flags: literal_flags, source: Buffer.from(raw, "latin1") });
          }
          s.write(o.uidplus ? `${tag} OK [APPENDUID 1 ${newUid}] gespeichert\r\n` : `${tag} OK gespeichert\r\n`);
          continue;
        }
        const i = buf.indexOf("\r\n");
        if (i < 0) return;
        const line = buf.subarray(0, i).toString("utf8");
        buf = buf.subarray(i + 2);
        const [tag, cmdRaw, ...rest] = line.split(" ");
        let cmd = (cmdRaw ?? "").toUpperCase();
        let args = rest;
        if (cmd === "UID") { cmd = `UID ${(rest[0] ?? "").toUpperCase()}`; args = rest.slice(1); }
        const parsed = (args.join(" ").match(/"(?:[^"\\]|\\.)*"|\S+/g) ?? []).map((a) => a.replace(/^"|"$/g, ""));
        seen.push(cmd === "LOGIN" ? "LOGIN ***" : `${cmd} ${parsed.join(" ")}`.trim());
        const ok = (extra = "") => s.write(`${extra}${tag} OK erledigt\r\n`);
        switch (cmd) {
          case "CAPABILITY": ok(`* CAPABILITY ${caps}\r\n`); break;
          case "LOGIN":
            if (parsed[1] === (o.password ?? "geheim")) s.write(`${tag} OK [CAPABILITY ${caps}] angemeldet\r\n`);
            else s.write(`${tag} NO [AUTHENTICATIONFAILED] Authentication failed.\r\n`);
            break;
          case "NAMESPACE": ok(`* NAMESPACE ${o.namespace}\r\n`); break;
          case "LIST":
            if (parsed[1] === "") { ok('* LIST (\\Noselect) "/" ""\r\n'); break; }
            if (o.onList?.(s, tag)) break;
            setTimeout(() => ok((o.list ?? ['(\\HasNoChildren) "/" INBOX']).map((l) => `* LIST ${l}\r\n`).join("")), o.delayListMs ?? 0);
            break;
          case "LSUB": ok(); break;
          case "SELECT": case "EXAMINE": {
            selected = parsed[0];
            const n = o.store ? box().length : 1;
            const next = Math.max(49, ...box().map((m) => m.uid)) + 1;
            s.write(`* ${n} EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY 1] u\r\n* OK [UIDNEXT ${next}] n\r\n* FLAGS (\\Seen \\Flagged \\Answered \\Draft $Forwarded)\r\n${tag} OK [READ-WRITE] gewählt\r\n`);
            break;
          }
          case "STATUS": {
            const list = o.store?.[parsed[0]];
            ok(`* STATUS "${parsed[0]}" (UIDVALIDITY 1 MESSAGES ${list ? list.length : 1} UNSEEN ${list ? list.filter((m) => !m.flags.includes("\\Seen")).length : 0})\r\n`);
            break;
          }
          case "UID SEARCH": {
            if (!o.store) { ok(`* SEARCH ${(o.searchUids ?? []).join(" ")}\r\n`); break; }
            const all = box().map((m) => m.uid);
            const iu = parsed.findIndex((a) => a.toUpperCase() === "UID");
            const hits = iu >= 0 ? uidSet(parsed[iu + 1], all) : parsed.some((a) => a.toUpperCase() === "HEADER") ? (o.searchUids ?? []) : all;
            ok(`* SEARCH ${hits.join(" ")}\r\n`);
            break;
          }
          case "UID FETCH": {
            const list = box();
            const items = args.slice(1).join(" ");
            for (const u of uidSet(parsed[0], list.map((m) => m.uid))) fetchLine(list.find((m) => m.uid === u)!, list.findIndex((m) => m.uid === u) + 1, items);
            ok();
            break;
          }
          case "UID STORE": {
            const list = box();
            const op = (parsed[1] ?? "").toUpperCase();
            const fl = args.slice(2).join(" ").replace(/[()]/g, "").split(/\s+/).filter(Boolean);
            for (const u of uidSet(parsed[0], list.map((m) => m.uid))) {
              const m = list.find((y) => y.uid === u)!;
              if (op.startsWith("+")) for (const x of fl) { if (!m.flags.includes(x)) m.flags.push(x); }
              else if (op.startsWith("-")) m.flags = m.flags.filter((x) => !fl.includes(x));
              if (!op.includes("SILENT")) s.write(`* ${list.indexOf(m) + 1} FETCH (UID ${u} FLAGS (${m.flags.join(" ")}))\r\n`);
            }
            ok();
            break;
          }
          case "APPEND": {
            const m = /\{(\d+)\}$/.exec(line);
            if (!m) { s.write(`${tag} BAD kein Literal\r\n`); break; }
            literal = { n: Number(m[1]), tag, box: parsed[0], flags: (/\(([^)]*)\)/.exec(line)?.[1] ?? "").split(/\s+/).filter(Boolean) };
            s.write("+ weiter\r\n");
            break;
          }
          case "LOGOUT": s.write(`* BYE tschüss\r\n${tag} OK erledigt\r\n`); s.end(); break;
          default: ok();
        }
      }
    });
  });
  return start(server, sockets, stats, seen);
}

export interface SmtpOpts {
  tls?: boolean;
  /** "auth": bietet AUTH PLAIN an; "noauth": bietet keine Anmeldung an; "endless": endlose EHLO-Zeile */
  mode: "auth" | "noauth" | "endless";
}

/** SMTP-Attrappe (direktes TLS wie Port 465 oder Klartext). */
export function fakeSmtp(o: SmtpOpts): Promise<Running> {
  const sockets = new Set<Socket>();
  const stats = { open: 0, maxOpen: 0, total: 0 };
  const seen: string[] = [];
  const server = wrap(!!o.tls, (s: Socket) => {
    sockets.add(s);
    stats.total++;
    stats.open++;
    s.on("close", () => { sockets.delete(s); stats.open--; });
    s.on("error", () => undefined);
    s.write("220 mail.test.example ESMTP Attrappe\r\n");
    let buf = "";
    let flood: NodeJS.Timeout | undefined;
    s.on("close", () => flood && clearInterval(flood));
    s.on("data", (d: Buffer) => {
      buf += d.toString("latin1");
      let i: number;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const cmd = line.split(" ")[0].toUpperCase();
        seen.push(cmd === "AUTH" ? "AUTH ***" : line);
        if (cmd === "EHLO" || cmd === "HELO") {
          if (o.mode === "endless") {
            // Zeile ohne Ende, in Stücken (wie ein Angreifer, der den Speicher füllen will)
            s.write("250-");
            flood = setInterval(() => { if (!s.destroyed) s.write("A".repeat(16 * 1024)); }, 5);
          } else if (o.mode === "auth") s.write("250-mail.test.example\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 1000000\r\n");
          else s.write("250-mail.test.example\r\n250 SIZE 1000000\r\n");
        } else if (cmd === "AUTH") {
          s.write(o.mode === "auth" ? "235 2.7.0 angemeldet\r\n" : "502 5.5.1 AUTH nicht angeboten\r\n");
        } else if (cmd === "QUIT") { s.write("221 tschüss\r\n"); s.end(); }
        else s.write("250 OK\r\n");
      }
    });
  });
  return start(server, sockets, stats, seen);
}

// ImapAcl gegen einen kleinen IMAP-Attrappen-Server (RFC 4314: GETACL/SETACL/DELETEACL über imapflow).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { ImapAcl, readAcl } from "../lifecycle/imapacl.js";

function fakeImap() {
  const seen: string[] = [];
  const acl: Record<string, Record<string, string>> = { INBOX: { "alex@wolke.example": "lrswipkte" }, Sent: {} };
  const sockets = new Set<Socket>();
  const server = createServer((s: Socket) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
    s.write("* OK [CAPABILITY IMAP4rev1 ACL] Attrappe bereit\r\n");
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const [tag, cmdRaw, ...rest] = line.split(" ");
        const cmd = (cmdRaw ?? "").toUpperCase();
        const args = (rest.join(" ").match(/"(?:[^"\\]|\\.)*"|\S+/g) ?? []).map((a) => a.replace(/^"|"$/g, ""));
        seen.push(cmd === "LOGIN" ? "LOGIN ***" : line.replace(/^\S+ /, ""));
        const ok = (extra = "") => s.write(`${extra}${tag} OK erledigt\r\n`);
        switch (cmd) {
          case "CAPABILITY": ok("* CAPABILITY IMAP4rev1 ACL\r\n"); break;
          case "LOGIN": args[1] === "geheim" ? s.write(`${tag} OK [CAPABILITY IMAP4rev1 ACL] angemeldet\r\n`) : s.write(`${tag} NO [AUTHENTICATIONFAILED] falsch\r\n`); break;
          case "LIST":
            if (args[1] === "") {
              ok('* LIST (\\Noselect) "/" ""\r\n'); // Trennzeichen-Abfrage (ohne NAMESPACE)
              break;
            }
            ok('* LIST (\\HasNoChildren) "/" INBOX\r\n* LIST (\\HasNoChildren) "/" "Sent"\r\n* LIST (\\HasNoChildren) "/" "Archiv/&AMQ-lter"\r\n* LIST (\\Noselect \\HasChildren) "/" Shared\r\n* LIST (\\HasNoChildren) "/" "Shared/x@wolke.example/INBOX"\r\n');
            break;
          case "GETACL": {
            const box = args[0];
            const ids = Object.entries(acl[box] ?? {}).map(([k, v]) => `"${k}" ${v}`).join(" ");
            ok(`* ACL "${box}" "info@wolke.example" lrswipkxtea${ids ? " " + ids : ""}\r\n`);
            break;
          }
          case "SETACL": (acl[args[0]] ??= {})[args[1]] = args[2]; ok(); break;
          case "DELETEACL": delete acl[args[0]]?.[args[1]]; ok(); break;
          case "LOGOUT": s.write(`* BYE tschüss\r\n${tag} OK erledigt\r\n`); s.end(); break;
          default: ok();
        }
      }
    });
  });
  return { server, seen, acl, sockets };
}

test("ImapAcl: Ordner ohne fremde geteilte (Shared/), GETACL lesen, SETACL/DELETEACL schreiben, App-Passwort freigeben", async () => {
  const f = fakeImap();
  await new Promise<void>((r) => f.server.listen(0, "127.0.0.1", r));
  const port = (f.server.address() as AddressInfo).port;
  let released = 0;
  const a = new ImapAcl("127.0.0.1", port, async (owner) => ({ user: owner, pass: "geheim", release: async () => { released++; } }));
  try {
    const s = await a.open("info@wolke.example");
    const folders = await s.folders();
    assert.deepEqual(folders.map((x) => x.path), ["INBOX", "Sent", "Archiv/Älter"], f.seen.join(" | "));
    assert.equal(folders[2].raw, "Archiv/&AMQ-lter"); // Befehle mit dem Namen wie gelistet (mUTF-7)
    const m = await readAcl(s);
    assert.deepEqual(m.INBOX, { "info@wolke.example": "lrswipkxtea", "alex@wolke.example": "lrswipkte" });
    await s.set(folders[2], "eva.adam@wolke.example", "lrswipkxte");
    await s.remove(folders[0], "alex@wolke.example");
    await s.close();
    assert.equal(f.acl["Archiv/&AMQ-lter"]["eva.adam@wolke.example"], "lrswipkxte");
    assert.deepEqual(f.acl.INBOX, {});
    assert.ok(f.seen.includes('SETACL "Archiv/&AMQ-lter" "eva.adam@wolke.example" "lrswipkxte"'), f.seen.join(" | "));
    assert.equal(released, 1);

    // falsche Anmeldung: Fehler mit Postfach, App-Passwort trotzdem freigegeben, keine hängende Verbindung
    const b = new ImapAcl("127.0.0.1", port, async (owner) => ({ user: owner, pass: "falsch", release: async () => { released++; } }));
    await assert.rejects(b.open("admin@wolke.example"), /IMAP-Anmeldung als admin@wolke\.example fehlgeschlagen/);
    assert.equal(released, 2);
  } finally {
    for (const s of f.sockets) s.destroy();
    f.server.close();
  }
});

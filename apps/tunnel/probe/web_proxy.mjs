// Probe der Cloud-PC-Seite der Oberflaeche: ein Eingang wie spaeter hinter Cloudflare.
//   /tunnel/v1/...                           -> das echte Relais der Graph (dist/tunnel/relay.js), mit Origin-Pruefung
//   POST /api/graph/v1.0/me/tunnel/tickets   -> festes Probe-Ticket (statt Anmeldung + Graph)
//   alles andere                             -> die gebaute Oberflaeche (next, AUTH_MODE=dev)
// Auf <port>+1 antwortet eine Attrappe allen uebrigen Graph-Aufrufen der Oberflaeche mit 404.
// Aufruf: node web_proxy.mjs <pfad zu apps/graph/dist> <port> <port der oberflaeche> <tor-token> <ticket> <oeffentlicher schluessel des pfoertners>
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [dist, port, nextPort, torToken, ticket, torOeffentlich] = process.argv.slice(2);
const { TunnelRelay } = await import(pathToFileURL(path.join(dist, "tunnel", "relay.js")).href);
const relay = new TunnelRelay({
  ticket: async (t) => (t === ticket ? { userId: "probe", username: "probe" } : undefined),
  tor: (t) => t === torToken,
  origins: new Set([`http://127.0.0.1:${port}`]),
  log: (msg, extra) => console.error(`GR ${msg} ${JSON.stringify(extra ?? {})}`),
});
http.createServer((q, s) => {
  if (q.method === "POST" && q.url === "/api/graph/v1.0/me/tunnel/tickets") {
    s.writeHead(201, { "content-type": "application/json" });
    s.end(JSON.stringify({ ticket, expiresDateTime: new Date(Date.now() + 30_000).toISOString(), path: "/tunnel/v1/klient", gateOnline: relay.torOnline, gatePublicKey: torOeffentlich }));
    return;
  }
  const p = http.request({ host: "127.0.0.1", port: nextPort, method: q.method, path: q.url, headers: q.headers }, (r) => {
    s.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(s);
  });
  p.on("error", () => { if (!s.headersSent) s.writeHead(502); s.end(); });
  q.pipe(p);
}).on("upgrade", (q, sock, head) => { if (!relay.handleUpgrade(q, sock, head)) sock.destroy(); })
  .listen(Number(port), "127.0.0.1", () => console.error(`GR eingang lauscht auf ${port}`));
http.createServer((_q, s) => {
  s.writeHead(404, { "content-type": "application/json" });
  s.end('{"error":{"code":"itemNotFound","message":"probe"}}');
}).listen(Number(port) + 1, "127.0.0.1");

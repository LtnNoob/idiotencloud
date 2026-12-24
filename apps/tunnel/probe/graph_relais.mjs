// Probe: das echte Relais der Graph (apps/graph/dist/tunnel/relay.js) allein auf einem Port, mit festen Probe-Zugängen.
// Damit laufen der echte Pförtner und der WebAssembly-Client gegen genau den Code, der später in der Graph läuft.
// Aufruf: node graph_relais.mjs <pfad zu apps/graph/dist> <port> <tor-token> <ticket>
// Das Ticket gilt hier mehrfach und ohne Origin (Node sendet keine) - nur für diese Probe.
import http from "node:http";
import { pathToFileURL } from "node:url";
import path from "node:path";

const [dist, port, torToken, ticket] = process.argv.slice(2);
const { TunnelRelay } = await import(pathToFileURL(path.join(dist, "tunnel", "relay.js")).href);
const relay = new TunnelRelay({
  ticket: async (t) => (t === ticket ? { userId: "probe", username: "probe" } : undefined),
  tor: (t) => t === torToken,
  origins: new Set(),
  originPflicht: false,
  log: (msg, extra) => console.error(`GR ${msg} ${JSON.stringify(extra ?? {})}`),
});
http.createServer((_q, s) => s.writeHead(404).end())
  .on("upgrade", (q, sock, head) => { if (!relay.handleUpgrade(q, sock, head)) sock.destroy(); })
  .listen(Number(port), "127.0.0.1", () => console.error(`GR relais der graph lauscht auf ${port}`));

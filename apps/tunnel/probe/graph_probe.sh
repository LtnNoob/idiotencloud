#!/bin/sh
# Probe: echter Pfoertner + tunnel.wasm (unter Node) gegen das Relais der Graph (statt des Probe-Relais in Go).
# Laeuft in einem node-Container; /tunnel = apps/tunnel (mit aus/ aus bauen.sh), /graph = apps/graph (mit dist/). Greppbar "WP".
A=/tunnel/aus
T=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'); TOK="tor_$T"; TICKET="probe-ticket-$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')"
t=$($A/pfoertner schluessel); TP=$(echo "$t" | awk '/^privat/{print $2}'); TO=$(echo "$t" | awk '/^oeffentlich/{print $2}')
k=$($A/pfoertner schluessel); KP=$(echo "$k" | awk '/^privat/{print $2}'); KO=$(echo "$k" | awk '/^oeffentlich/{print $2}')
mkdir -p /tmp/gp && echo "$TOK" > /tmp/gp/token && echo "$TP" > /tmp/gp/privat
cat > /tmp/gp/p.json <<EOF
{"relais":"ws://127.0.0.1:8788/tunnel/v1/tor","token_datei":"/tmp/gp/token","privat_datei":"/tmp/gp/privat","adresse":"10.99.0.1","peers":[{"oeffentlich":"$KO","adresse":"10.99.0.2"}]}
EOF
node /tunnel/probe/graph_relais.mjs /graph/dist 8788 "$TOK" "$TICKET" 2>/tmp/gp/relais.log &
sleep 1
$A/pfoertner /tmp/gp/p.json 2>/tmp/gp/pfoertner.log &
sleep 2
U="ws://127.0.0.1:8788/tunnel/v1/klient?ticket=$TICKET"
node /tunnel/probe/wasm_probe.mjs $A "$U" "$KP" "$TO" ok; echo "WP graph-relais, zugelassener schluessel: rc=$? (soll 0)"
node /tunnel/probe/wasm_probe.mjs $A "$U" neu "$TO" zu; echo "WP graph-relais, fremder schluessel: rc=$? (soll 0 = keine antwort)"
node /tunnel/probe/wasm_probe.mjs $A "ws://127.0.0.1:8788/tunnel/v1/klient?ticket=falschesticketfalschesticket" "$KP" "$TO" zu; echo "WP graph-relais, falsches ticket: rc=$? (soll 0 = keine verbindung)"
sed 's/^/WP relais-log: /' /tmp/gp/relais.log | cut -c1-200 | tail -8
sed 's/^/WP pfoertner-log: /' /tmp/gp/pfoertner.log | cut -c1-160 | tail -4

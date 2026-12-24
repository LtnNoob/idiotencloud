#!/bin/sh
# Probe des WebAssembly-Clients: startet Probe-Relais und Pfoertner (aus aus/) und laesst Node die tunnel.wasm ausfuehren.
# Laeuft in einem node-Container im Ordner apps/tunnel, nach bauen.sh. Greppbar "WP".
A=aus
paar() { $A/pfoertner schluessel; }
t=$(paar); TP=$(echo "$t" | awk '/^privat/{print $2}'); TO=$(echo "$t" | awk '/^oeffentlich/{print $2}')
k=$(paar); KP=$(echo "$k" | awk '/^privat/{print $2}'); KO=$(echo "$k" | awk '/^oeffentlich/{print $2}')
mkdir -p /tmp/wp && echo geheim > /tmp/wp/token && echo "$TP" > /tmp/wp/privat
cat > /tmp/wp/p.json <<EOF
{"relais":"ws://127.0.0.1:8787/tunnel/v1/tor","token_datei":"/tmp/wp/token","privat_datei":"/tmp/wp/privat","adresse":"10.99.0.1","peers":[{"oeffentlich":"$KO","adresse":"10.99.0.2"}]}
EOF
$A/relais-probe 127.0.0.1:8787 /tmp/wp/token 2>/tmp/wp/relais.log &
sleep 1
$A/pfoertner /tmp/wp/p.json 2>/tmp/wp/pfoertner.log &
sleep 2
echo "WP node $(node --version)"
MESSEN_MB=50 node probe/wasm_probe.mjs $A ws://127.0.0.1:8787/tunnel/v1/klient "$KP" "$TO" ok; echo "WP zugelassener schluessel: rc=$? (soll 0)"
node probe/wasm_probe.mjs $A ws://127.0.0.1:8787/tunnel/v1/klient neu "$TO" zu; echo "WP fremder schluessel: rc=$? (soll 0 = keine antwort)"
sed 's/^/WP pfoertner-log: /' /tmp/wp/pfoertner.log | cut -c1-200 | tail -6

#!/bin/sh
# Probe im echten Browser: Probe-Relais mit Testseite + Pfoertner starten, dann Chromium und Firefox (Playwright) die
# Seite oeffnen lassen. Laeuft in einem node-Container; /tunnel = apps/tunnel mit aus/ (nach bauen.sh). Greppbar "BP".
# Der Container holt Playwright und die Browser selbst (einige hundert MB).
set -e
A=/tunnel/aus; W=/tmp/bp/web
mkdir -p $W /tmp/bp/pw && cp $A/tunnel.wasm $A/tunnel.wasm.gz $A/wasm_exec.js /tunnel/probe/seite/index.html $W/
t=$($A/pfoertner schluessel); TP=$(echo "$t" | awk '/^privat/{print $2}'); TO=$(echo "$t" | awk '/^oeffentlich/{print $2}')
k=$($A/pfoertner schluessel); KP=$(echo "$k" | awk '/^privat/{print $2}'); KO=$(echo "$k" | awk '/^oeffentlich/{print $2}')
echo "labor-token" > /tmp/bp/token && echo "$TP" > /tmp/bp/privat
printf '{"privat":"%s","tor":"%s"}\n' "$KP" "$TO" > $W/labor.json
cat > /tmp/bp/p.json <<EOF
{"relais":"ws://127.0.0.1:8787/tunnel/v1/tor","token_datei":"/tmp/bp/token","privat_datei":"/tmp/bp/privat","adresse":"10.99.0.1","peers":[{"oeffentlich":"$KO","adresse":"10.99.0.2"}]}
EOF
$A/relais-probe 127.0.0.1:8787 /tmp/bp/token $W 2>/tmp/bp/relais.log &
sleep 1
$A/pfoertner /tmp/bp/p.json 2>/tmp/bp/pfoertner.log &
cd /tmp/bp/pw
npm init -y >/dev/null 2>&1
npm install --no-audit --no-fund playwright >/tmp/bp/npm.log 2>&1 || { echo "BP FEHLER npm"; tail -3 /tmp/bp/npm.log; exit 1; }
echo "BP playwright $(node -e 'console.log(require("playwright/package.json").version)')"
npx playwright install --with-deps chromium firefox >/tmp/bp/browser.log 2>&1 || { echo "BP FEHLER browser-installation"; tail -5 /tmp/bp/browser.log; exit 1; }
cp /tunnel/probe/browser_probe.mjs . && node browser_probe.mjs http://127.0.0.1:8787/ chromium firefox
echo "BP rc=$?"

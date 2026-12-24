#!/bin/sh
# Innerer Teil von bildschirm_probe.sh (laeuft im node-Container, im selben Netz wie die Container "guacd" und "rdp"):
# Oberflaeche, Relais der Graph, nachgestellter Anmeldedienst und Pfoertner starten, dann die Browser fahren. Greppbar "BS".
set -e
A=/tunnel/aus; P=/tmp/bs
mkdir -p $P/pw
t=$($A/pfoertner schluessel); TP=$(echo "$t" | awk '/^privat/{print $2}'); TO=$(echo "$t" | awk '/^oeffentlich/{print $2}')
k=$($A/pfoertner schluessel); KP=$(echo "$k" | awk '/^privat/{print $2}')
TOK="tor_$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"; TICKET="probe-ticket-$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')"
echo "$TOK" > $P/token && echo "$TP" > $P/privat
# Der interne Anmeldedienst, nachgestellt (cmd/idp-probe): zwei Benutzerstaemme, je ein Konto mit Kennwort und Einmalcode.
# Er spricht nur HTTPS mit einem selbst ausgestellten Zertifikat - genau dem vertraut der Pfoertner (ca_datei), wie im Betrieb.
KW="Ganz-Anderes-Tunnel-Wort-2026"; KWAD="Das-AD-Kennwort-der-Probe-77"
G1=$(head -c 20 /dev/urandom | base32); G2=$(head -c 20 /dev/urandom | base32)
echo "client-geheimnis-der-probe" > $P/idp.geheimnis
$A/idp-probe -lausch 127.0.0.1:8443 -name 127.0.0.1 -cert $P/idp.crt -geheimnis "$(cat $P/idp.geheimnis)" \
  -konto "tunnel/alex:$KW:$G1" -konto "tunnel/anna:$KW:$G1" -konto "ad/nordmanna:$KWAD:$G2" 2>$P/idp.log &
sleep 1
# Das Ziel verlangt die Anmeldung am Bildschirm des Rechners: der Pfoertner gibt keine Zugangsdaten mit, xrdp zeigt sein
# eigenes Anmeldefenster (so wie Windows ohne NLA seinen Anmeldebildschirm).
cat > $P/p.json <<EOF
{"relais":"ws://127.0.0.1:8080/tunnel/v1/tor","token_datei":"$P/token","privat_datei":"$P/privat","adresse":"10.99.0.1",
 "peers":[],"gaeste":4,
 "idp":{"url":"https://127.0.0.1:8443","client":"pfoertner","geheimnis_datei":"$P/idp.geheimnis","ca_datei":"$P/idp.crt","realm_tunnel":"tunnel","realm_ad":"ad"},
 "bildschirm":{"guacd":"guacd:4822","ziele":[{"name":"probe-rechner","titel":"Probe-Rechner (xrdp)","host":"rdp","port":3389,
   "anmeldung":"bildschirm","parameter":{"security":"any","ignore-cert":"true"}}]}}
EOF
for z in guacd/4822 rdp/3389; do
  i=0; until bash -c "</dev/tcp/$z" 2>/dev/null; do i=$((i+1)); [ $i -lt 120 ] || { echo "BS FEHLER: $z kommt nicht hoch"; exit 1; }; sleep 2; done
  echo "BS bereit: $z"
done
cp -r /web/.next/standalone $P/app && cp -r /web/.next/static $P/app/.next/ && cp -r /web/public /web/messages $P/app/
(cd $P/app && AUTH_MODE=dev NODE_ENV=production PORT=3000 HOSTNAME=127.0.0.1 GRAPH_URL=http://127.0.0.1:8081 WEB_SESSION_SECRET=probe-geheimnis-probe-geheimnis-0123456789 node server.js > $P/next.log 2>&1 &)
node /tunnel/probe/web_proxy.mjs /graph/dist 8080 3000 "$TOK" "$TICKET" "$TO" 2>$P/relais.log &
sleep 2
$A/pfoertner $P/p.json 2>$P/pfoertner.log &
sleep 2
grep -E 'bildschirm:|idp' $P/pfoertner.log | cut -c1-200 | head -3 | sed 's/^/BS pfoertner-start: /'
cd $P/pw
npm init -y >/dev/null 2>&1
npm install --no-audit --no-fund playwright >$P/npm.log 2>&1 || { echo "BS FEHLER npm"; tail -3 $P/npm.log; exit 1; }
npx playwright install --with-deps chromium firefox >$P/browser.log 2>&1 || { echo "BS FEHLER browser-installation"; tail -5 $P/browser.log; exit 1; }
cp /tunnel/probe/bildschirm_probe.mjs .
rc=0; PROBE_PAUSE="${PROBE_PAUSE:-75}" TUNNEL_KENNWORT="$KW" TUNNEL_GEHEIM="$G1" AD_KENNWORT="$KWAD" AD_GEHEIM="$G2" node bildschirm_probe.mjs http://127.0.0.1:8080 "$KP" "$TO" /tunnel/aus chromium firefox || rc=$?
grep -E 'bildschirm|sitzung|gast|relais' $P/pfoertner.log | cut -c1-190 | tail -14 | sed 's/^/BS pfoertner-log: /'
echo "BS anmeldedienst (probe): $(grep -c 'anmeldung .*: true' $P/idp.log) angenommene, $(grep -c 'anmeldung .*: false' $P/idp.log) abgelehnte anmeldungen"
[ $rc = 0 ] || { echo "BS next-log:"; tail -6 $P/next.log | cut -c1-220; }
exit $rc

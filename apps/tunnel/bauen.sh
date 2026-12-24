#!/bin/sh
# Baut und prueft den Tunnel. Laeuft in einem golang-Container im Ordner apps/tunnel (siehe LIESMICH.md).
# Ergebnis in aus/: pfoertner, relais-probe (Linux), tunnel.wasm + wasm_exec.js (Browser).
set -e
echo "TB go: $(go version)"
# Erster Bau ohne go.sum: Module ausdruecklich holen. Ohne das findet "go mod tidy" das Paket tun/netstack auch in einem
# alten, getrennten Modul von 2022 und bricht mit "ambiguous import" ab.
[ -f go.sum ] || go get golang.zx2c4.com/wireguard@latest github.com/coder/websocket@latest
go mod tidy
go vet ./...
GOOS=js GOARCH=wasm go vet ./cmd/wasm ./klient ./wsbind ./schluessel
echo "TB tests"
# einmal laufen lassen (der Pausen-Test allein dauert 75 Sekunden), Ausgabe gefiltert zeigen, bei Fehler das Ende ganz
rc=0; go test -count=1 -v . > /tmp/tunnel-test.log 2>&1 || rc=$?
grep -E '^(=== RUN|--- |PASS|FAIL|ok|panic|\s+tunnel_test)' /tmp/tunnel-test.log || true
[ $rc = 0 ] || { tail -40 /tmp/tunnel-test.log; exit 1; }
mkdir -p aus
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o aus/pfoertner ./cmd/pfoertner
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o aus/relais-probe ./cmd/relais-probe
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o aus/idp-probe ./cmd/idp-probe
GOOS=js GOARCH=wasm go build -trimpath -ldflags="-s -w" -o aus/tunnel.wasm ./cmd/wasm
cp "$(go env GOROOT)/lib/wasm/wasm_exec.js" aus/ 2>/dev/null || cp "$(go env GOROOT)/misc/wasm/wasm_exec.js" aus/
gzip -9 -k -f aus/tunnel.wasm
# Bildschirm-Client fuer den Browser: guacamole-common-js aus der Quelle von Apache Guacamole, gleiche Fassung wie guacd
# (guacd/bauen.sh). Kein npm-Paket eines Dritten: die Module der Quelle werden unveraendert zusammengefuegt, so wie es
# der Bau von Apache selbst tut. Diese Datei verarbeitet spaeter Tastatureingaben - deshalb Quelle mit Pruefsumme.
GV=1.6.0
GSHA=81f9fd5a7b4377fb0ee295d0d4fec92e9667f2aafaa3d0ed8937f535deabdee4   # guacamole-client-1.6.0.tar.gz, am 07.12.2026 gleich der .sha256-Datei von Apache
if ! grep -qs "guacamole-common-js $GV " aus/guacamole-common.js; then
  Q=guacamole/$GV/source/guacamole-client-$GV.tar.gz
  curl -fsSL -o /tmp/gc.tar.gz "https://downloads.apache.org/$Q" || curl -fsSL -o /tmp/gc.tar.gz "https://archive.apache.org/dist/$Q"
  IST=$(sha256sum /tmp/gc.tar.gz | cut -d' ' -f1)
  SOLL=$( (curl -fsSL "https://downloads.apache.org/$Q.sha256" || curl -fsSL "https://archive.apache.org/dist/$Q.sha256") | awk '{print $1}')
  echo "TB guacamole-client $GV sha256 ist=$IST soll(apache)=$SOLL fest=$GSHA"
  [ "$IST" = "$SOLL" ] || { echo "TB ABBRUCH: Pruefsumme guacamole-client"; exit 1; }
  [ -z "$GSHA" ] || [ "$IST" = "$GSHA" ] || { echo "TB ABBRUCH: guacamole-client weicht von der festgehaltenen Pruefsumme ab"; exit 1; }
  rm -rf /tmp/gc && mkdir /tmp/gc && tar xzf /tmp/gc.tar.gz -C /tmp/gc --strip-components=1 "guacamole-client-$GV/guacamole-common-js/src/main/webapp/modules"
  {
    echo "/* guacamole-common-js $GV - Apache Guacamole (https://guacamole.apache.org), Apache License 2.0."
    echo "   Unveraendert zusammengefuegt aus guacamole-client-$GV.tar.gz (sha256 $IST), Ordner guacamole-common-js/src/main/webapp/modules. */"
    for f in $(ls /tmp/gc/guacamole-common-js/src/main/webapp/modules/*.js | sort); do cat "$f"; echo; done
  } > aus/guacamole-common.js
fi
echo "TB gebaut: $(ls -l aus | awk 'NR>1{printf "%s=%d kB  ", $NF, $5/1024}')"

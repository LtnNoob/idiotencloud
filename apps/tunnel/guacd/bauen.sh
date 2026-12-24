#!/bin/sh
# Baut guacd (Apache Guacamole, der Teil, der RDP spricht) fuer den Pfoertner. Debian 13 hat kein Paket dafuer.
# Laeuft in einem debian:13-Container, Ordner apps/tunnel/guacd als /src eingehaengt:
#   docker run --rm -v <...>/apps/tunnel/guacd:/src -w /src debian:13 sh bauen.sh
# Ergebnis: aus/guacd-<version>-debian13.tar.gz (Inhalt: opt/guacd/...) und aus/pakete.txt (Laufzeit-Pakete fuer apt).
# Gebaut wird nur RDP: kein VNC, kein SSH, kein Telnet, kein Kubernetes, keine Aufzeichnung. FreeRDP kommt zur Laufzeit
# aus Debian (dynamisch gelinkt) - Sicherheitsupdates dafuer bringt also apt, nicht dieser Bau. Greppbar "GB".
set -e
V=1.6.0
SHA256=8bc45675da96d7b6f39728160181e3d4ff3c08f460f6d26de5805b642bf13f2b   # guacamole-server-1.6.0.tar.gz, am 07.12.2026 gleich der .sha256-Datei von Apache
export DEBIAN_FRONTEND=noninteractive
apt-get -qq update >/dev/null
apt-get -qq install -y --no-install-recommends ca-certificates curl build-essential libtool-bin \
  libcairo2-dev libjpeg62-turbo-dev libpng-dev uuid-dev libssl-dev libwebp-dev freerdp3-dev >/dev/null
echo "GB freerdp: $(dpkg-query -W -f '${Version}' freerdp3-dev)  gcc: $(gcc -dumpversion)"
cd /tmp
Q=https://downloads.apache.org/guacamole/$V/source/guacamole-server-$V.tar.gz
curl -fsSL -o g.tar.gz "$Q" || curl -fsSL -o g.tar.gz "https://archive.apache.org/dist/guacamole/$V/source/guacamole-server-$V.tar.gz"
IST=$(sha256sum g.tar.gz | cut -d' ' -f1)
SOLL=$(curl -fsSL "$Q.sha256" 2>/dev/null | awk '{print $1}' || true)
[ -n "$SOLL" ] || SOLL=$(curl -fsSL "https://archive.apache.org/dist/guacamole/$V/source/guacamole-server-$V.tar.gz.sha256" | awk '{print $1}')
echo "GB quelle sha256 ist=$IST soll(apache)=$SOLL fest=$SHA256"
[ "$IST" = "$SOLL" ] || { echo "GB ABBRUCH: Pruefsumme der Quelle stimmt nicht"; exit 1; }
[ -z "$SHA256" ] || [ "$IST" = "$SHA256" ] || { echo "GB ABBRUCH: Quelle weicht von der festgehaltenen Pruefsumme ab"; exit 1; }
tar xzf g.tar.gz && cd guacamole-server-$V
# guacamole-server baut mit -Werror. FreeRDP 3.15 markiert Funktionen als veraltet, die 1.6.0 noch benutzt (es gibt sie
# weiter) - nur diese eine Warnung darf deshalb kein Fehler sein.
./configure CFLAGS="-O2 -Wno-error=deprecated-declarations" --prefix=/opt/guacd --disable-static --with-rdp --without-vnc --without-ssh --without-telnet \
  --without-kubernetes --without-pulse --without-vorbis --without-websockets --disable-guacenc --disable-guaclog \
  --disable-kubernetes > /tmp/configure.log 2>&1 || { tail -30 /tmp/configure.log; echo "GB ABBRUCH: configure"; exit 1; }
grep -E 'RDP \.+|freerdp|Protocol support' -A0 /tmp/configure.log | sed 's/^/GB configure: /' | head -8
make -j3 > /tmp/make.log 2>&1 || { grep -E 'error' /tmp/make.log | head -20; echo "GB ABBRUCH: make"; exit 1; }
make install > /tmp/install.log 2>&1
find /opt/guacd -name '*.la' -delete; strip /opt/guacd/sbin/guacd /opt/guacd/lib/*.so* /opt/guacd/lib/freerdp*/*.so 2>/dev/null || true
echo "GB gebaut: $(/opt/guacd/sbin/guacd -v 2>&1 | head -1)"
ls /opt/guacd/lib | grep -E 'client-rdp|libguac\.so' | tr '\n' ' ' | sed 's/^/GB bibliotheken: /'; echo
# Laufzeit-Pakete: was die gebauten Dateien SELBST laden (NEEDED) und nicht mitbringen; den Rest zieht apt nach.
# (ldd nennt /lib/..., dpkg kennt die Dateien unter /usr/lib/... - deshalb der echte Pfad)
# Stand 07.12.2026: libfreerdp3-3 libfreerdp-client3-3 libwinpr3-3 libcairo2 libjpeg62-turbo libpng16-16t64 libwebp7
# libssl3t64 libuuid1 - dieselbe Liste steht im Ansible-Repo, tools/pfoertner/einrichten.sh.
P=$(for f in /opt/guacd/sbin/guacd /opt/guacd/lib/*.so; do
      for so in $(objdump -p "$f" | awk '/NEEDED/{print $2}'); do
        LD_LIBRARY_PATH=/opt/guacd/lib ldd "$f" | awk -v s="$so" '$1==s && $3 ~ /^\//{print $3}'
      done
    done | sort -u | grep -v '^/opt/guacd' | while read -r l; do r=$(readlink -f "$l"); dpkg -S "$r" 2>/dev/null || dpkg -S "/usr$r" 2>/dev/null; done | cut -d: -f1 | sort -u | grep -vE '^(libc6|libgcc-s1)$' | tr '\n' ' ')
mkdir -p /src/aus
echo "$P" > /src/aus/pakete.txt
tar czf /src/aus/guacd-$V-debian13.tar.gz -C / opt/guacd
echo "GB laufzeit-pakete: $P"
echo "GB paket: $(ls -l /src/aus/guacd-$V-debian13.tar.gz | awk '{printf "%d kB", $5/1024}') sha256=$(sha256sum /src/aus/guacd-$V-debian13.tar.gz | cut -c1-16)"
# Selbstprobe: startet, lauscht, antwortet auf "select rdp" mit der Liste seiner Parameter
# guacd laedt die RDP-Unterstuetzung erst bei "select rdp" nach und sucht sie im Bibliothekspfad - deshalb
# LD_LIBRARY_PATH (so steht es auch in der systemd-Unit auf dem Pfoertner).
apt-get -qq install -y --no-install-recommends netcat-openbsd >/dev/null 2>&1
LD_LIBRARY_PATH=/opt/guacd/lib /opt/guacd/sbin/guacd -b 127.0.0.1 -l 4822 -f > /tmp/guacd.log 2>&1 &
sleep 2
A=$(printf '6.select,3.rdp;' | nc -w 3 127.0.0.1 4822 | head -c 160)
echo "GB selbstprobe: ${A:-KEINE ANTWORT}"
case "$A" in 4.args*) echo "GB ok";; *) tail -5 /tmp/guacd.log | sed 's/^/GB guacd-log: /'; echo "GB ABBRUCH: guacd antwortet nicht wie erwartet"; exit 1;; esac

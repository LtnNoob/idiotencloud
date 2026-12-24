#!/bin/sh
# Probe des Bildschirms durch die ganze Kette, mit echten Teilen:
#   Browser (Chromium, Firefox) -> Seite /cloudpc der gebauten Oberflaeche -> tunnel.wasm -> Relais der Graph ->
#   Pfoertner -> guacd (der fuer den Pfoertner gebaute, guacd/aus) -> RDP -> ein RDP-Rechner (xrdp im Container)
# Laeuft auf einem Rechner mit Docker (Bau-Rechner). Aufruf:  sh bildschirm_probe.sh <ordner>
#   <ordner>/tunnel = apps/tunnel (mit aus/ und guacd/aus/), <ordner>/graph = apps/graph (mit dist/),
#   <ordner>/web = apps/web (gebaut mit NEXT_OUTPUT=standalone, public/cloudpc gefuellt)
# Drei Container in einem eigenen Netz; am Ende wird alles entfernt. Bilder der Bildschirme: <ordner>/tunnel/aus/bildschirm-*.png
# Greppbar "BS".
W=$(cd "$1" && pwd); N=idc-bs-$$
docker network create "$N" >/dev/null
trap 'docker rm -f "$N-rdp" "$N-guacd" >/dev/null 2>&1; docker network rm "$N" >/dev/null 2>&1' EXIT
# RDP-Rechner: xrdp, Benutzer "probe", Sitzung = ein xterm auf blauem Grund. xrdp kann kein NLA, deshalb bekommt das Ziel
# in der Probe "security": "any" (auf dem echten Windows-Rechner bleibt es bei NLA).
docker run -d --name "$N-rdp" --network "$N" --network-alias rdp debian:13 sh -c '
  export DEBIAN_FRONTEND=noninteractive
  apt-get -qq update >/dev/null && apt-get -qq install -y --no-install-recommends xrdp xorgxrdp xserver-xorg-core xserver-xorg-legacy xterm x11-xserver-utils xdotool dbus-x11 ssl-cert >/dev/null 2>&1
  useradd -m -s /bin/bash probe && echo "probe:Probe-Kennwort-123" | chpasswd
  printf "allowed_users=anybody\nneeds_root_rights=no\n" > /etc/X11/Xwrapper.config
  printf "#!/bin/sh\nxsetroot -solid \"#2060a0\"\nexec xterm -geometry 90x24+40+40 -bg \"#f0e0a0\" -fg black -fa Monospace -fs 14\n" > /etc/xrdp/startwm.sh; chmod +x /etc/xrdp/startwm.sh
  adduser xrdp ssl-cert >/dev/null 2>&1; mkdir -p /run/dbus /var/run/xrdp
  xrdp-sesman; exec xrdp --nodaemon' >/dev/null
docker run -d --name "$N-guacd" --network "$N" --network-alias guacd -v "$W/tunnel/guacd/aus":/g:ro debian:13 sh -c '
  export DEBIAN_FRONTEND=noninteractive
  apt-get -qq update >/dev/null && apt-get -qq install -y --no-install-recommends libfreerdp3-3 libfreerdp-client3-3 libwinpr3-3 libcairo2 libjpeg62-turbo libpng16-16t64 libwebp7 libssl3t64 libuuid1 >/dev/null 2>&1
  tar xzf /g/guacd-*-debian13.tar.gz -C / && LD_LIBRARY_PATH=/opt/guacd/lib exec /opt/guacd/sbin/guacd -b 0.0.0.0 -l 4822 -f -L info' >/dev/null
rc=0
docker run --rm --network "$N" -e PROBE_PAUSE -v "$W/tunnel":/tunnel -v "$W/graph":/graph:ro -v "$W/web":/web:ro -v idc-tunnel-npm:/root/.npm node:26 sh /tunnel/probe/bildschirm_innen.sh || rc=$?
# Wo steht der Mauszeiger auf dem RDP-Rechner? Zeigt, ob Maus-Eingaben dort angekommen sind (0,0 = nie bewegt).
echo "BS rdp-rechner: mauszeiger $(docker exec "$N-rdp" su probe -c 'for d in 10 11 12; do DISPLAY=:$d xdotool getmouselocation 2>/dev/null && break; done' | cut -c1-60) | fenster $(docker exec "$N-rdp" su probe -c 'for d in 10 11 12; do DISPLAY=:$d xdotool search --class xterm 2>/dev/null | head -1 && break; done')"
docker logs "$N-guacd" 2>&1 | grep -vE 'Guacamole proxy daemon|Listening on' | cut -c1-200 | tail -12 | sed 's/^/BS guacd-log: /'
[ $rc = 0 ] || docker logs "$N-rdp" 2>&1 | cut -c1-200 | tail -8 | sed 's/^/BS rdp-log: /'
echo "BS rc=$rc"
exit $rc

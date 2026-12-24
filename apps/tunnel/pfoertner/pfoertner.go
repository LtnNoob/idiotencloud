// Paket pfoertner ist die Gegenstelle des Tunnels im LAN.
//
// Der Pfoertner baut seine Verbindung zum Relais selbst auf (ausgehend); niemand verbindet sich zu ihm. WireGuard laeuft
// im Benutzerraum mit eigenem Netzwerk-Stapel (netstack): Es gibt keine Netzwerkkarte, kein Routing und keine
// Weiterleitung ins LAN. Erreichbar ist im Tunnel nur, was dieses Programm selbst anbietet (Handler). Nur Peers, deren
// oeffentlicher Schluessel eingetragen ist, kommen ueberhaupt durch den WireGuard-Handshake.
package pfoertner

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"

	"wolke.example/tunnel/schluessel"
	"wolke.example/tunnel/wsbind"
)

// Peer ist ein zugelassener Client: sein oeffentlicher Schluessel (hex) und seine Adresse im Tunnel.
type Peer struct {
	Oeffentlich string
	Adresse     netip.Addr
}

type Konfig struct {
	RelaisURL string       // wss://.../tunnel/v1/tor
	Token     string       // Anmeldung am Relais
	Privat    string       // eigener privater Schluessel (hex)
	Adresse   netip.Addr   // eigene Adresse im Tunnel
	Peers     []Peer       // zugelassene Clients
	Handler   http.Handler // was im Tunnel auf Port 80 antwortet
	Log       func(format string, a ...any)
	// Stroeme: weitere TCP-Dienste im Tunnel, Port -> Bedienung einer Verbindung (die sie selbst schliesst).
	// So bietet der Pfoertner den Bildschirm an (Paket bildschirm). Leer = nur der Handler auf Port 80.
	Stroeme map[int]func(net.Conn)
	// Gaeste: so viele unbekannte Browser duerfen gleichzeitig als Gast im Tunnel sein (0 = keine, dann kommen nur
	// eingetragene Schluessel herein). Ein Gast hat sich nur vorgestellt (wsbind.Vorstellung) und ist NICHT angemeldet:
	// Was er im Tunnel darf, entscheiden Handler und Stroeme (siehe Paket freigabe). Wer sich drei Minuten nicht meldet,
	// faellt wieder heraus.
	Gaeste int
}

type gast struct {
	adresse netip.Addr
	zuletzt time.Time // letzte Vorstellung
}

type Tor struct {
	dev     *device.Device
	l       net.Listener
	weitere []net.Listener
	abbruch context.CancelFunc
	bereit  chan struct{}
	log     func(format string, a ...any)
	max     int
	gmu     sync.Mutex
	fest    map[string]bool  // eingetragene Schluessel (nie Gast)
	gaeste  map[string]*gast // oeffentlicher Schluessel -> Gast
}

const gastLeerlauf = 3 * time.Minute

// vorstellen laesst einen unbekannten Schluessel als Gast in den Tunnel. Seine Adresse folgt aus dem Schluessel.
func (t *Tor) vorstellen(oeffentlich string) {
	if t.max <= 0 {
		return
	}
	t.gmu.Lock()
	defer t.gmu.Unlock()
	if t.fest[oeffentlich] {
		return
	}
	if g := t.gaeste[oeffentlich]; g != nil {
		g.zuletzt = time.Now()
		return
	}
	if len(t.gaeste) >= t.max {
		t.log("gast abgewiesen: schon %d gaeste im tunnel", len(t.gaeste))
		return
	}
	adr, err := schluessel.Adresse(oeffentlich)
	if err != nil {
		return
	}
	if err := t.dev.IpcSet(fmt.Sprintf("public_key=%s\nreplace_allowed_ips=true\nallowed_ip=%s/%d\n", oeffentlich, adr, adr.BitLen())); err != nil {
		t.log("gast nicht eingetragen: %v", err)
		return
	}
	t.gaeste[oeffentlich] = &gast{adresse: adr, zuletzt: time.Now()}
	t.log("gast im tunnel: %s (%d von hoechstens %d)", adr, len(t.gaeste), t.max)
}

// IstGast: gehoert diese Adresse im Tunnel gerade einem Gast?
func (t *Tor) IstGast(adresse netip.Addr) bool {
	t.gmu.Lock()
	defer t.gmu.Unlock()
	for _, g := range t.gaeste {
		if g.adresse == adresse {
			return true
		}
	}
	return false
}

// gaesteAufraeumen nimmt Gaeste heraus, die sich seit gastLeerlauf weder vorgestellt noch einen WireGuard-Handshake
// gemacht haben (Tab geschlossen, Rechner weg). Ein offener Tab haelt den Tunnel selbst am Leben.
func (t *Tor) gaesteAufraeumen() {
	t.gmu.Lock()
	defer t.gmu.Unlock()
	if len(t.gaeste) == 0 {
		return
	}
	stand, err := t.dev.IpcGet()
	if err != nil {
		return
	}
	handschlag := map[string]time.Time{}
	rx, tx := map[string]int64{}, map[string]int64{}
	oe := ""
	for _, z := range strings.Split(stand, "\n") {
		if w, ok := strings.CutPrefix(z, "public_key="); ok {
			oe = w
		} else if w, ok := strings.CutPrefix(z, "last_handshake_time_sec="); ok && oe != "" {
			if n, err := strconv.ParseInt(w, 10, 64); err == nil && n > 0 {
				handschlag[oe] = time.Unix(n, 0)
			}
		} else if w, ok := strings.CutPrefix(z, "rx_bytes="); ok && oe != "" {
			rx[oe], _ = strconv.ParseInt(w, 10, 64)
		} else if w, ok := strings.CutPrefix(z, "tx_bytes="); ok && oe != "" {
			tx[oe], _ = strconv.ParseInt(w, 10, 64)
		}
	}
	for k, g := range t.gaeste {
		zuletzt := g.zuletzt
		if h := handschlag[k]; h.After(zuletzt) {
			zuletzt = h
		}
		// Stand je Gast alle 30 Sekunden ins Protokoll: daran sieht man, ob ein Tunnel noch lebt und in welcher Richtung
		// er stockt (Handshake alt = der Browser kommt nicht mehr durch; "an ihn" waechst nicht = wir senden nichts)
		hs := "noch keiner"
		if h, da := handschlag[k]; da {
			hs = "vor " + time.Since(h).Round(time.Second).String()
		}
		t.log("gast %s: handshake %s, vorstellung vor %s, von ihm %d B, an ihn %d B", g.adresse, hs, time.Since(g.zuletzt).Round(time.Second), rx[k], tx[k])
		if time.Since(zuletzt) > gastLeerlauf {
			_ = t.dev.IpcSet(fmt.Sprintf("public_key=%s\nremove=true\n", k))
			delete(t.gaeste, k)
			t.log("gast gegangen: %s (noch %d)", g.adresse, len(t.gaeste))
		}
	}
}

type verbindung struct {
	mu sync.Mutex
	c  *websocket.Conn
}

func (v *verbindung) senden(kanal uint64, d []byte) error {
	v.mu.Lock()
	c := v.c
	v.mu.Unlock()
	if c == nil {
		return errors.New("keine Verbindung zum Relais")
	}
	f := make([]byte, 8+len(d))
	binary.BigEndian.PutUint64(f, kanal)
	copy(f[8:], d)
	ctx, ab := context.WithTimeout(context.Background(), 5*time.Second)
	defer ab()
	return c.Write(ctx, websocket.MessageBinary, f)
}

// Starten bringt WireGuard hoch, bietet den Handler im Tunnel an und haelt die Verbindung zum Relais (mit Wiederaufbau).
func Starten(ctx context.Context, k Konfig) (*Tor, error) {
	if k.Log == nil {
		k.Log = func(string, ...any) {}
	}
	if k.Handler == nil {
		return nil, errors.New("kein Handler")
	}
	v := &verbindung{}
	bind := wsbind.Neu(v.senden)
	// zwei eigene Adressen: die eingestellte (IPv4, fest eingetragene Peers) und fd99::1 fuer Geraete, deren Adresse aus
	// dem Schluessel abgeleitet ist (schluessel.Adresse)
	tun, netz, err := netstack.CreateNetTUN([]netip.Addr{k.Adresse, schluessel.TorAdresse}, nil, 1280)
	if err != nil {
		return nil, fmt.Errorf("netstack: %w", err)
	}
	dev := device.NewDevice(tun, bind, device.NewLogger(device.LogLevelError, "pfoertner: "))
	var sb strings.Builder
	fmt.Fprintf(&sb, "private_key=%s\n", k.Privat)
	for _, p := range k.Peers {
		fmt.Fprintf(&sb, "public_key=%s\nallowed_ip=%s/%d\n", p.Oeffentlich, p.Adresse, p.Adresse.BitLen())
	}
	if err := dev.IpcSet(sb.String()); err != nil {
		dev.Close()
		return nil, fmt.Errorf("wireguard-konfiguration: %w", err)
	}
	if err := dev.Up(); err != nil {
		dev.Close()
		return nil, fmt.Errorf("wireguard: %w", err)
	}
	l, err := netz.ListenTCP(&net.TCPAddr{Port: 80})
	if err != nil {
		dev.Close()
		return nil, fmt.Errorf("lauschen im tunnel: %w", err)
	}
	var weitere []net.Listener
	for port, bedienen := range k.Stroeme {
		sl, err := netz.ListenTCP(&net.TCPAddr{Port: port})
		if err != nil {
			_ = l.Close()
			for _, w := range weitere {
				_ = w.Close()
			}
			dev.Close()
			return nil, fmt.Errorf("lauschen im tunnel auf port %d: %w", port, err)
		}
		weitere = append(weitere, sl)
		go func(sl net.Listener, bedienen func(net.Conn)) {
			for {
				c, err := sl.Accept()
				if err != nil {
					return
				}
				go bedienen(c)
			}
		}(sl, bedienen)
	}
	ctx, abbruch := context.WithCancel(ctx)
	t := &Tor{dev: dev, l: l, weitere: weitere, abbruch: abbruch, bereit: make(chan struct{}),
		log: k.Log, max: k.Gaeste, fest: map[string]bool{}, gaeste: map[string]*gast{}}
	for _, p := range k.Peers {
		t.fest[p.Oeffentlich] = true
	}
	if k.Gaeste > 0 {
		go func() {
			uhr := time.NewTicker(30 * time.Second)
			defer uhr.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-uhr.C:
					t.gaesteAufraeumen()
				}
			}
		}()
	}
	srv := &http.Server{Handler: k.Handler, ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = srv.Serve(l) }()
	go t.halten(ctx, k, v, bind)
	return t, nil
}

var hex64 = regexp.MustCompile(`^[0-9a-f]{64}$`)

// PeerSetzen laesst einen weiteren Client zu (oder aendert seine Adresse), ohne den Tunnel neu zu starten.
func (t *Tor) PeerSetzen(oeffentlich string, adresse netip.Addr) error {
	if !hex64.MatchString(oeffentlich) || !adresse.IsValid() {
		return errors.New("peer: schluessel (64 hex) und adresse erwartet")
	}
	t.gmu.Lock()
	t.fest[oeffentlich] = true
	delete(t.gaeste, oeffentlich)
	t.gmu.Unlock()
	return t.dev.IpcSet(fmt.Sprintf("public_key=%s\nreplace_allowed_ips=true\nallowed_ip=%s/%d\n", oeffentlich, adresse, adresse.BitLen()))
}

// PeerEntfernen nimmt einem Client den Zugang sofort (auch laufende Sitzungsschluessel verfallen).
func (t *Tor) PeerEntfernen(oeffentlich string) error {
	if !hex64.MatchString(oeffentlich) {
		return errors.New("peer: schluessel (64 hex) erwartet")
	}
	t.gmu.Lock()
	delete(t.fest, oeffentlich)
	t.gmu.Unlock()
	return t.dev.IpcSet(fmt.Sprintf("public_key=%s\nremove=true\n", oeffentlich))
}

// Bereit wird geschlossen, sobald die erste Verbindung zum Relais steht.
func (t *Tor) Bereit() <-chan struct{} { return t.bereit }

func (t *Tor) Schliessen() {
	t.abbruch()
	_ = t.l.Close()
	for _, w := range t.weitere {
		_ = w.Close()
	}
	t.dev.Close()
}

func (t *Tor) halten(ctx context.Context, k Konfig, v *verbindung, bind *wsbind.Bind) {
	if k.RelaisURL == "" {
		// Ohne Relais gibt es keinen Weg von aussen; der Pfoertner bleibt nur fuer die Anmeldung der Geraete von innen da.
		k.Log("kein relais eingestellt: der tunnel ist von aussen nicht erreichbar")
		<-ctx.Done()
		return
	}
	warte := time.Second
	erste := true
	for ctx.Err() == nil {
		c, _, err := websocket.Dial(ctx, k.RelaisURL, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + k.Token}}})
		if err != nil {
			k.Log("relais nicht erreichbar: %v (neuer Versuch in %s)", err, warte)
			select {
			case <-ctx.Done():
				return
			case <-time.After(warte):
			}
			if warte < 30*time.Second {
				warte *= 2
			}
			continue
		}
		warte = time.Second
		c.SetReadLimit(wsbind.MaxPaket + 8)
		v.mu.Lock()
		v.c = c
		v.mu.Unlock()
		k.Log("mit dem relais verbunden")
		if erste {
			close(t.bereit)
			erste = false
		}
		for {
			typ, b, err := c.Read(ctx)
			if err != nil {
				k.Log("verbindung zum relais beendet: %v", err)
				break
			}
			if typ == websocket.MessageBinary && len(b) > 8 {
				if oe, ok := wsbind.VorstellungLesen(b[8:]); ok {
					t.vorstellen(oe)
				} else {
					bind.Eingang(binary.BigEndian.Uint64(b[:8]), b[8:])
				}
			}
		}
		v.mu.Lock()
		v.c = nil
		v.mu.Unlock()
		_ = c.CloseNow()
	}
}

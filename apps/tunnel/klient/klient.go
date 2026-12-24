// Paket klient ist die Browser-Seite des Tunnels. Es laeuft als WebAssembly im Browser (cmd/wasm) und unveraendert auch
// als normales Programm (Tests). WireGuard und der Netzwerk-Stapel laufen im Programm selbst; nach aussen geht nur eine
// WebSocket-Verbindung zum Relais, darin nur WireGuard-Datagramme.
package klient

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"

	"wolke.example/tunnel/schluessel"
	"wolke.example/tunnel/wsbind"
)

type Tunnel struct {
	dev     *device.Device
	netz    *netstack.Net
	c       *websocket.Conn
	abbruch context.CancelFunc
}

// Starten verbindet sich mit dem Relais und baut den Tunnel zur Gegenstelle auf.
// privat = eigener privater Schluessel (hex), torOeffentlich = oeffentlicher Schluessel des Pfoertners (hex).
func Starten(ctx context.Context, relaisURL, privat, torOeffentlich string, eigene, tor netip.Addr) (*Tunnel, error) {
	c, _, err := websocket.Dial(ctx, relaisURL, nil)
	if err != nil {
		return nil, fmt.Errorf("relais: %w", err)
	}
	c.SetReadLimit(wsbind.MaxPaket)
	lctx, abbruch := context.WithCancel(context.Background())
	// Vorstellung: dem Pfoertner den eigenen oeffentlichen Schluessel nennen, bevor WireGuard losgeht. Kennt er ihn
	// schon, ist das ohne Wirkung; laesst er Gaeste zu, kommt dieser Browser damit als Gast in den Tunnel (noch nicht
	// angemeldet). Alle 20 Sekunden wiederholt, damit ein neu gestarteter Pfoertner den Gast wieder kennt.
	if oe, err := schluessel.Oeffentlich(privat); err == nil {
		if rahmen := wsbind.VorstellungsRahmen(oe); rahmen != nil {
			vorstellen := func() error {
				wctx, ab := context.WithTimeout(lctx, 5*time.Second)
				defer ab()
				return c.Write(wctx, websocket.MessageBinary, rahmen)
			}
			_ = vorstellen()
			go func() {
				uhr := time.NewTicker(20 * time.Second)
				defer uhr.Stop()
				for {
					select {
					case <-lctx.Done():
						return
					case <-uhr.C:
						if vorstellen() != nil {
							return
						}
					}
				}
			}()
		}
	}
	bind := wsbind.Neu(func(_ uint64, d []byte) error {
		wctx, ab := context.WithTimeout(lctx, 5*time.Second)
		defer ab()
		return c.Write(wctx, websocket.MessageBinary, d)
	})
	tun, netz, err := netstack.CreateNetTUN([]netip.Addr{eigene}, nil, 1280)
	if err != nil {
		abbruch()
		_ = c.CloseNow()
		return nil, fmt.Errorf("netstack: %w", err)
	}
	dev := device.NewDevice(tun, bind, device.NewLogger(device.LogLevelError, "klient: "))
	cfg := fmt.Sprintf("private_key=%s\npublic_key=%s\nallowed_ip=%s/%d\nendpoint=kanal:0\npersistent_keepalive_interval=25\n", privat, torOeffentlich, tor, tor.BitLen())
	if err := dev.IpcSet(cfg); err != nil {
		abbruch()
		dev.Close()
		_ = c.CloseNow()
		return nil, fmt.Errorf("wireguard-konfiguration: %w", err)
	}
	if err := dev.Up(); err != nil {
		abbruch()
		dev.Close()
		_ = c.CloseNow()
		return nil, fmt.Errorf("wireguard: %w", err)
	}
	go func() {
		for {
			typ, b, err := c.Read(lctx)
			if err != nil {
				return
			}
			if typ == websocket.MessageBinary {
				bind.Eingang(0, b)
			}
		}
	}()
	return &Tunnel{dev: dev, netz: netz, c: c, abbruch: abbruch}, nil
}

// HTTP liefert einen HTTP-Client, dessen Verbindungen durch den Tunnel gehen.
func (t *Tunnel) HTTP(frist time.Duration) *http.Client {
	return &http.Client{
		Timeout:   frist,
		Transport: &http.Transport{DialContext: t.netz.DialContext, DisableKeepAlives: true},
	}
}

// Waehlen oeffnet eine TCP-Verbindung durch den Tunnel, z. B. zum Bildschirm-Dienst des Pfoertners ("[fd99::1]:3390").
func (t *Tunnel) Waehlen(ctx context.Context, adresse string) (net.Conn, error) {
	return t.netz.DialContext(ctx, "tcp", adresse)
}

// Stand beschreibt in einer Zeile, wie es dem Tunnel auf dieser Seite geht: letzter WireGuard-Handshake und die Bytes in
// beide Richtungen. Fuer Fehlermeldungen - daran sieht man, ob der Tunnel lebt und in welcher Richtung er stockt.
func (t *Tunnel) Stand() string {
	s, err := t.dev.IpcGet()
	if err != nil {
		return "stand nicht lesbar"
	}
	hs, rx, tx := "noch keiner", "0", "0"
	for _, z := range strings.Split(s, "\n") {
		if w, ok := strings.CutPrefix(z, "last_handshake_time_sec="); ok {
			if n, err := strconv.ParseInt(w, 10, 64); err == nil && n > 0 {
				hs = "vor " + time.Since(time.Unix(n, 0)).Round(time.Second).String()
			}
		} else if w, ok := strings.CutPrefix(z, "rx_bytes="); ok {
			rx = w
		} else if w, ok := strings.CutPrefix(z, "tx_bytes="); ok {
			tx = w
		}
	}
	return "handshake " + hs + ", gesendet " + tx + " B, empfangen " + rx + " B"
}

func (t *Tunnel) Schliessen() {
	t.abbruch()
	t.dev.Close()
	_ = t.c.CloseNow()
}

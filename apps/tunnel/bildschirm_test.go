package tunnel_test

import (
	"bufio"
	"context"
	"io"
	"net"
	"strings"
	"testing"
	"time"

	"wolke.example/tunnel/bildschirm"
	"wolke.example/tunnel/klient"
)

// Ein nachgestellter guacd: fuehrt die Server-Seite des Handshakes, haelt fest, was der Pfoertner ihm als "connect"
// schickt, meldet "ready" und wirft danach jede Anweisung des Clients als "echo" zurueck.
func falscherGuacd(t *testing.T) (adresse string, verbunden chan map[string]string) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	verbunden = make(chan map[string]string, 4)
	namen := []string{"VERSION_1_5_0", "hostname", "port", "username", "password", "domain", "security", "ignore-cert", "width", "height"}
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				r := bufio.NewReader(c)
				if a, err := bildschirm.Lesen(r); err != nil || len(a) != 2 || a[0] != "select" || a[1] != "rdp" {
					return
				}
				_, _ = io.WriteString(c, bildschirm.Anweisung(append([]string{"args"}, namen...)...))
				for {
					a, err := bildschirm.Lesen(r)
					if err != nil {
						return
					}
					if a[0] != "connect" {
						continue // size, audio, video, image
					}
					w := map[string]string{}
					for i, n := range namen {
						if i+1 < len(a) {
							w[n] = a[i+1]
						}
					}
					verbunden <- w
					break
				}
				_, _ = io.WriteString(c, bildschirm.Anweisung("ready", "$probe"))
				for {
					a, err := bildschirm.Lesen(r)
					if err != nil {
						return
					}
					_, _ = io.WriteString(c, bildschirm.Anweisung(append([]string{"echo"}, a...)...))
				}
			}(c)
		}
	}()
	return l.Addr().String(), verbunden
}

func bildschirmAufbau(t *testing.T) (k *klient.Tunnel, verbunden chan map[string]string) {
	t.Helper()
	guacd, verbunden := falscherGuacd(t)
	d, err := bildschirm.Neu(guacd, []bildschirm.Ziel{{
		Name: "rechner", Titel: "Der Rechner", Host: "192.0.2.10", Port: 3389,
		Parameter: map[string]string{"ignore-cert": "true", "hostname": "198.51.100.66", "username": "eindringling"},
	}, {
		Name: "anmeldeschirm", Host: "192.0.2.11", Port: 3389, Anmeldung: bildschirm.AnmeldungBildschirm,
		Parameter: map[string]string{"ignore-cert": "true"},
	}}, t.Logf)
	if err != nil {
		t.Fatal(err)
	}
	kPriv, kPub := paar(t)
	url, torPub, _ := aufbauMitStroemen(t, kPub, map[int]func(net.Conn){bildschirm.Port: d.Bedienen})
	ctx, ab := context.WithTimeout(context.Background(), 20*time.Second)
	defer ab()
	k, err = klient.Starten(ctx, url, kPriv, torPub, klientAdr, torAdr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(k.Schliessen)
	return k, verbunden
}

func waehlen(t *testing.T, k *klient.Tunnel) (net.Conn, *bufio.Reader) {
	t.Helper()
	ctx, ab := context.WithTimeout(context.Background(), 15*time.Second)
	defer ab()
	c, err := k.Waehlen(ctx, "10.99.0.1:3390")
	if err != nil {
		t.Fatalf("verbindung zum bildschirm-dienst: %v", err)
	}
	t.Cleanup(func() { _ = c.Close() })
	_ = c.SetDeadline(time.Now().Add(15 * time.Second))
	return c, bufio.NewReader(c)
}

// Der Bildschirm eines eingetragenen Ziels kommt durch den Tunnel: Der Pfoertner fuehrt den Handshake mit guacd mit den
// Werten des Ziels und der Anmeldung aus der Anfrage, danach laufen die Anweisungen in beide Richtungen.
func TestBildschirmDurchDenTunnel(t *testing.T) {
	k, verbunden := bildschirmAufbau(t)
	c, r := waehlen(t, k)
	// die erste Anweisung des Clients haengt direkt an der Anfrage (ein TCP-Segment) - sie darf nicht verloren gehen
	_, _ = io.WriteString(c, `{"ziel":"rechner","benutzer":"alex","kennwort":"gehe1m, mit; zeichen ü","domaene":"IDC","breite":1600,"hoehe":900}`+"\n"+bildschirm.Anweisung("mouse", "10", "20", "0"))
	var w map[string]string
	select {
	case w = <-verbunden:
	case <-time.After(10 * time.Second):
		t.Fatal("guacd hat kein connect bekommen")
	}
	soll := map[string]string{
		"VERSION_1_5_0": "VERSION_1_5_0", "hostname": "192.0.2.10", "port": "3389", "username": "alex",
		"password": "gehe1m, mit; zeichen ü", "domain": "IDC", "security": "nla", "ignore-cert": "true", "width": "1600", "height": "900",
	}
	for n, s := range soll {
		if w[n] != s {
			t.Errorf("connect %s = %q, erwartet %q", n, w[n], s)
		}
	}
	if a, err := bildschirm.Lesen(r); err != nil || len(a) != 2 || a[0] != "ready" {
		t.Fatalf("ready erwartet, bekommen %v (%v)", a, err)
	}
	if a, err := bildschirm.Lesen(r); err != nil || strings.Join(a, " ") != "echo mouse 10 20 0" {
		t.Fatalf("erste anweisung des clients kam nicht durch: %v (%v)", a, err)
	}
	_, _ = io.WriteString(c, bildschirm.Anweisung("key", "65", "1"))
	if a, err := bildschirm.Lesen(r); err != nil || strings.Join(a, " ") != "echo key 65 1" {
		t.Fatalf("spaetere anweisung kam nicht durch: %v (%v)", a, err)
	}
	t.Logf("handshake mit den werten des ziels, anweisungen laufen in beide richtungen; das ziel bestimmt hostname und benutzer nicht ueber seine parameter-liste")
}

// Ein Ziel mit "anmeldung: bildschirm" bekommt KEINE Zugangsdaten - auch dann nicht, wenn der Client welche schickt. Der
// Rechner zeigt seinen eigenen Anmeldebildschirm; verlangt wird TLS statt NLA.
func TestBildschirmOhneZugangsdaten(t *testing.T) {
	k, verbunden := bildschirmAufbau(t)
	c, r := waehlen(t, k)
	_, _ = io.WriteString(c, `{"ziel":"anmeldeschirm","benutzer":"alex","kennwort":"darf-nicht-ankommen","domaene":"IDC"}`+"\n")
	var w map[string]string
	select {
	case w = <-verbunden:
	case <-time.After(10 * time.Second):
		t.Fatal("guacd hat kein connect bekommen")
	}
	// VERSION_1_1_0: mit dieser Fassung fragt guacd nicht per "required" nach Zugangsdaten, sondern verbindet ohne
	for n, s := range map[string]string{"VERSION_1_5_0": "VERSION_1_1_0", "hostname": "192.0.2.11", "username": "", "password": "", "domain": "", "security": "tls"} {
		if w[n] != s {
			t.Errorf("connect %s = %q, erwartet %q", n, w[n], s)
		}
	}
	if a, err := bildschirm.Lesen(r); err != nil || len(a) != 2 || a[0] != "ready" {
		t.Fatalf("ready erwartet, bekommen %v (%v)", a, err)
	}
	if _, err := bildschirm.Neu("127.0.0.1:1", []bildschirm.Ziel{{Name: "x", Host: "192.0.2.1", Port: 3389, Anmeldung: "irgendwie"}}, nil); err == nil {
		t.Error("unbekannte art der anmeldung angenommen")
	}
}

// Ein Ziel, das nicht in der Konfiguration steht, gibt es nicht - auch nicht als Adresse. guacd wird gar nicht gefragt.
func TestBildschirmUnbekanntesZiel(t *testing.T) {
	k, verbunden := bildschirmAufbau(t)
	for _, ziel := range []string{"anderer", "192.168.210.5", ""} {
		c, r := waehlen(t, k)
		_, _ = io.WriteString(c, `{"ziel":"`+ziel+`","benutzer":"alex","kennwort":"x"}`+"\n")
		a, err := bildschirm.Lesen(r)
		if err != nil || len(a) != 3 || a[0] != "error" || a[2] != "771" {
			t.Fatalf("ziel %q: error 771 erwartet, bekommen %v (%v)", ziel, a, err)
		}
		if _, err := r.ReadByte(); err == nil {
			t.Fatalf("ziel %q: verbindung blieb offen", ziel)
		}
	}
	select {
	case w := <-verbunden:
		t.Fatalf("guacd wurde trotz unbekanntem ziel angesprochen: %v", w)
	case <-time.After(300 * time.Millisecond):
	}
}

// Ohne gueltige Anfrage (keine Zeile, kein JSON) gibt es einen Fehler und keine Verbindung zu guacd.
func TestBildschirmOhneAnfrage(t *testing.T) {
	k, verbunden := bildschirmAufbau(t)
	c, r := waehlen(t, k)
	_, _ = io.WriteString(c, "6.select,3.rdp;\n")
	a, err := bildschirm.Lesen(r)
	if err != nil || len(a) != 3 || a[0] != "error" {
		t.Fatalf("error erwartet, bekommen %v (%v)", a, err)
	}
	select {
	case w := <-verbunden:
		t.Fatalf("guacd wurde ohne anfrage angesprochen: %v", w)
	case <-time.After(300 * time.Millisecond):
	}
}

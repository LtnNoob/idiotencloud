package tunnel_test

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"wolke.example/tunnel/klient"
	"wolke.example/tunnel/pfoertner"
	"wolke.example/tunnel/relais"
	"wolke.example/tunnel/schluessel"
)

var (
	torAdr    = netip.MustParseAddr("10.99.0.1")
	klientAdr = netip.MustParseAddr("10.99.0.2")
)

// testGaeste: wie viele unbekannte Browser der Pfoertner im naechsten Aufbau als Gast zulaesst (0 = keine, die Vorgabe)
var testGaeste int

func paar(t *testing.T) (string, string) {
	t.Helper()
	p, o, err := schluessel.Neu()
	if err != nil {
		t.Fatal(err)
	}
	return p, o
}

// Aufbau: Probe-Relais, Pfoertner mit einem zugelassenen Peer, dessen Handler "hallo vom pfoertner" antwortet.
func aufbau(t *testing.T, zugelassen string) (relaisURL, torOeffentlich string) {
	t.Helper()
	u, o, _ := aufbauMitTor(t, zugelassen)
	return u, o
}

// wie aufbau, liefert zusaetzlich den Pfoertner; zugelassen == "" = kein fest eingetragener Peer
func aufbauMitTor(t *testing.T, zugelassen string) (relaisURL, torOeffentlich string, tor *pfoertner.Tor) {
	t.Helper()
	return aufbauMitStroemen(t, zugelassen, nil)
}

// wie aufbauMitTor, zusaetzlich mit weiteren TCP-Diensten im Tunnel (Port -> Bedienung)
func aufbauMitStroemen(t *testing.T, zugelassen string, stroeme map[int]func(net.Conn)) (relaisURL, torOeffentlich string, tor *pfoertner.Tor) {
	t.Helper()
	return aufbauVoll(t, zugelassen, stroeme, nil)
}

// wie aufbauMitStroemen, zusaetzlich mit weiteren Pfaden des HTTP-Dienstes im Tunnel (z. B. /sitzung)
func aufbauVoll(t *testing.T, zugelassen string, stroeme map[int]func(net.Conn), pfade map[string]http.Handler) (relaisURL, torOeffentlich string, tor *pfoertner.Tor) {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "hallo vom pfoertner, "+r.RemoteAddr)
	})
	for p, h := range pfade {
		mux.Handle(p, h)
	}
	var peers []pfoertner.Peer
	if zugelassen != "" {
		peers = []pfoertner.Peer{{Oeffentlich: zugelassen, Adresse: klientAdr}}
	}
	srv := httptest.NewServer(relais.Neu("geheim"))
	t.Cleanup(srv.Close)
	ws := "ws" + strings.TrimPrefix(srv.URL, "http")
	torPriv, torPub := paar(t)
	ctx, ab := context.WithCancel(context.Background())
	t.Cleanup(ab)
	tor, err := pfoertner.Starten(ctx, pfoertner.Konfig{
		RelaisURL: ws + "/tunnel/v1/tor", Token: "geheim", Privat: torPriv, Adresse: torAdr,
		Peers:   peers,
		Handler: mux,
		Log:     t.Logf,
		Gaeste:  testGaeste,
		Stroeme: stroeme,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(tor.Schliessen)
	select {
	case <-tor.Bereit():
	case <-time.After(10 * time.Second):
		t.Fatal("pfoertner hat das relais nicht erreicht")
	}
	return ws + "/tunnel/v1/klient", torPub, tor
}

// Ein zugelassener Client erreicht den Handler des Pfoertners durch den Tunnel.
func TestZugelassenerClientKommtDurch(t *testing.T) {
	kPriv, kPub := paar(t)
	url, torPub := aufbau(t, kPub)
	ctx, ab := context.WithTimeout(context.Background(), 20*time.Second)
	defer ab()
	k, err := klient.Starten(ctx, url, kPriv, torPub, klientAdr, torAdr)
	if err != nil {
		t.Fatal(err)
	}
	defer k.Schliessen()
	r, err := k.HTTP(15 * time.Second).Get("http://10.99.0.1/")
	if err != nil {
		t.Fatalf("abruf durch den tunnel: %v", err)
	}
	defer r.Body.Close()
	b, _ := io.ReadAll(r.Body)
	if r.StatusCode != 200 || !strings.HasPrefix(string(b), "hallo vom pfoertner, 10.99.0.2:") {
		t.Fatalf("unerwartete antwort %d %q", r.StatusCode, b)
	}
	t.Logf("antwort durch den tunnel: %s", b)
}

// Ein Client mit unbekanntem Schluessel bekommt keine Antwort (der Pfoertner beantwortet seinen Handshake nicht).
func TestUnbekannterSchluesselKommtNichtDurch(t *testing.T) {
	_, zugelassen := paar(t)
	fremdPriv, _ := paar(t)
	url, torPub := aufbau(t, zugelassen)
	ctx, ab := context.WithTimeout(context.Background(), 20*time.Second)
	defer ab()
	k, err := klient.Starten(ctx, url, fremdPriv, torPub, klientAdr, torAdr)
	if err != nil {
		t.Fatal(err)
	}
	defer k.Schliessen()
	r, err := k.HTTP(6 * time.Second).Get("http://10.99.0.1/")
	if err == nil {
		r.Body.Close()
		t.Fatalf("fremder schluessel bekam antwort %d", r.StatusCode)
	}
	t.Logf("fremder schluessel wie erwartet ohne antwort: %v", err)
}

// Ein Client, der den falschen oeffentlichen Schluessel des Pfoertners benutzt (z. B. untergeschoben), kommt nicht durch.
func TestFalscherPfoertnerSchluesselKommtNichtDurch(t *testing.T) {
	kPriv, kPub := paar(t)
	url, _ := aufbau(t, kPub)
	_, falsch := paar(t)
	ctx, ab := context.WithTimeout(context.Background(), 20*time.Second)
	defer ab()
	k, err := klient.Starten(ctx, url, kPriv, falsch, klientAdr, torAdr)
	if err != nil {
		t.Fatal(err)
	}
	defer k.Schliessen()
	r, err := k.HTTP(6 * time.Second).Get("http://10.99.0.1/")
	if err == nil {
		r.Body.Close()
		t.Fatalf("falscher pfoertner-schluessel bekam antwort %d", r.StatusCode)
	}
}

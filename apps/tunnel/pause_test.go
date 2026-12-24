package tunnel_test

import (
	"context"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"wolke.example/tunnel/klient"
	"wolke.example/tunnel/schluessel"
)

// Ein Mensch tippt nicht in Sekunden: Der Tunnel eines Gastes muss eine Pause ueberstehen. Nach dem Aufbau und einem
// ersten Abruf bleibt es still, dann muss ein Abruf MIT Inhalt (wie die Anmeldung) wieder durchgehen.
// Die Laenge der Pause kommt aus TUNNEL_PAUSE_SEKUNDEN (Vorgabe 75: laenger als die Wiederholung der Vorstellung, das
// Aufraeumen der Gaeste und zwei Keepalives). Anlass: Betreiber-Anmeldung am Pfoertner lief am 08.12.2026 nach dem
// Eintippen in die Zeitueberschreitung; die Proben davor dauerten nur Sekunden.
func TestGastTunnelUeberstehtEinePause(t *testing.T) {
	pause := 75
	if s := os.Getenv("TUNNEL_PAUSE_SEKUNDEN"); s != "" {
		pause, _ = strconv.Atoi(s)
	}
	if pause <= 0 || testing.Short() {
		t.Skip("ohne Pause")
	}
	echo := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(io.LimitReader(r.Body, 1<<10))
		_, _ = io.WriteString(w, "angekommen: "+string(b))
	})
	testGaeste = 2
	defer func() { testGaeste = 0 }()
	url, torPub, tor := aufbauVoll(t, "", nil, map[string]http.Handler{"/echo": echo})
	kPriv, kPub := paar(t)
	adr, _ := schluessel.Adresse(kPub)
	ctx, ab := context.WithTimeout(context.Background(), 20*time.Second)
	defer ab()
	k, err := klient.Starten(ctx, url, kPriv, torPub, adr, schluessel.TorAdresse)
	if err != nil {
		t.Fatal(err)
	}
	defer k.Schliessen()
	senden := func(wann string) {
		t.Helper()
		t0 := time.Now()
		r, err := k.HTTP(15*time.Second).Post("http://[fd99::1]/echo", "application/json", strings.NewReader(`{"probe":"`+wann+`"}`))
		if err != nil {
			t.Fatalf("%s: abruf mit inhalt durch den tunnel: %v (gast noch im tunnel: %v)", wann, err, tor.IstGast(adr))
		}
		defer r.Body.Close()
		b, _ := io.ReadAll(r.Body)
		if r.StatusCode != 200 || !strings.Contains(string(b), wann) {
			t.Fatalf("%s: unerwartete antwort %d %q", wann, r.StatusCode, b)
		}
		t.Logf("%s: antwort nach %s", wann, time.Since(t0).Round(time.Millisecond))
	}
	senden("gleich nach dem aufbau")
	time.Sleep(time.Duration(pause) * time.Second)
	senden("nach " + strconv.Itoa(pause) + " s pause")
}

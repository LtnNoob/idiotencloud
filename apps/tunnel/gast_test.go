package tunnel_test

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"wolke.example/tunnel/bildschirm"
	"wolke.example/tunnel/freigabe"
	"wolke.example/tunnel/idp"
	"wolke.example/tunnel/klient"
	"wolke.example/tunnel/schluessel"
)

// Ein nachgestellter Identity Provider: zwei Benutzerstaemme, jeder Code gilt genau einmal.
type falscherProvider struct {
	mu       sync.Mutex
	konten   map[string]string // "art/benutzer" -> Kennwort
	codes    map[string]bool   // noch gueltige Einmalcodes
	anfragen []string          // "art/benutzer" in der Reihenfolge der Anfragen
	aus      bool              // true = Provider nicht erreichbar
}

func (p *falscherProvider) Pruefen(_ context.Context, art, benutzer, kennwort, code string) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.anfragen = append(p.anfragen, art+"/"+benutzer)
	if p.aus {
		return "", idp.ErrNichtErreichbar
	}
	if k, da := p.konten[art+"/"+benutzer]; !da || k != kennwort || !p.codes[code] {
		return "", idp.ErrAnmeldung
	}
	delete(p.codes, code)
	return benutzer, nil
}

// Irgendein PC, der dem Pfoertner nie gezeigt wurde: Sein Browser stellt sich vor und kommt als GAST in den Tunnel. Dort
// sieht er nichts ausser der Anmeldung. Frei wird der Weg erst nach drei Anmeldungen in fester Reihenfolge, abwechselnd
// mit zwei Benutzern: Tunnel-Benutzer, AD-Konto, noch einmal derselbe Tunnel-Benutzer mit neuem Code.
func TestKetteDerAnmeldungenImTunnel(t *testing.T) {
	prov := &falscherProvider{
		konten: map[string]string{"tunnel/alex": "tunnel-kennwort", "ad/nordmanna": "ad-kennwort", "tunnel/anna": "annas-kennwort"},
		codes:  map[string]bool{"111111": true, "222222": true, "333333": true, "444444": true, "555555": true},
	}
	guacd, _ := falscherGuacd(t)
	bd, err := bildschirm.Neu(guacd, []bildschirm.Ziel{{Name: "rechner", Host: "192.0.2.10", Port: 3389}}, t.Logf)
	if err != nil {
		t.Fatal(err)
	}
	fg := freigabe.Neu(prov, time.Hour, t.Logf)
	bd.Erlaubt = fg.Erlaubt
	ziele := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !fg.Erlaubt(r.RemoteAddr) {
			http.Error(w, "erst anmelden", http.StatusForbidden)
			return
		}
		_, _ = io.WriteString(w, `[{"name":"rechner"}]`)
	})
	testGaeste = 2
	defer func() { testGaeste = 0 }()
	url, torPub, tor := aufbauVoll(t, "", map[int]func(net.Conn){bildschirm.Port: bd.Bedienen}, map[string]http.Handler{"/sitzung": fg, "/ziele": ziele})
	fg.Gast = tor.IstGast

	kPriv, kPub := paar(t)
	adr, _ := schluessel.Adresse(kPub)
	ctx, ab := context.WithTimeout(context.Background(), 20*time.Second)
	defer ab()
	k, err := klient.Starten(ctx, url, kPriv, torPub, adr, schluessel.TorAdresse)
	if err != nil {
		t.Fatal(err)
	}
	defer k.Schliessen()
	hc := k.HTTP(15 * time.Second)
	abruf := func(methode, pfad, inhalt string) (int, map[string]any) {
		t.Helper()
		q, _ := http.NewRequest(methode, "http://[fd99::1]"+pfad, strings.NewReader(inhalt))
		r, err := hc.Do(q)
		if err != nil {
			t.Fatalf("%s %s: %v", methode, pfad, err)
		}
		defer r.Body.Close()
		var m map[string]any
		_ = json.NewDecoder(r.Body).Decode(&m)
		return r.StatusCode, m
	}
	anmelden := func(benutzer, kennwort, code string) (int, map[string]any) {
		t.Helper()
		return abruf("POST", "/sitzung", `{"benutzer":"`+benutzer+`","kennwort":"`+kennwort+`","code":"`+code+`"}`)
	}
	bildschirmOeffnen := func() []string {
		t.Helper()
		wctx, wab := context.WithTimeout(context.Background(), 15*time.Second)
		defer wab()
		c, err := k.Waehlen(wctx, "[fd99::1]:3390")
		if err != nil {
			t.Fatalf("verbindung zum bildschirm-dienst: %v", err)
		}
		defer c.Close()
		_ = c.SetDeadline(time.Now().Add(15 * time.Second))
		_, _ = io.WriteString(c, `{"ziel":"rechner"}`+"\n")
		an, err := bildschirm.Lesen(bufio.NewReader(c))
		if err != nil {
			t.Fatalf("antwort des bildschirm-dienstes: %v", err)
		}
		return an
	}
	zu := func(wann string) {
		t.Helper()
		if st, _ := abruf("GET", "/ziele", ""); st != 403 {
			t.Fatalf("%s: rechner sichtbar (%d)", wann, st)
		}
		if an := bildschirmOeffnen(); an[0] != "error" || an[2] != "522" {
			t.Fatalf("%s: bildschirm offen: %v", wann, an)
		}
	}

	// Gast: nur die Anmeldung, und die verlangt zuerst den Tunnel-Benutzer
	if st, m := abruf("GET", "/sitzung", ""); st != 200 || m["stufe"] != float64(0) || m["naechste"] != "tunnel" || m["angemeldet"] != false {
		t.Fatalf("stand als gast: %d %v", st, m)
	}
	zu("als gast")
	// die Reihenfolge laesst sich nicht umgehen: das AD-Konto zuerst wird als Tunnel-Benutzer geprueft und abgelehnt
	if st, _ := anmelden("nordmanna", "ad-kennwort", "111111"); st != 401 {
		t.Fatalf("ad-konto an erster stelle angenommen: %d", st)
	}
	if st, _ := anmelden("alex", "falsch", "111111"); st != 401 {
		t.Fatalf("falsches kennwort angenommen: %d", st)
	}
	// 1. Tunnel-Benutzer
	if st, m := anmelden("Alex", "tunnel-kennwort", "111111"); st != 200 || m["stufe"] != float64(1) || m["naechste"] != "ad" || m["tunnelBenutzer"] != "alex" {
		t.Fatalf("erste anmeldung: %d %v", st, m)
	}
	zu("nach der ersten anmeldung")
	// derselbe Tunnel-Benutzer noch einmal ist jetzt falsch: an der Reihe ist das AD-Konto
	if st, _ := anmelden("alex", "tunnel-kennwort", "222222"); st != 401 {
		t.Fatalf("tunnel-benutzer an zweiter stelle angenommen: %d", st)
	}
	// 2. AD-Konto
	if st, m := anmelden("nordmanna", "ad-kennwort", "222222"); st != 200 || m["stufe"] != float64(2) || m["naechste"] != "tunnel" || m["adBenutzer"] != "nordmanna" {
		t.Fatalf("zweite anmeldung: %d %v", st, m)
	}
	zu("nach der zweiten anmeldung")
	// 3. noch einmal der Tunnel-Benutzer: ein anderer als beim ersten Mal zaehlt nicht, ein schon benutzter Code auch nicht
	if st, _ := anmelden("anna", "annas-kennwort", "333333"); st != 401 {
		t.Fatalf("anderer tunnel-benutzer an dritter stelle angenommen: %d", st)
	}
	if st, _ := anmelden("alex", "tunnel-kennwort", "111111"); st != 401 {
		t.Fatalf("schon benutzter code angenommen: %d", st)
	}
	if st, m := anmelden("alex", "tunnel-kennwort", "333333"); st != 200 || m["stufe"] != float64(3) || m["angemeldet"] != true {
		t.Fatalf("dritte anmeldung: %d %v", st, m)
	}
	if st, _ := abruf("GET", "/ziele", ""); st != 200 {
		t.Fatalf("rechner nach der ganzen kette: %d", st)
	}
	if an := bildschirmOeffnen(); an[0] != "ready" {
		t.Fatalf("bildschirm nach der ganzen kette: %v", an)
	}
	if b := fg.Benutzer("[" + adr.String() + "]:1"); b != "alex+nordmanna" {
		t.Fatalf("angemeldet als %q", b)
	}
	if got := strings.Join(prov.anfragen, " "); !strings.HasSuffix(got, "ad/nordmanna tunnel/alex tunnel/alex") {
		t.Logf("anfragen an den provider: %s", got)
	}
	// abmelden: alles wieder zu, die Kette beginnt von vorn
	if st, m := abruf("DELETE", "/sitzung", ""); st != 200 || m["stufe"] != float64(0) {
		t.Fatalf("abmelden: %d %v", st, m)
	}
	zu("nach dem abmelden")
	// ist der Provider nicht erreichbar, gibt es keine Anmeldung - und keinen Fehlversuch
	prov.mu.Lock()
	prov.aus = true
	prov.mu.Unlock()
	if st, m := anmelden("alex", "tunnel-kennwort", "444444"); st != 503 || m["fehler"] != "anmeldedienst" {
		t.Fatalf("anmeldung ohne provider: %d %v", st, m)
	}
	zu("ohne provider")
}

package tunnel_test

import (
	"context"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"wolke.example/tunnel/ablage"
	"wolke.example/tunnel/innen"
	"wolke.example/tunnel/klient"
	"wolke.example/tunnel/schluessel"
)

const gutesKennwort = "ein-langes-eigenes-kennwort"

func neueAblage(t *testing.T) *ablage.Ablage {
	t.Helper()
	return ablage.Neu(filepath.Join(t.TempDir(), "zustand.json"))
}

// Einladung: genau einmal, Kennwort-Regel, danach stimmt nur das richtige Kennwort.
func TestEinladungUndKennwort(t *testing.T) {
	a := neueAblage(t)
	if _, err := a.Einladen("Alex!", time.Hour); err != ablage.ErrName {
		t.Fatalf("ungueltiger name angenommen: %v", err)
	}
	code, err := a.Einladen("alex", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.Einloesen(code, "zu-kurz"); err != ablage.ErrKennwort {
		t.Fatalf("kurzes kennwort: %v", err)
	}
	if _, err := a.Einloesen(code, "mein-alex-kennwort-lang"); err != ablage.ErrKennwort {
		t.Fatalf("kennwort mit benutzername: %v", err)
	}
	if _, err := a.Einloesen("AAAAA-BBBBB", gutesKennwort); err != ablage.ErrEinladung {
		t.Fatalf("erfundener code: %v", err)
	}
	// Schreibweise des Codes ist egal (klein, ohne Strich)
	name, err := a.Einloesen(strings.ToLower(strings.ReplaceAll(code, "-", "")), gutesKennwort)
	if err != nil || name != "alex" {
		t.Fatalf("einloesen: %q %v", name, err)
	}
	if _, err := a.Einloesen(code, gutesKennwort); err != ablage.ErrEinladung {
		t.Fatalf("zweite benutzung: %v", err)
	}
	if _, err := a.Einladen("alex", time.Hour); err != ablage.ErrVorhanden {
		t.Fatalf("einladung fuer vorhandenen benutzer: %v", err)
	}
	if !a.Pruefen("alex", gutesKennwort) || a.Pruefen("alex", gutesKennwort+"x") || a.Pruefen("niemand", gutesKennwort) {
		t.Fatal("kennwortpruefung falsch")
	}
	abgelaufen, _ := a.Einladen("anna", -time.Minute)
	if _, err := a.Einloesen(abgelaufen, gutesKennwort); err != ablage.ErrEinladung {
		t.Fatalf("abgelaufene einladung: %v", err)
	}
}

// Geraete: Schluessel-Form, kein Schluessel doppelt, hoechstens fuenf je Benutzer, Adressen fortlaufend, nur eigene loeschbar.
func TestGeraeteInDerAblage(t *testing.T) {
	a := neueAblage(t)
	if _, err := a.GeraetAnlegen("alex", "PC", "kein-schluessel"); err != ablage.ErrSchluessel {
		t.Fatalf("falscher schluessel: %v", err)
	}
	var erstes ablage.Geraet
	for i := 0; i < ablage.MaxGeraeteJeBenutzer; i++ {
		_, pub := paar(t)
		g, err := a.GeraetAnlegen("alex", "Geraet", pub)
		if err != nil {
			t.Fatal(err)
		}
		if soll, _ := schluessel.Adresse(pub); g.Adresse != soll.String() || !strings.HasPrefix(g.Adresse, "fd99::") {
			t.Fatalf("adresse %s nicht aus dem schluessel abgeleitet (%s)", g.Adresse, soll)
		}
		if i == 0 {
			erstes = g
			if _, err := a.GeraetAnlegen("anna", "Kopie", strings.ToUpper(pub)); err != ablage.ErrDoppelt {
				t.Fatalf("doppelter schluessel: %v", err)
			}
		}
	}
	_, pub := paar(t)
	if _, err := a.GeraetAnlegen("alex", "Sechstes", pub); err != ablage.ErrZuViele {
		t.Fatalf("sechstes geraet: %v", err)
	}
	if _, err := a.GeraetEntfernen("anna", erstes.ID); err != ablage.ErrUnbekannt {
		t.Fatalf("fremdes geraet entfernt: %v", err)
	}
	if _, err := a.GeraetEntfernen("alex", erstes.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := a.GeraetAnlegen("alex", "Neu", pub); err != nil {
		t.Fatalf("nach dem entfernen ist wieder platz: %v", err)
	}
}

type browser struct {
	t    *testing.T
	c    *http.Client
	base string
}

func (b *browser) seite() string {
	b.t.Helper()
	r, err := b.c.Get(b.base + "/")
	if err != nil {
		b.t.Fatal(err)
	}
	defer r.Body.Close()
	s, _ := io.ReadAll(r.Body)
	return string(s)
}

func (b *browser) senden(pfad string, felder url.Values) string {
	b.t.Helper()
	r, err := b.c.PostForm(b.base+pfad, felder)
	if err != nil {
		b.t.Fatal(err)
	}
	defer r.Body.Close()
	s, _ := io.ReadAll(r.Body)
	return string(s)
}

var kennungMuster = regexp.MustCompile(`name="kennung" value="([0-9a-f]{64})"`)

// Der ganze Weg: Einladung einloesen, anmelden, Geraet eintragen -> der Browser-Schluessel kommt durch den Tunnel;
// Geraet entfernen -> sofort nicht mehr. Dazu: falsche Formular-Kennung, Sperre nach Fehlversuchen, fremde Absender.
func TestAnmeldungVonInnenLaesstGeraetZu(t *testing.T) {
	a := neueAblage(t)
	relaisURL, torPub, tor := aufbauMitTor(t, "")
	lokal := []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8"), netip.MustParsePrefix("::1/128")}
	srv := httptest.NewServer(innen.Neu(innen.Konfig{Ablage: a, Tor: tor, TorOeffentlich: torPub, Erlaubt: lokal, Log: t.Logf}))
	defer srv.Close()
	jar, _ := cookiejar.New(nil)
	b := &browser{t: t, c: &http.Client{Jar: jar}, base: srv.URL}

	kPriv, kPub := paar(t)
	ctx, ab := context.WithTimeout(context.Background(), 40*time.Second)
	defer ab()
	// wie die echte Seite: eigene Adresse aus dem Schluessel abgeleitet, Pfoertner unter fd99::1
	eigene, _ := schluessel.Adresse(kPub)
	const ziel = "http://[fd99::1]/"
	k, err := klient.Starten(ctx, relaisURL, kPriv, torPub, eigene, schluessel.TorAdresse)
	if err != nil {
		t.Fatal(err)
	}
	defer k.Schliessen()
	if r, err := k.HTTP(4 * time.Second).Get(ziel); err == nil {
		r.Body.Close()
		t.Fatal("nicht eingetragenes geraet kam durch")
	}

	code, err := a.Einladen("alex", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if s := b.senden("/einladung", url.Values{"code": {code}, "kennwort": {gutesKennwort}, "kennwort2": {gutesKennwort + "!"}}); !strings.Contains(s, "verschieden") {
		t.Fatal("ungleiche kennwoerter nicht gemeldet")
	}
	if s := b.senden("/einladung", url.Values{"code": {code}, "kennwort": {gutesKennwort}, "kennwort2": {gutesKennwort}}); !strings.Contains(s, "Benutzer angelegt") {
		t.Fatalf("einladung nicht eingeloest")
	}
	if s := b.senden("/anmelden", url.Values{"name": {"alex"}, "kennwort": {"falsch-falsch-falsch"}}); !strings.Contains(s, "stimmt nicht") || strings.Contains(s, torPub) {
		t.Fatal("falsches kennwort angenommen")
	}
	s := b.senden("/anmelden", url.Values{"name": {"Alex"}, "kennwort": {gutesKennwort}})
	if !strings.Contains(s, "Angemeldet als alex") || !strings.Contains(s, torPub) {
		t.Fatal("anmeldung zeigt den schluessel des pfoertners nicht")
	}
	kennung := kennungMuster.FindStringSubmatch(s)
	if kennung == nil {
		t.Fatal("keine formular-kennung in der seite")
	}
	// ohne bzw. mit falscher Formular-Kennung passiert nichts
	b.senden("/geraet", url.Values{"name": {"PC"}, "oeffentlich": {kPub}, "kennung": {strings.Repeat("0", 64)}})
	if g, _ := a.AlleGeraete(); len(g) != 0 {
		t.Fatal("geraet ohne gueltige formular-kennung eingetragen")
	}
	if s := b.senden("/geraet", url.Values{"name": {"PC"}, "oeffentlich": {kPub}, "kennung": {kennung[1]}}); !strings.Contains(s, "Gerät eingetragen") || !strings.Contains(s, kPub) {
		t.Fatal("geraet nicht eingetragen")
	}
	r, err := k.HTTP(15 * time.Second).Get(ziel)
	if err != nil {
		t.Fatalf("eingetragenes geraet kommt nicht durch: %v", err)
	}
	antwort, _ := io.ReadAll(r.Body)
	r.Body.Close()
	if !strings.Contains(string(antwort), "["+eigene.String()+"]") {
		t.Fatalf("pfoertner sieht nicht die abgeleitete adresse: %s", antwort)
	}

	g, _ := a.Geraete("alex")
	if s := b.senden("/geraet/entfernen", url.Values{"id": {g[0].ID}, "kennung": {kennung[1]}}); !strings.Contains(s, "Gerät entfernt") {
		t.Fatal("geraet nicht entfernt")
	}
	if r, err := k.HTTP(6 * time.Second).Get(ziel); err == nil {
		r.Body.Close()
		t.Fatal("entferntes geraet kommt noch durch")
	}

	// Sperre: fuenf Fehlversuche, danach hilft auch das richtige Kennwort nicht
	b.senden("/abmelden", url.Values{"kennung": {kennung[1]}})
	for i := 0; i < 5; i++ {
		b.senden("/anmelden", url.Values{"name": {"alex"}, "kennwort": {"falsch-falsch-falsch"}})
	}
	if s := b.senden("/anmelden", url.Values{"name": {"alex"}, "kennwort": {gutesKennwort}}); !strings.Contains(s, "Zu viele Fehlversuche") {
		t.Fatal("keine sperre nach fuenf fehlversuchen")
	}

	// fremder Absender: die Seite gibt es fuer ihn nicht
	fremd := httptest.NewServer(innen.Neu(innen.Konfig{Ablage: a, Tor: tor, TorOeffentlich: torPub, Erlaubt: []netip.Prefix{netip.MustParsePrefix("192.168.210.40/32")}}))
	defer fremd.Close()
	fr, err := http.Get(fremd.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	fr.Body.Close()
	if fr.StatusCode != http.StatusForbidden {
		t.Fatalf("fremder absender bekam %d", fr.StatusCode)
	}
}

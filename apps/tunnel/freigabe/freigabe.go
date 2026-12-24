// Paket freigabe ist die Kette der Anmeldungen im Tunnel. Ein Browser, der sich dem Pfoertner vorgestellt hat, ist nur
// GAST: Er erreicht allein diese Anmeldung. Bevor der Pfoertner ihm einen Rechner zeigt, muessen drei Anmeldungen in
// fester Reihenfolge gelingen - abwechselnd mit zwei verschiedenen Benutzern bei zwei Benutzerstaemmen (Vorgabe, 08.12.2026:
// "auth sollte in abwechslung gehen"):
//
//	Stufe 0 -> 1   Tunnel-Benutzer  (eigener Benutzer, nicht das AD-Konto)  Kennwort + Einmalcode   "baut den Tunnel"
//	Stufe 1 -> 2   AD-Konto                                                   Kennwort + Einmalcode
//	Stufe 2 -> 3   Tunnel-Benutzer noch einmal (derselbe wie zuerst)          Kennwort + neuer Einmalcode
//	Stufe 3        frei: Rechner und Bildschirm
//
// Die Anmeldung an der IdiotenCloud (AD-Konto beim oeffentlichen Keycloak) liegt davor, die Windows-Anmeldung am
// Bildschirm des Rechners danach. Geprueft wird nicht hier: jede Anmeldung geht an den internen Identity Provider
// (Paket idp), der im LAN steht und nie oeffentlich ist. Alles laeuft im Tunnel, Ende zu Ende - die IdiotenCloud sieht
// weder Benutzer noch Kennwort noch Code.
//
// Der Stand haengt an der Adresse des Browsers im Tunnel. Die kann ein anderer nicht vortaeuschen: WireGuard nimmt von
// jedem Schluessel nur Pakete mit dessen eigener Adresse an.
//
//	GET    /sitzung   -> { stufe, naechste, angemeldet, tunnelBenutzer, adBenutzer, bis }
//	POST   /sitzung   { benutzer, kennwort, code } -> 200 neuer Stand | 401 anmeldung | 409 nicht-eingerichtet |
//	                                                 429 gesperrt | 503 anmeldedienst
//	DELETE /sitzung   -> zurueck auf Stufe 0
package freigabe

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"

	"wolke.example/tunnel/idp"
)

const (
	maxFehler = 5
	sperrzeit = 15 * time.Minute
	// Die drei Anmeldungen gehoeren zusammen: wer nach der ersten zu lange braucht, faengt von vorn an.
	ketteFrist = 10 * time.Minute
)

// Pruefer meldet einen Benutzer an: art = "tunnel" oder "ad". Liefert den Namen, den der Provider bestaetigt.
// Fehler: idp.ErrAnmeldung, idp.ErrNichtFertig, idp.ErrNichtErreichbar.
type Pruefer interface {
	Pruefen(ctx context.Context, art, benutzer, kennwort, code string) (string, error)
}

// folge: welche Art von Anmeldung die Stufen 0, 1 und 2 verlangen
var folge = [3]string{"tunnel", "ad", "tunnel"}

type eintrag struct {
	stufe  int
	tunnel string    // Tunnel-Benutzer der ersten Anmeldung
	ad     string    // AD-Konto der zweiten
	seit   time.Time // Beginn der Kette
	bis    time.Time // gilt bis (ab Stufe 3)
}

type zaehler struct {
	fehler int
	bis    time.Time
}

type Freigaben struct {
	// Gast, optional: Ist diese Adresse gerade im Tunnel (pfoertner.Tor.IstGast)? Geht der Browser, faellt sein Stand weg.
	// nil = nicht pruefen (fest eingetragene Peers, Tests).
	Gast func(adresse netip.Addr) bool

	pruefer Pruefer
	dauer   time.Duration
	log     func(string, ...any)
	mu      sync.Mutex
	stand   map[string]*eintrag // Adresse im Tunnel -> Stand der Kette
	fehler  map[string]*zaehler
}

// Neu: dauer = wie lange eine vollstaendige Anmeldung gilt.
func Neu(p Pruefer, dauer time.Duration, log func(string, ...any)) *Freigaben {
	if log == nil {
		log = func(string, ...any) {}
	}
	return &Freigaben{pruefer: p, dauer: dauer, log: log, stand: map[string]*eintrag{}, fehler: map[string]*zaehler{}}
}

func adresse(absender string) (netip.Addr, string) {
	ap, err := netip.ParseAddrPort(absender)
	if err != nil {
		return netip.Addr{}, ""
	}
	a := ap.Addr().Unmap()
	return a, a.String()
}

// lesen liefert den gueltigen Stand zu einem Absender (Kopie) - abgelaufene, verwaiste und zu alte Ketten fallen weg.
func (f *Freigaben) lesen(absender string) eintrag {
	a, adr := adresse(absender)
	da := f.Gast == nil || (a.IsValid() && f.Gast(a))
	f.mu.Lock()
	defer f.mu.Unlock()
	e := f.stand[adr]
	if e == nil {
		return eintrag{}
	}
	jetzt := time.Now()
	if !da || (e.stufe == 3 && jetzt.After(e.bis)) || (e.stufe < 3 && jetzt.Sub(e.seit) > ketteFrist) {
		delete(f.stand, adr)
		return eintrag{}
	}
	return *e
}

// Erlaubt: Hat der Browser hinter diesem Absender (Adresse:Port im Tunnel) die ganze Kette bestanden?
func (f *Freigaben) Erlaubt(absender string) bool { return f.lesen(absender).stufe == 3 }

// Benutzer liefert "tunnelbenutzer+adkonto" des vollstaendig angemeldeten Browsers hinter einem Absender ("" = nicht frei).
func (f *Freigaben) Benutzer(absender string) string {
	e := f.lesen(absender)
	if e.stufe != 3 {
		return ""
	}
	return e.tunnel + "+" + e.ad
}

func (f *Freigaben) gesperrt(k string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	z := f.fehler[k]
	if z == nil {
		return false
	}
	if z.fehler >= maxFehler && time.Now().Before(z.bis) {
		return true
	}
	if time.Now().After(z.bis) {
		delete(f.fehler, k)
	}
	return false
}

func (f *Freigaben) fehlversuch(k string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.fehler) > 5000 {
		for s, z := range f.fehler {
			if time.Now().After(z.bis) {
				delete(f.fehler, s)
			}
		}
	}
	z := f.fehler[k]
	if z == nil {
		z = &zaehler{}
		f.fehler[k] = z
	}
	z.fehler++
	z.bis = time.Now().Add(sperrzeit)
}

func antwort(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (f *Freigaben) bild(absender string) map[string]any {
	e := f.lesen(absender)
	m := map[string]any{"stufe": e.stufe, "angemeldet": e.stufe == 3, "naechste": ""}
	if e.stufe < 3 {
		m["naechste"] = folge[e.stufe]
	}
	if e.tunnel != "" {
		m["tunnelBenutzer"] = e.tunnel
	}
	if e.ad != "" {
		m["adBenutzer"] = e.ad
	}
	if e.stufe == 3 {
		m["bis"] = e.bis.UTC().Format(time.RFC3339)
	}
	return m
}

// ServeHTTP bedient /sitzung im Tunnel.
func (f *Freigaben) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	a, adr := adresse(r.RemoteAddr)
	if adr == "" || (f.Gast != nil && !f.Gast(a)) {
		antwort(w, http.StatusForbidden, map[string]string{"fehler": "geraet"})
		return
	}
	switch r.Method {
	case http.MethodGet:
		antwort(w, http.StatusOK, f.bild(r.RemoteAddr))
	case http.MethodDelete:
		f.mu.Lock()
		e := f.stand[adr]
		delete(f.stand, adr)
		f.mu.Unlock()
		if e != nil {
			f.log("sitzung: %s (%s) abgemeldet auf stufe %d", e.tunnel, adr, e.stufe)
		}
		antwort(w, http.StatusOK, f.bild(r.RemoteAddr))
	case http.MethodPost:
		var ein struct {
			Benutzer string `json:"benutzer"`
			Kennwort string `json:"kennwort"`
			Code     string `json:"code"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&ein); err != nil {
			antwort(w, http.StatusBadRequest, map[string]string{"fehler": "anfrage"})
			return
		}
		e := f.lesen(r.RemoteAddr)
		if e.stufe == 3 {
			antwort(w, http.StatusOK, f.bild(r.RemoteAddr))
			return
		}
		art := folge[e.stufe]
		name := strings.ToLower(strings.TrimSpace(ein.Benutzer))
		code := strings.ReplaceAll(strings.TrimSpace(ein.Code), " ", "")
		// gezaehlt wird je Benutzer UND je Adresse im Tunnel: fuenf Fehlversuche sperren beide fuer eine Viertelstunde
		kb, ka := art+":"+name, "a:"+adr
		if f.gesperrt(kb) || f.gesperrt(ka) {
			antwort(w, http.StatusTooManyRequests, map[string]string{"fehler": "gesperrt"})
			return
		}
		var bestaetigt string
		err := idp.ErrAnmeldung
		// die dritte Anmeldung muss derselbe Tunnel-Benutzer sein wie die erste
		if name != "" && len(name) <= 64 && len(ein.Kennwort) <= 256 && len(code) == 6 && !(e.stufe == 2 && name != e.tunnel) {
			ctx, ab := context.WithTimeout(r.Context(), 12*time.Second)
			bestaetigt, err = f.pruefer.Pruefen(ctx, art, name, ein.Kennwort, code)
			ab()
		}
		switch {
		case errors.Is(err, idp.ErrNichtErreichbar):
			f.log("sitzung: stufe %d (%s) fuer %q (%s): anmeldedienst nicht erreichbar: %v", e.stufe, art, name, adr, err)
			antwort(w, http.StatusServiceUnavailable, map[string]string{"fehler": "anmeldedienst"})
		case errors.Is(err, idp.ErrNichtFertig):
			// zaehlt als Fehlversuch: sonst liesse sich an einem Konto ohne Einmalcode ungebremst das Kennwort raten
			f.fehlversuch(kb)
			f.fehlversuch(ka)
			f.log("sitzung: stufe %d (%s) fuer %q (%s) abgelehnt: konto beim anmeldedienst nicht fertig eingerichtet", e.stufe, art, name, adr)
			antwort(w, http.StatusConflict, map[string]string{"fehler": "nicht-eingerichtet"})
		case err != nil:
			f.fehlversuch(kb)
			f.fehlversuch(ka)
			f.log("sitzung: stufe %d (%s) fuer %q (%s) abgelehnt", e.stufe, art, name, adr)
			antwort(w, http.StatusUnauthorized, map[string]string{"fehler": "anmeldung"})
		default:
			f.mu.Lock()
			n := f.stand[adr]
			if n == nil || n.stufe != e.stufe { // inzwischen zurueckgesetzt oder von einer zweiten Anfrage ueberholt
				n = &eintrag{seit: time.Now()}
				if e.stufe != 0 {
					f.mu.Unlock()
					antwort(w, http.StatusConflict, map[string]string{"fehler": "reihenfolge"})
					return
				}
				f.stand[adr] = n
			}
			switch e.stufe {
			case 0:
				n.tunnel, n.seit = bestaetigt, time.Now()
			case 1:
				n.ad = bestaetigt
			case 2:
				n.bis = time.Now().Add(f.dauer)
			}
			n.stufe = e.stufe + 1
			delete(f.fehler, kb)
			delete(f.fehler, ka)
			stufe := n.stufe
			f.mu.Unlock()
			f.log("sitzung: stufe %d bestanden (%s als %s, %s)%s", stufe, art, bestaetigt, adr, map[bool]string{true: " - frei fuer " + f.dauer.String(), false: ""}[stufe == 3])
			antwort(w, http.StatusOK, f.bild(r.RemoteAddr))
		}
	default:
		w.Header().Set("Allow", "GET, POST, DELETE")
		antwort(w, http.StatusMethodNotAllowed, map[string]string{"fehler": "methode"})
	}
}

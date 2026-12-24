// Der Pfoertner als Programm. Konfiguration: eine JSON-Datei (Pfad als erstes Argument, Vorgabe /etc/pfoertner/pfoertner.json)
//
//	{ "relais": "wss://.../tunnel/v1/tor", "token_datei": "/etc/pfoertner/token", "privat_datei": "/etc/pfoertner/privat",
//	  "adresse": "10.99.0.1", "peers": [ { "oeffentlich": "<hex>", "adresse": "10.99.0.2" } ] }
//
// Stand der Probe: Im Tunnel antwortet nur eine Testseite des Pfoertners selbst. Es wird nichts ins LAN weitergereicht.
package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"wolke.example/tunnel/ablage"
	"wolke.example/tunnel/bildschirm"
	"wolke.example/tunnel/freigabe"
	"wolke.example/tunnel/idp"
	"wolke.example/tunnel/innen"
	"wolke.example/tunnel/pfoertner"
	"wolke.example/tunnel/schluessel"
)

type datei struct {
	Relais      string `json:"relais"`
	TokenDatei  string `json:"token_datei"`
	PrivatDatei string `json:"privat_datei"`
	Adresse     string `json:"adresse"`
	Peers       []struct {
		Oeffentlich string `json:"oeffentlich"`
		Adresse     string `json:"adresse"`
	} `json:"peers"`
	// Anmeldung der Geraete (Paket innen): Ablage-Datei, Lauschadresse der Seite, erlaubte Absender (z. B. nur Traefik),
	// sicher = Cookie nur ueber HTTPS. Ohne "zustand" gibt es nur die fest eingetragenen Peers.
	Zustand      string   `json:"zustand"`
	Innen        string   `json:"innen"`
	InnenErlaubt []string `json:"innen_erlaubt"`
	InnenSicher  bool     `json:"innen_sicher"`
	// Gaeste: so viele unbekannte Browser duerfen gleichzeitig als Gast im Tunnel sein (pfoertner.Konfig.Gaeste).
	// 0 = keine: dann kommen nur Geraete herein, die an der Seite von innen eingetragen wurden.
	Gaeste int `json:"gaeste"`
	// IdP: der interne Identity Provider (Keycloak im LAN, nie oeffentlich), der die Anmeldungen im Tunnel prueft.
	// url = wie der Pfoertner ihn erreicht, aussteller = was im Token stehen muss (leer = url), client +
	// geheimnis_datei = damit weist sich der Pfoertner aus, realm_tunnel / realm_ad = die zwei Benutzerstaemme.
	IdP *struct {
		URL            string `json:"url"`
		Aussteller     string `json:"aussteller"`
		Client         string `json:"client"`
		GeheimnisDatei string `json:"geheimnis_datei"`
		// ca_datei: das Zertifikat des Providers (PEM). Gesetzt = der Pfoertner vertraut fuer diese Verbindung NUR ihm,
		// keiner anderen Stelle; die Kennwoerter gehen so verschluesselt und nur an den echten Provider.
		CADatei     string `json:"ca_datei"`
		RealmTunnel string `json:"realm_tunnel"`
		RealmAD     string `json:"realm_ad"`
	} `json:"idp"`
	// Bildschirm (Paket bildschirm): der einzige Weg vom Tunnel ins LAN. Fehlt der Eintrag, gibt es ihn nicht.
	// guacd = Adresse des lokalen guacd, ziele = die Rechner, deren Bildschirm gezeigt werden darf.
	Bildschirm *struct {
		Guacd string            `json:"guacd"`
		Ziele []bildschirm.Ziel `json:"ziele"`
	} `json:"bildschirm"`
}

func lesen(pfad string) datei {
	roh, err := os.ReadFile(pfad)
	if err != nil {
		log.Fatal(err)
	}
	var d datei
	if err := json.Unmarshal(roh, &d); err != nil {
		log.Fatalf("%s: %v", pfad, err)
	}
	return d
}

func zeile(pfad string) string {
	b, err := os.ReadFile(pfad)
	if err != nil {
		log.Fatalf("%s: %v", pfad, err)
	}
	return strings.TrimSpace(string(b))
}

// anmeldedienst baut aus dem Abschnitt "idp" der Konfiguration die Verbindung zum internen Identity Provider.
func anmeldedienst(d datei) *idp.Dienst {
	if d.IdP == nil {
		log.Fatal("in der Konfiguration fehlt \"idp\"")
	}
	if !strings.HasPrefix(d.IdP.URL, "https://") {
		log.Fatal("idp: die Adresse des Anmeldedienstes muss mit https:// beginnen (Kennwoerter nie unverschluesselt)")
	}
	p := &idp.Dienst{Basis: d.IdP.URL, Aussteller: d.IdP.Aussteller, ClientID: d.IdP.Client, ClientGeheimnis: zeile(d.IdP.GeheimnisDatei),
		Realms: map[string]string{"tunnel": d.IdP.RealmTunnel, "ad": d.IdP.RealmAD}}
	if d.IdP.CADatei != "" {
		pem, err := os.ReadFile(d.IdP.CADatei)
		if err != nil {
			log.Fatal(err)
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(pem) {
			log.Fatalf("idp: %s enthaelt kein Zertifikat", d.IdP.CADatei)
		}
		p.HTTP = &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{
			TLSClientConfig: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}, Proxy: nil,
			MaxIdleConns: 4, IdleConnTimeout: 60 * time.Second, TLSHandshakeTimeout: 5 * time.Second}}
	}
	return p
}

func main() {
	pfad := "/etc/pfoertner/pfoertner.json"
	if len(os.Args) > 1 {
		pfad = os.Args[1]
	}
	if pfad == "anmeldung-pruefen" { // pfoertner anmeldung-pruefen <konfig> <art> <benutzer>: Kennwort und Einmalcode als zwei Zeilen von der Eingabe
		if len(os.Args) != 5 {
			log.Fatal("aufruf: pfoertner anmeldung-pruefen <konfig> <tunnel|ad> <benutzer>   (Kennwort und Einmalcode: zwei Zeilen von der Eingabe)")
		}
		ein := bufio.NewScanner(os.Stdin)
		var z [2]string
		for i := range z {
			if ein.Scan() {
				z[i] = strings.TrimRight(ein.Text(), "\r")
			}
		}
		ctx, ab := context.WithTimeout(context.Background(), 15*time.Second)
		defer ab()
		name, err := anmeldedienst(lesen(os.Args[2])).Pruefen(ctx, os.Args[3], os.Args[4], z[0], strings.TrimSpace(z[1]))
		if err != nil {
			fmt.Printf("abgelehnt: %v\n", err)
			os.Exit(1)
		}
		fmt.Printf("angenommen: %s (vom Anmeldedienst unterschrieben)\n", name)
		return
	}
	if pfad == "schluessel" { // Hilfe beim Einrichten: neues Schluesselpaar ausgeben
		p, o, err := schluessel.Neu()
		if err != nil {
			log.Fatal(err)
		}
		fmt.Printf("privat %s\noeffentlich %s\n", p, o)
		return
	}
	if pfad == "adresse" { // pfoertner adresse <oeffentlicher schluessel>: die daraus abgeleitete Tunnel-Adresse
		if len(os.Args) != 3 {
			log.Fatal("aufruf: pfoertner adresse <oeffentlicher schluessel>")
		}
		a, err := schluessel.Adresse(os.Args[2])
		if err != nil {
			log.Fatal(err)
		}
		fmt.Println(a)
		return
	}
	if pfad == "totp" { // pfoertner totp <geheimnis>: der jetzt gueltige Einmalcode dazu (fuer Proben)
		if len(os.Args) != 3 {
			log.Fatal("aufruf: pfoertner totp <geheimnis>")
		}
		c, err := ablage.TotpCode(os.Args[2], time.Now())
		if err != nil {
			log.Fatal(err)
		}
		fmt.Println(c)
		return
	}
	if pfad == "einladen" { // pfoertner einladen <konfig> <benutzername>: Einmal-Code fuer einen neuen Tunnel-Benutzer
		if len(os.Args) != 4 {
			log.Fatal("aufruf: pfoertner einladen <konfig> <benutzername>")
		}
		d := lesen(os.Args[2])
		if d.Zustand == "" {
			log.Fatal("in der Konfiguration fehlt \"zustand\"")
		}
		code, err := ablage.Neu(d.Zustand).Einladen(os.Args[3], 24*time.Hour)
		if err != nil {
			log.Fatal(err)
		}
		fmt.Printf("einladung fuer %s (gilt 24 Stunden, genau einmal): %s\n", os.Args[3], code)
		return
	}
	d := lesen(pfad)
	adr, err := netip.ParseAddr(d.Adresse)
	if err != nil {
		log.Fatalf("adresse: %v", err)
	}
	k := pfoertner.Konfig{RelaisURL: d.Relais, Token: zeile(d.TokenDatei), Privat: zeile(d.PrivatDatei), Adresse: adr, Log: log.Printf}
	for _, p := range d.Peers {
		a, err := netip.ParseAddr(p.Adresse)
		if err != nil {
			log.Fatalf("peer-adresse %q: %v", p.Adresse, err)
		}
		k.Peers = append(k.Peers, pfoertner.Peer{Oeffentlich: p.Oeffentlich, Adresse: a})
	}
	gestartet := time.Now()
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		log.Printf("abruf im tunnel von %s: %s %s", r.RemoteAddr, r.Method, r.URL.Path)
		fmt.Fprintf(w, "hallo vom pfoertner (laeuft seit %s), du bist %s\n", gestartet.Format(time.RFC3339), r.RemoteAddr)
	})
	// Durchsatz messen: /last?mb=<1..200> liefert so viele Megabyte (Nullen) - nur Last, kein Inhalt.
	mux.HandleFunc("/last", func(w http.ResponseWriter, r *http.Request) {
		mb, _ := strconv.Atoi(r.URL.Query().Get("mb"))
		if mb < 1 || mb > 200 {
			http.Error(w, "mb zwischen 1 und 200", http.StatusBadRequest)
			return
		}
		log.Printf("lastprobe im tunnel von %s: %d MB", r.RemoteAddr, mb)
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Length", strconv.Itoa(mb<<20))
		block := make([]byte, 64<<10)
		for i := 0; i < mb*16; i++ {
			if _, err := w.Write(block); err != nil {
				return
			}
		}
	})
	// /ziele: Namen und Titel der Rechner, deren Bildschirm es gibt (ohne Adressen); leer, wenn es keinen gibt
	ziele := []map[string]string{}
	var fg *freigabe.Freigaben
	if d.Bildschirm != nil {
		bd, err := bildschirm.Neu(d.Bildschirm.Guacd, d.Bildschirm.Ziele, log.Printf)
		if err != nil {
			log.Fatal(err)
		}
		if d.Zustand != "" && d.IdP == nil {
			log.Printf("hinweis: \"zustand\" allein schaltet keine Anmeldung im Tunnel mehr - dafuer braucht es \"idp\" (interner Identity Provider)")
		}
		// Mit "idp" gilt die Kette der Anmeldungen (Paket freigabe): Tunnel-Benutzer, AD-Konto, Tunnel-Benutzer - geprueft
		// vom internen Identity Provider im LAN. Jeder Browser darf dafuer als Gast in den Tunnel ("gaeste"); ein Gast
		// sieht nur die Anmeldung. Ohne "idp" (nur fest eingetragene Peers: Labor, Proben) gibt es diese Kette nicht.
		if d.IdP != nil {
			fg = freigabe.Neu(anmeldedienst(d), 8*time.Hour, log.Printf)
			bd.Erlaubt = fg.Erlaubt
			bd.Wer = fg.Benutzer
			mux.Handle("/sitzung", fg)
			k.Gaeste = d.Gaeste
			log.Printf("bildschirm: nur nach drei anmeldungen im tunnel (tunnel-benutzer, ad-konto, tunnel-benutzer) beim anmeldedienst %s, gilt 8 stunden; hoechstens %d gaeste", d.IdP.URL, d.Gaeste)
		}
		if l := bd.Liste(); l != nil {
			ziele = l
		}
		k.Stroeme = map[int]func(net.Conn){bildschirm.Port: bd.Bedienen}
		log.Printf("bildschirm: %d ziel(e) ueber guacd %s", len(ziele), d.Bildschirm.Guacd)
	}
	mux.HandleFunc("/ziele", func(w http.ResponseWriter, r *http.Request) {
		if fg != nil && !fg.Erlaubt(r.RemoteAddr) { // wer nicht angemeldet ist, erfaehrt auch keine Namen
			http.Error(w, "erst anmelden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(ziele)
	})
	k.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// die Last-Probe zieht bis zu 200 MB durch den Tunnel - nichts fuer Gaeste
		if fg != nil && r.URL.Path == "/last" && !fg.Erlaubt(r.RemoteAddr) {
			http.Error(w, "erst anmelden", http.StatusForbidden)
			return
		}
		mux.ServeHTTP(w, r)
	})
	oe, _ := schluessel.Oeffentlich(k.Privat)
	relais := d.Relais
	if relais == "" {
		relais = "(keins)"
	}
	log.Printf("pfoertner startet: relais %s, eigener oeffentlicher schluessel %s, %d peer(s)", relais, oe, len(k.Peers))
	ctx, ab := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer ab()
	tor, err := pfoertner.Starten(ctx, k)
	if err != nil {
		log.Fatal(err)
	}
	if fg != nil {
		fg.Gast = tor.IstGast
	}
	if d.Zustand != "" {
		a := ablage.Neu(d.Zustand)
		geraete, err := a.AlleGeraete()
		if err != nil {
			log.Fatalf("ablage: %v", err)
		}
		for _, g := range geraete {
			ga, _ := netip.ParseAddr(g.Adresse)
			if err := tor.PeerSetzen(g.Oeffentlich, ga); err != nil {
				log.Printf("geraet %s/%s nicht eingetragen: %v", g.Benutzer, g.Name, err)
			}
		}
		log.Printf("%d geraet(e) aus der ablage zugelassen", len(geraete))
		if d.Innen != "" {
			var erlaubt []netip.Prefix
			for _, e := range d.InnenErlaubt {
				if !strings.Contains(e, "/") {
					e += "/32"
				}
				p, err := netip.ParsePrefix(e)
				if err != nil {
					log.Fatalf("innen_erlaubt %q: %v", e, err)
				}
				erlaubt = append(erlaubt, p)
			}
			srv := &http.Server{
				Addr:              d.Innen,
				Handler:           innen.Neu(innen.Konfig{Ablage: a, Tor: tor, TorOeffentlich: oe, Erlaubt: erlaubt, Sicher: d.InnenSicher, Log: log.Printf}),
				ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 20 * time.Second, WriteTimeout: 20 * time.Second, IdleTimeout: 60 * time.Second,
			}
			go func() {
				log.Printf("anmelde-seite (nur von innen) lauscht auf %s, erlaubte absender: %v", d.Innen, erlaubt)
				if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
					log.Fatalf("anmelde-seite: %v", err)
				}
			}()
		}
	}
	<-ctx.Done()
	tor.Schliessen()
}

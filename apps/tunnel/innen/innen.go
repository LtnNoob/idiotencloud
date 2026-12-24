// Paket innen ist die Anmelde-Seite des Pfoertners. Sie ist NUR von innen erreichbar (LAN/VPN, hinter Traefik) und
// nie durch den Tunnel oder ueber die IdiotenCloud: Wer ein Geraet (einen Browser) fuer den Tunnel zulassen will, muss
// dafuer schon im Haus sein. Eine uebernommene IdiotenCloud kann deshalb kein Geraet eintragen.
//
// Ablauf: Einladung (Einmal-Code, erzeugt der Betreiber mit "pfoertner einladen") einloesen und dabei ein eigenes
// Kennwort setzen -> anmelden -> oeffentlichen Schluessel des Browsers eintragen. Die Seite zeigt den oeffentlichen
// Schluessel des Pfoertners, den man im Browser hinterlegt. Kein JavaScript, jede Aenderung mit Formular-Kennung.
package innen

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"html/template"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"time"

	"rsc.io/qr"

	"wolke.example/tunnel/ablage"
)

// Tor ist das, was die Seite vom laufenden Pfoertner braucht.
type Tor interface {
	PeerSetzen(oeffentlich string, adresse netip.Addr) error
	PeerEntfernen(oeffentlich string) error
}

type Konfig struct {
	Ablage         *ablage.Ablage
	Tor            Tor
	TorOeffentlich string
	// Erlaubt: Absender, die die Seite ueberhaupt sehen duerfen (z. B. nur Traefik). Alles andere bekommt 403.
	Erlaubt []netip.Prefix
	// Sicher: Cookie nur ueber HTTPS (true, wenn die Seite hinter Traefik mit TLS liegt)
	Sicher bool
	Log    func(format string, a ...any)
}

const (
	leerlauf     = 30 * time.Minute
	maxFehler    = 5
	sperrzeit    = 15 * time.Minute
	cookieName   = "pf_s"
	maxSitzungen = 200
)

type sitzung struct {
	benutzer string
	kennung  string // Formular-Kennung gegen untergeschobene Anfragen
	zuletzt  time.Time
}

type zaehler struct {
	fehler int
	bis    time.Time
}

type seite struct {
	k         Konfig
	mu        sync.Mutex
	sitzungen map[string]*sitzung
	fehler    map[string]*zaehler
}

var meldungen = map[string]string{
	"anmeldung":   "Name oder Kennwort stimmt nicht.",
	"gesperrt":    "Zu viele Fehlversuche. Bitte in 15 Minuten noch einmal.",
	"einladung":   ablage.ErrEinladung.Error() + ".",
	"kennwort":    ablage.ErrKennwort.Error() + ".",
	"ungleich":    "Die zwei Kennwort-Eingaben sind verschieden.",
	"willkommen":  "Benutzer angelegt. Jetzt anmelden.",
	"schluessel":  ablage.ErrSchluessel.Error() + ".",
	"doppelt":     ablage.ErrDoppelt.Error() + ".",
	"zuviele":     ablage.ErrZuViele.Error() + ".",
	"name":        ablage.ErrGeraetName.Error() + ".",
	"eingetragen": "Gerät eingetragen. Es kann den Tunnel ab sofort benutzen.",
	"entfernt":    "Gerät entfernt. Sein Zugang ist sofort weg.",
	"fehler":      "Das hat nicht geklappt.",
	"abgemeldet":  "Abgemeldet.",
	"code":        "Der Einmalcode stimmt nicht. Bitte den aktuellen Code aus der App eingeben.",
	"codeda":      "Einmalcode eingerichtet. Er gilt ab sofort für die Anmeldung im Tunnel.",
	"codeweg":     "Einrichten abgebrochen.",
}

var vorlage = template.Must(template.New("s").Parse(`<!doctype html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pförtner</title>
<style>
:root{--bg:#f6f7f9;--fg:#1b1f24;--karte:#fff;--rand:#d6dae0;--leise:#5c6570;--akzent:#0b5cad}
@media(prefers-color-scheme:dark){:root{--bg:#14171a;--fg:#e6e8eb;--karte:#1d2126;--rand:#343a42;--leise:#9aa4af;--akzent:#6cb0f5}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif}
main{max-width:42rem;margin:0 auto;padding:1.5rem 1rem}
h1{font-size:1.4rem;margin:0 0 .5rem}h2{font-size:1.05rem;margin:0 0 .5rem}
section{background:var(--karte);border:1px solid var(--rand);border-radius:.5rem;padding:1rem;margin:1rem 0}
label{display:block;margin:.5rem 0 .15rem;color:var(--leise)}
input{font:inherit;width:100%;box-sizing:border-box;padding:.45rem .6rem;border:1px solid var(--rand);border-radius:.4rem;background:var(--bg);color:var(--fg)}
button{font:inherit;margin-top:.75rem;padding:.45rem 1rem;border:1px solid var(--rand);border-radius:.4rem;background:var(--karte);color:var(--fg);cursor:pointer}
code{overflow-wrap:anywhere;font-size:.9rem}p.leise,td.leise{color:var(--leise)}
p.meldung{border-left:.3rem solid var(--akzent);padding:.5rem .75rem;background:var(--karte)}
table{width:100%;border-collapse:collapse}td{padding:.4rem .25rem;border-top:1px solid var(--rand);vertical-align:top}
td form{margin:0}td button{margin:0}
</style></head><body><main>
<h1>Pförtner</h1>
<p class="leise">Tunnel-Benutzer für den Cloud-Rechner: Kennwort und Einmalcode. Diese Seite gibt es nur von innen.</p>
{{if .Meldung}}<p class="meldung">{{.Meldung}}</p>{{end}}
{{if .Benutzer}}
<section><h2>Angemeldet als {{.Benutzer}}</h2>
<form method="post" action="/abmelden"><input type="hidden" name="kennung" value="{{.Kennung}}"><button>Abmelden</button></form></section>
<section><h2>Schlüssel des Pförtners</h2>
<p class="leise">Der öffentliche Schlüssel dieses Pförtners. Die IdiotenCloud nennt ihn dem Browser beim Verbinden; hier steht, wie er lauten muss.</p>
<p><code>{{.TorOeffentlich}}</code></p></section>
<section><h2>Feste Geräte (nicht nötig)</h2>
<p class="leise">Von unterwegs braucht es kein eingetragenes Gerät: Jeder Browser kommt als Gast in den Tunnel und meldet sich dort mit Tunnel-Benutzer, Kennwort und Einmalcode an. Ein hier eingetragenes Gerät ist fest diesem Benutzer zugeordnet.</p>
{{if .Geraete}}<table>{{range .Geraete}}<tr><td><b>{{.Name}}</b><br><code>{{.Oeffentlich}}</code></td><td class="leise">{{.Adresse}}<br>{{.Angelegt.Format "02.01.2006"}}</td>
<td><form method="post" action="/geraet/entfernen"><input type="hidden" name="kennung" value="{{$.Kennung}}"><input type="hidden" name="id" value="{{.ID}}"><button>Entfernen</button></form></td></tr>{{end}}</table>
{{else}}<p class="leise">Noch kein Gerät eingetragen.</p>{{end}}</section>
<section><h2>Einmalcode</h2>
<p class="leise">Zweiter Faktor für die Anmeldung im Tunnel: Kennwort und ein Code aus einer Authenticator-App (TOTP). Ohne ihn zeigt der Pförtner keinen Bildschirm.</p>
{{if .TotpOffen}}
<p>In der Authenticator-App diesen Code scannen oder das Geheimnis von Hand eintragen, dann den angezeigten sechsstelligen Code hier bestätigen.</p>
<p><img src="{{.TotpBild}}" width="232" height="232" alt="QR-Code für die Authenticator-App"></p>
<p><code>{{.TotpOffen}}</code></p>
<form method="post" action="/totp/bestaetigen"><input type="hidden" name="kennung" value="{{.Kennung}}">
<label for="tc">Code aus der App</label><input id="tc" name="code" inputmode="numeric" pattern="[0-9 ]{6,7}" maxlength="7" autocomplete="one-time-code" required>
<button>Bestätigen</button></form>
<form method="post" action="/totp/verwerfen"><input type="hidden" name="kennung" value="{{.Kennung}}"><button>Abbrechen</button></form>
{{else}}
<p>{{if .TotpDa}}Eingerichtet.{{else}}<b>Noch nicht eingerichtet.</b>{{end}}</p>
<form method="post" action="/totp/beginnen"><input type="hidden" name="kennung" value="{{.Kennung}}"><button>{{if .TotpDa}}Neu einrichten{{else}}Einrichten{{end}}</button></form>
{{if .TotpDa}}<p class="leise">Beim neu Einrichten gilt der bisherige Code weiter, bis der neue bestätigt ist.</p>{{end}}
{{end}}</section>
<section><h2>Gerät eintragen</h2>
<p class="leise">Den öffentlichen Schlüssel zeigt die IdiotenCloud im Browser an, der den Tunnel benutzen soll.</p>
<form method="post" action="/geraet"><input type="hidden" name="kennung" value="{{.Kennung}}">
<label for="n">Name des Geräts</label><input id="n" name="name" maxlength="40" required>
<label for="o">Öffentlicher Schlüssel (64 Zeichen)</label><input id="o" name="oeffentlich" maxlength="64" pattern="[0-9a-fA-F]{64}" autocomplete="off" required>
<button>Eintragen</button></form></section>
{{else}}
<section><h2>Anmelden</h2>
<form method="post" action="/anmelden">
<label for="a">Tunnel-Benutzer</label><input id="a" name="name" autocomplete="username" required>
<label for="k">Kennwort</label><input id="k" name="kennwort" type="password" autocomplete="current-password" required>
<button>Anmelden</button></form></section>
<section><h2>Einladung einlösen</h2>
<p class="leise">Neues Kennwort mit mindestens 14 Zeichen – ein eigenes, nicht das AD-Kennwort.</p>
<form method="post" action="/einladung">
<label for="c">Einladungscode</label><input id="c" name="code" autocomplete="off" required>
<label for="k1">Neues Kennwort</label><input id="k1" name="kennwort" type="password" autocomplete="new-password" minlength="14" required>
<label for="k2">Kennwort wiederholen</label><input id="k2" name="kennwort2" type="password" autocomplete="new-password" minlength="14" required>
<button>Benutzer anlegen</button></form></section>
{{end}}
</main></body></html>`))

// Neu liefert die Anmelde-Seite als Handler.
func Neu(k Konfig) http.Handler {
	if k.Log == nil {
		k.Log = func(string, ...any) {}
	}
	s := &seite{k: k, sitzungen: map[string]*sitzung{}, fehler: map[string]*zaehler{}}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", s.start)
	mux.HandleFunc("POST /anmelden", s.anmelden)
	mux.HandleFunc("POST /einladung", s.einladung)
	mux.HandleFunc("POST /abmelden", s.mitSitzung(s.abmelden))
	mux.HandleFunc("POST /geraet", s.mitSitzung(s.geraetAnlegen))
	mux.HandleFunc("POST /geraet/entfernen", s.mitSitzung(s.geraetEntfernen))
	mux.HandleFunc("POST /totp/beginnen", s.mitSitzung(s.totpBeginnen))
	mux.HandleFunc("POST /totp/bestaetigen", s.mitSitzung(s.totpBestaetigen))
	mux.HandleFunc("POST /totp/verwerfen", s.mitSitzung(s.totpVerwerfen))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.erlaubt(r) {
			k.Log("innen abgelehnt: absender %s nicht erlaubt", r.RemoteAddr)
			http.Error(w, "nicht erlaubt", http.StatusForbidden)
			return
		}
		h := w.Header()
		// img-src data: nur fuer den QR-Code des Einmalcodes, den die Seite selbst als Bild einbettet
		h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Cache-Control", "no-store")
		r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
		mux.ServeHTTP(w, r)
	})
}

func (s *seite) erlaubt(r *http.Request) bool {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return false
	}
	a, err := netip.ParseAddr(host)
	if err != nil {
		return false
	}
	a = a.Unmap()
	for _, p := range s.k.Erlaubt {
		if p.Contains(a) {
			return true
		}
	}
	return false
}

// absender: Adresse des Menschen. Hinter Traefik steht sie als letzter Eintrag in X-Forwarded-For (den setzt der
// erlaubte Proxy selbst); ohne Proxy ist es die Gegenstelle der Verbindung.
func absender(r *http.Request) string {
	if x := r.Header.Get("X-Forwarded-For"); x != "" {
		t := strings.Split(x, ",")
		return strings.TrimSpace(t[len(t)-1])
	}
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	return host
}

func zufall() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

func (s *seite) sitzungVon(r *http.Request) *sitzung {
	c, err := r.Cookie(cookieName)
	if err != nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	si := s.sitzungen[c.Value]
	if si == nil || time.Since(si.zuletzt) > leerlauf {
		delete(s.sitzungen, c.Value)
		return nil
	}
	si.zuletzt = time.Now()
	return si
}

func (s *seite) mitSitzung(f func(http.ResponseWriter, *http.Request, *sitzung)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		si := s.sitzungVon(r)
		if si == nil || subtle.ConstantTimeCompare([]byte(r.PostFormValue("kennung")), []byte(si.kennung)) != 1 {
			http.Redirect(w, r, "/", http.StatusSeeOther)
			return
		}
		f(w, r, si)
	}
}

func zurueck(w http.ResponseWriter, r *http.Request, meldung string) {
	http.Redirect(w, r, "/?m="+meldung, http.StatusSeeOther)
}

func (s *seite) start(w http.ResponseWriter, r *http.Request) {
	d := struct {
		Meldung, Benutzer, Kennung, TorOeffentlich string
		Geraete                                    []ablage.Geraet
		TotpDa                                     bool
		TotpOffen                                  string       // vorgemerktes Geheimnis, in Vierergruppen
		TotpBild                                   template.URL // QR-Code dazu als data:-Bild
	}{Meldung: meldungen[r.URL.Query().Get("m")], TorOeffentlich: s.k.TorOeffentlich}
	if si := s.sitzungVon(r); si != nil {
		d.Benutzer, d.Kennung = si.benutzer, si.kennung
		d.Geraete, _ = s.k.Ablage.Geraete(si.benutzer)
		var offen string
		d.TotpDa, offen = s.k.Ablage.TotpStand(si.benutzer)
		if offen != "" {
			// otpauth-Adresse, wie Authenticator-Apps sie erwarten; der QR-Code entsteht hier und verlaesst die Seite nicht
			u := "otpauth://totp/" + url.PathEscape("Pförtner:"+si.benutzer) + "?secret=" + offen + "&issuer=" + url.QueryEscape("Pförtner") + "&algorithm=SHA1&digits=6&period=30"
			if c, err := qr.Encode(u, qr.M); err == nil {
				c.Scale = 4
				d.TotpBild = template.URL("data:image/png;base64," + base64.StdEncoding.EncodeToString(c.PNG()))
			}
			var g []string
			for i := 0; i < len(offen); i += 4 {
				g = append(g, offen[i:min(i+4, len(offen))])
			}
			d.TotpOffen = strings.Join(g, " ")
		}
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_ = vorlage.Execute(w, d)
}

// gesperrt / fehlversuch zaehlen je Name und je Absender; beides muss frei sein.
func (s *seite) gesperrt(schluessel ...string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, k := range schluessel {
		if z := s.fehler[k]; z != nil && z.fehler >= maxFehler && time.Now().Before(z.bis) {
			return true
		}
	}
	return false
}

func (s *seite) fehlversuch(schluessel ...string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.fehler) > 5000 {
		for k, z := range s.fehler {
			if time.Now().After(z.bis) {
				delete(s.fehler, k)
			}
		}
	}
	for _, k := range schluessel {
		z := s.fehler[k]
		if z == nil || time.Now().After(z.bis) {
			z = &zaehler{}
			s.fehler[k] = z
		}
		z.fehler++
		z.bis = time.Now().Add(sperrzeit)
	}
}

func (s *seite) anmelden(w http.ResponseWriter, r *http.Request) {
	name := strings.ToLower(strings.TrimSpace(r.PostFormValue("name")))
	von := absender(r)
	kn, kv := "n:"+name, "v:"+von
	if s.gesperrt(kn, kv) {
		s.k.Log("innen anmeldung gesperrt: %s von %s", name, von)
		zurueck(w, r, "gesperrt")
		return
	}
	if !s.k.Ablage.Pruefen(name, r.PostFormValue("kennwort")) {
		s.fehlversuch(kn, kv)
		s.k.Log("innen anmeldung abgelehnt: %s von %s", name, von)
		zurueck(w, r, "anmeldung")
		return
	}
	s.mu.Lock()
	delete(s.fehler, kn)
	if len(s.sitzungen) >= maxSitzungen {
		for k, si := range s.sitzungen {
			if time.Since(si.zuletzt) > leerlauf {
				delete(s.sitzungen, k)
			}
		}
	}
	marke := zufall()
	s.sitzungen[marke] = &sitzung{benutzer: name, kennung: zufall(), zuletzt: time.Now()}
	s.mu.Unlock()
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: marke, Path: "/", HttpOnly: true, Secure: s.k.Sicher, SameSite: http.SameSiteStrictMode})
	s.k.Log("innen angemeldet: %s von %s", name, von)
	http.Redirect(w, r, "/", http.StatusSeeOther)
}

func (s *seite) einladung(w http.ResponseWriter, r *http.Request) {
	von := "e:" + absender(r)
	if s.gesperrt(von) {
		zurueck(w, r, "gesperrt")
		return
	}
	if r.PostFormValue("kennwort") != r.PostFormValue("kennwort2") {
		zurueck(w, r, "ungleich")
		return
	}
	name, err := s.k.Ablage.Einloesen(r.PostFormValue("code"), r.PostFormValue("kennwort"))
	switch {
	case errors.Is(err, ablage.ErrKennwort):
		zurueck(w, r, "kennwort")
	case err != nil:
		s.fehlversuch(von)
		s.k.Log("innen einladung abgelehnt von %s", absender(r))
		zurueck(w, r, "einladung")
	default:
		s.k.Log("innen benutzer angelegt: %s", name)
		zurueck(w, r, "willkommen")
	}
}

func (s *seite) abmelden(w http.ResponseWriter, r *http.Request, _ *sitzung) {
	if c, err := r.Cookie(cookieName); err == nil {
		s.mu.Lock()
		delete(s.sitzungen, c.Value)
		s.mu.Unlock()
	}
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: "", Path: "/", MaxAge: -1, HttpOnly: true, Secure: s.k.Sicher, SameSite: http.SameSiteStrictMode})
	zurueck(w, r, "abgemeldet")
}

func (s *seite) geraetAnlegen(w http.ResponseWriter, r *http.Request, si *sitzung) {
	g, err := s.k.Ablage.GeraetAnlegen(si.benutzer, r.PostFormValue("name"), r.PostFormValue("oeffentlich"))
	switch {
	case errors.Is(err, ablage.ErrSchluessel):
		zurueck(w, r, "schluessel")
	case errors.Is(err, ablage.ErrDoppelt):
		zurueck(w, r, "doppelt")
	case errors.Is(err, ablage.ErrZuViele):
		zurueck(w, r, "zuviele")
	case errors.Is(err, ablage.ErrGeraetName):
		zurueck(w, r, "name")
	case err != nil:
		zurueck(w, r, "fehler")
	default:
		adr, _ := netip.ParseAddr(g.Adresse)
		if err := s.k.Tor.PeerSetzen(g.Oeffentlich, adr); err != nil {
			_, _ = s.k.Ablage.GeraetEntfernen(si.benutzer, g.ID)
			s.k.Log("innen geraet nicht eingetragen (%s): %v", si.benutzer, err)
			zurueck(w, r, "fehler")
			return
		}
		s.k.Log("innen geraet eingetragen: %s / %s -> %s", si.benutzer, g.Name, g.Adresse)
		zurueck(w, r, "eingetragen")
	}
}

func (s *seite) totpBeginnen(w http.ResponseWriter, r *http.Request, si *sitzung) {
	if _, err := s.k.Ablage.TotpBeginnen(si.benutzer); err != nil {
		zurueck(w, r, "fehler")
		return
	}
	s.k.Log("innen einmalcode: %s beginnt das einrichten", si.benutzer)
	http.Redirect(w, r, "/", http.StatusSeeOther)
}

func (s *seite) totpBestaetigen(w http.ResponseWriter, r *http.Request, si *sitzung) {
	if err := s.k.Ablage.TotpBestaetigen(si.benutzer, r.PostFormValue("code")); err != nil {
		zurueck(w, r, "code")
		return
	}
	s.k.Log("innen einmalcode: %s hat ihn eingerichtet", si.benutzer)
	zurueck(w, r, "codeda")
}

func (s *seite) totpVerwerfen(w http.ResponseWriter, r *http.Request, si *sitzung) {
	_ = s.k.Ablage.TotpVerwerfen(si.benutzer)
	zurueck(w, r, "codeweg")
}

func (s *seite) geraetEntfernen(w http.ResponseWriter, r *http.Request, si *sitzung) {
	g, err := s.k.Ablage.GeraetEntfernen(si.benutzer, r.PostFormValue("id"))
	if err != nil {
		zurueck(w, r, "fehler")
		return
	}
	if err := s.k.Tor.PeerEntfernen(g.Oeffentlich); err != nil {
		s.k.Log("innen geraet aus der ablage entfernt, peer noch aktiv (%s): %v", si.benutzer, err)
	}
	s.k.Log("innen geraet entfernt: %s / %s", si.benutzer, g.Name)
	zurueck(w, r, "entfernt")
}

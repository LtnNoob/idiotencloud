// Paket idp fragt den internen Identity Provider (Keycloak im LAN, nie oeffentlich). Der Pfoertner prueft Anmeldungen
// nicht mehr selbst: Er reicht Benutzer, Kennwort und Einmalcode an den Provider weiter und oeffnet nur, wenn der mit
// einem Token antwortet, dessen Unterschrift stimmt (Schluessel des Providers, im LAN geholt).
//
// Zwei Benutzerstaemme (Realms) beim selben Provider:
//
//	"tunnel"  der eigene Benutzer fuer den Tunnel - bewusst nicht das AD-Konto
//	"ad"      das AD-Konto, vom Provider im LAN gegen die Domaenencontroller geprueft, mit eigenem Einmalcode
//
// Beide verlangen Kennwort UND Einmalcode (der Ablauf "direct grant" des Realms laesst nichts anderes zu). Zugangsdaten
// werden nur weitergereicht, nie gespeichert oder protokolliert.
package idp

import (
	"context"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

var (
	ErrAnmeldung       = errors.New("Benutzer, Kennwort oder Einmalcode stimmt nicht")
	ErrNichtFertig     = errors.New("der Anmeldedienst nimmt das Konto so nicht an - meist ist es noch nicht fertig eingerichtet (Kennwort oder Einmalcode fehlt)")
	ErrNichtErreichbar = errors.New("der Anmeldedienst ist nicht erreichbar")
)

type Dienst struct {
	// Basis: Adresse des Providers, z. B. https://anmeldung.wolke.internal
	Basis string
	// Aussteller: was im Token als Aussteller stehen muss, ohne "/realms/<realm>"; leer = Basis
	Aussteller string
	// Realms: Art der Anmeldung ("tunnel", "ad") -> Name des Realms beim Provider
	Realms map[string]string
	// Client und sein Geheimnis: damit weist sich der Pfoertner beim Provider aus
	ClientID, ClientGeheimnis string
	HTTP                      *http.Client

	mu         sync.Mutex
	schluessel map[string]map[string]*rsa.PublicKey // Realm -> Schluessel-Kennung -> Schluessel
	geholt     map[string]time.Time
}

func (d *Dienst) http() *http.Client {
	if d.HTTP != nil {
		return d.HTTP
	}
	return &http.Client{Timeout: 10 * time.Second}
}

func (d *Dienst) aussteller(realm string) string {
	a := d.Aussteller
	if a == "" {
		a = d.Basis
	}
	return strings.TrimRight(a, "/") + "/realms/" + realm
}

// Pruefen meldet benutzer mit Kennwort und Einmalcode beim Realm der genannten Art an. Liefert den Benutzernamen, wie
// ihn der Provider im unterschriebenen Token nennt.
func (d *Dienst) Pruefen(ctx context.Context, art, benutzer, kennwort, code string) (string, error) {
	realm := d.Realms[art]
	if realm == "" {
		return "", fmt.Errorf("idp: keine Anmeldung der Art %q", art)
	}
	f := url.Values{
		"grant_type": {"password"}, "scope": {"openid"},
		"client_id": {d.ClientID}, "client_secret": {d.ClientGeheimnis},
		"username": {benutzer}, "password": {kennwort}, "totp": {code},
	}
	q, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(d.Basis, "/")+"/realms/"+realm+"/protocol/openid-connect/token", strings.NewReader(f.Encode()))
	if err != nil {
		return "", err
	}
	q.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	r, err := d.http().Do(q)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrNichtErreichbar, err)
	}
	defer r.Body.Close()
	roh, _ := io.ReadAll(io.LimitReader(r.Body, 64<<10))
	var a struct {
		Token        string `json:"access_token"`
		Fehler       string `json:"error"`
		Beschreibung string `json:"error_description"`
	}
	_ = json.Unmarshal(roh, &a)
	switch {
	case r.StatusCode == http.StatusOK && a.Token != "":
	case a.Fehler == "invalid_grant" && strings.Contains(strings.ToLower(a.Beschreibung), "not fully set up"):
		return "", ErrNichtFertig
	case r.StatusCode == http.StatusInternalServerError:
		// Keycloak 26 antwortet so, wenn der Einmalcode Pflicht ist und das Konto noch keinen hat (Ausnahme im Schritt
		// direct-grant-validate-otp, gemessen 08.12.2026). Zu bleibt es; gemeldet wird es als "nicht fertig eingerichtet".
		return "", ErrNichtFertig
	case r.StatusCode == http.StatusUnauthorized || r.StatusCode == http.StatusBadRequest || r.StatusCode == http.StatusForbidden:
		if a.Fehler == "invalid_client" || a.Fehler == "unauthorized_client" {
			return "", fmt.Errorf("%w: der Provider lehnt den Pfoertner selbst ab (%s)", ErrNichtErreichbar, a.Fehler)
		}
		return "", ErrAnmeldung
	default:
		return "", fmt.Errorf("%w: Antwort %d", ErrNichtErreichbar, r.StatusCode)
	}
	name, err := d.pruefeToken(ctx, realm, a.Token)
	if err != nil {
		return "", err
	}
	if !strings.EqualFold(name, benutzer) && !strings.EqualFold(name, strings.SplitN(benutzer, "@", 2)[0]) {
		return "", fmt.Errorf("%w: das Token gehoert einem anderen Benutzer", ErrAnmeldung)
	}
	return strings.ToLower(name), nil
}

func b64(s string) ([]byte, error) { return base64.RawURLEncoding.DecodeString(s) }

// pruefeToken prueft Unterschrift (RS256, Schluessel des Realms), Aussteller, Empfaenger und Ablauf.
func (d *Dienst) pruefeToken(ctx context.Context, realm, token string) (string, error) {
	t := strings.Split(token, ".")
	if len(t) != 3 {
		return "", fmt.Errorf("%w: Token unlesbar", ErrNichtErreichbar)
	}
	kopfRoh, err1 := b64(t[0])
	inhaltRoh, err2 := b64(t[1])
	sig, err3 := b64(t[2])
	if err1 != nil || err2 != nil || err3 != nil {
		return "", fmt.Errorf("%w: Token unlesbar", ErrNichtErreichbar)
	}
	var kopf struct{ Alg, Kid string }
	var inhalt struct {
		Iss  string  `json:"iss"`
		Azp  string  `json:"azp"`
		Exp  float64 `json:"exp"`
		Name string  `json:"preferred_username"`
	}
	if json.Unmarshal(kopfRoh, &kopf) != nil || json.Unmarshal(inhaltRoh, &inhalt) != nil || kopf.Alg != "RS256" {
		return "", fmt.Errorf("%w: Token unlesbar oder falsches Verfahren", ErrNichtErreichbar)
	}
	k, err := d.schluesselVon(ctx, realm, kopf.Kid)
	if err != nil {
		return "", err
	}
	h := sha256.Sum256([]byte(t[0] + "." + t[1]))
	if rsa.VerifyPKCS1v15(k, crypto.SHA256, h[:], sig) != nil {
		return "", fmt.Errorf("%w: Unterschrift des Tokens stimmt nicht", ErrAnmeldung)
	}
	if inhalt.Iss != d.aussteller(realm) || inhalt.Azp != d.ClientID || time.Now().After(time.Unix(int64(inhalt.Exp), 0)) || inhalt.Name == "" {
		return "", fmt.Errorf("%w: Token von falschem Aussteller, fuer einen anderen Empfaenger oder abgelaufen", ErrAnmeldung)
	}
	return inhalt.Name, nil
}

// schluesselVon liefert den oeffentlichen Schluessel des Realms; unbekannte Kennungen loesen (hoechstens einmal je
// Minute) ein neues Holen aus - so uebersteht der Pfoertner einen Schluesselwechsel des Providers.
func (d *Dienst) schluesselVon(ctx context.Context, realm, kid string) (*rsa.PublicKey, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if k := d.schluessel[realm][kid]; k != nil {
		return k, nil
	}
	if time.Since(d.geholt[realm]) < time.Minute {
		return nil, fmt.Errorf("%w: unbekannter Schluessel im Token", ErrAnmeldung)
	}
	q, _ := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(d.Basis, "/")+"/realms/"+realm+"/protocol/openid-connect/certs", nil)
	r, err := d.http().Do(q)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrNichtErreichbar, err)
	}
	defer r.Body.Close()
	var j struct {
		Keys []struct{ Kid, Kty, Use, N, E string } `json:"keys"`
	}
	if r.StatusCode != 200 || json.NewDecoder(io.LimitReader(r.Body, 256<<10)).Decode(&j) != nil {
		return nil, fmt.Errorf("%w: Schluessel des Providers nicht lesbar", ErrNichtErreichbar)
	}
	neu := map[string]*rsa.PublicKey{}
	for _, k := range j.Keys {
		if k.Kty != "RSA" || (k.Use != "" && k.Use != "sig") {
			continue
		}
		n, e1 := b64(k.N)
		e, e2 := b64(k.E)
		if e1 != nil || e2 != nil || len(e) > 4 {
			continue
		}
		ex := 0
		for _, b := range e {
			ex = ex<<8 | int(b)
		}
		neu[k.Kid] = &rsa.PublicKey{N: new(big.Int).SetBytes(n), E: ex}
	}
	if d.schluessel == nil {
		d.schluessel, d.geholt = map[string]map[string]*rsa.PublicKey{}, map[string]time.Time{}
	}
	d.schluessel[realm], d.geholt[realm] = neu, time.Now()
	if k := neu[kid]; k != nil {
		return k, nil
	}
	return nil, fmt.Errorf("%w: unbekannter Schluessel im Token", ErrAnmeldung)
}

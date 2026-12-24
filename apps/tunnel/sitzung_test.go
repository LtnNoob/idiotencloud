package tunnel_test

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"wolke.example/tunnel/ablage"
	"wolke.example/tunnel/idp"
)

// Der Einmalcode rechnet wie RFC 6238 (Pruefwerte aus dem Anhang B, SHA-1, auf sechs Stellen gekuerzt).
func TestEinmalcodeRechnung(t *testing.T) {
	geheim := "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" // "12345678901234567890"
	for sek, soll := range map[int64]string{59: "287082", 1111111109: "081804", 1234567890: "005924", 2000000000: "279037"} {
		ist, err := ablage.TotpCode(geheim, time.Unix(sek, 0))
		if err != nil || ist != soll {
			t.Errorf("zeit %d: code %q (%v), erwartet %q", sek, ist, err, soll)
		}
	}
}

// Der Pfoertner glaubt dem internen Identity Provider nur, was dessen Schluessel unterschrieben hat: richtiger
// Aussteller, fuer den Pfoertner ausgestellt, nicht abgelaufen, fuer genau den angefragten Benutzer.
func TestProviderTokenWirdGeprueft(t *testing.T) {
	echt, _ := rsa.GenerateKey(rand.Reader, 2048)
	fremd, _ := rsa.GenerateKey(rand.Reader, 2048)
	b := func(x []byte) string { return base64.RawURLEncoding.EncodeToString(x) }
	var basis string
	// was der nachgestellte Provider als Naechstes antwortet
	var antwort func(w http.ResponseWriter, benutzer string)
	token := func(k *rsa.PrivateKey, claims map[string]any) string {
		kopf, _ := json.Marshal(map[string]string{"alg": "RS256", "kid": "k1", "typ": "JWT"})
		inhalt, _ := json.Marshal(claims)
		teil := b(kopf) + "." + b(inhalt)
		h := sha256.Sum256([]byte(teil))
		sig, _ := rsa.SignPKCS1v15(rand.Reader, k, crypto.SHA256, h[:])
		return teil + "." + b(sig)
	}
	gut := func(name string) map[string]any {
		return map[string]any{"iss": basis + "/realms/tunnel", "azp": "pfoertner", "exp": time.Now().Add(time.Minute).Unix(), "preferred_username": name}
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/realms/tunnel/protocol/openid-connect/certs", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]string{{"kid": "k1", "kty": "RSA", "use": "sig",
			"n": b(echt.N.Bytes()), "e": b(big.NewInt(int64(echt.E)).Bytes())}}})
	})
	mux.HandleFunc("/realms/tunnel/protocol/openid-connect/token", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		if r.PostForm.Get("client_id") != "pfoertner" || r.PostForm.Get("client_secret") != "geheim" || r.PostForm.Get("grant_type") != "password" || r.PostForm.Get("totp") == "" {
			w.WriteHeader(401)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "invalid_client"})
			return
		}
		antwort(w, r.PostForm.Get("username"))
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	basis = srv.URL
	d := &idp.Dienst{Basis: basis, ClientID: "pfoertner", ClientGeheimnis: "geheim", Realms: map[string]string{"tunnel": "tunnel"}}
	ok := func(k *rsa.PrivateKey, claims func(string) map[string]any) {
		antwort = func(w http.ResponseWriter, benutzer string) {
			_ = json.NewEncoder(w).Encode(map[string]string{"access_token": token(k, claims(benutzer))})
		}
	}
	ctx := context.Background()

	ok(echt, gut)
	if name, err := d.Pruefen(ctx, "tunnel", "Alex", "kennwort", "123456"); err != nil || name != "alex" {
		t.Fatalf("gueltiges token: %q %v", name, err)
	}
	for was, f := range map[string]func(){
		"fremder schluessel": func() { ok(fremd, gut) },
		"falscher aussteller": func() {
			ok(echt, func(n string) map[string]any {
				c := gut(n)
				c["iss"] = "https://auth.wolke.example/realms/tunnel"
				return c
			})
		},
		"anderer empfaenger": func() {
			ok(echt, func(n string) map[string]any { c := gut(n); c["azp"] = "idiotencloud-web"; return c })
		},
		"abgelaufen": func() {
			ok(echt, func(n string) map[string]any { c := gut(n); c["exp"] = time.Now().Add(-time.Minute).Unix(); return c })
		},
		"anderer benutzer": func() { ok(echt, func(string) map[string]any { return gut("jemand-anders") }) },
		"abgelehnt (401)": func() {
			antwort = func(w http.ResponseWriter, _ string) {
				w.WriteHeader(401)
				_ = json.NewEncoder(w).Encode(map[string]string{"error": "invalid_grant", "error_description": "Invalid user credentials"})
			}
		},
	} {
		f()
		if name, err := d.Pruefen(ctx, "tunnel", "alex", "kennwort", "123456"); !errors.Is(err, idp.ErrAnmeldung) {
			t.Errorf("%s: angenommen oder falscher fehler: %q %v", was, name, err)
		}
	}
	antwort = func(w http.ResponseWriter, _ string) {
		w.WriteHeader(400)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "invalid_grant", "error_description": "Account is not fully set up"})
	}
	if _, err := d.Pruefen(ctx, "tunnel", "alex", "kennwort", "123456"); !errors.Is(err, idp.ErrNichtFertig) {
		t.Errorf("nicht fertig eingerichtetes konto: %v", err)
	}
	// Keycloak 26 bei Einmalcode-Pflicht und einem Konto ohne Einmalcode: Serverfehler 500
	antwort = func(w http.ResponseWriter, _ string) {
		w.WriteHeader(500)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "unknown_error", "error_description": "For more on this error consult the server log."})
	}
	if _, err := d.Pruefen(ctx, "tunnel", "alex", "kennwort", "123456"); !errors.Is(err, idp.ErrNichtFertig) {
		t.Errorf("konto ohne einmalcode (500): %v", err)
	}
	if _, err := d.Pruefen(ctx, "ad", "alex", "kennwort", "123456"); err == nil {
		t.Error("unbekannte art angenommen")
	}
	srv.Close()
	if _, err := d.Pruefen(ctx, "tunnel", "alex", "kennwort", "123456"); !errors.Is(err, idp.ErrNichtErreichbar) {
		t.Errorf("provider weg: %v", err)
	}
}

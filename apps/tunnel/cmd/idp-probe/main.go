// idp-probe stellt fuer Proben den internen Identity Provider nach (nur das, was der Pfoertner von ihm braucht):
// je Realm die Token-Adresse (Kennwort + Einmalcode, "direct grant") und die Schluessel-Adresse. NIE fuer echte Konten.
//
//	idp-probe -lausch 127.0.0.1:8443 -name 127.0.0.1 -cert /tmp/idp.crt -geheimnis <client-geheimnis> \
//	          -konto tunnel/alex:kennwort:TOTPGEHEIMNIS -konto ad/nordmanna:kennwort:TOTPGEHEIMNIS
//
// Spricht nur HTTPS mit einem Zertifikat, das es beim Start selbst ausstellt und nach -cert schreibt (der Pfoertner
// bekommt die Datei als "ca_datei"). Wie beim echten Provider gilt jeder Einmalcode nur einmal.
package main

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"flag"
	"log"
	"math/big"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"wolke.example/tunnel/ablage"
)

type konten []string

func (k *konten) String() string     { return strings.Join(*k, ",") }
func (k *konten) Set(s string) error { *k = append(*k, s); return nil }

func main() {
	lausch := flag.String("lausch", "127.0.0.1:8443", "Lauschadresse")
	name := flag.String("name", "127.0.0.1", "Name oder Adresse im Zertifikat")
	certAus := flag.String("cert", "", "Datei, in die das Zertifikat geschrieben wird")
	aussteller := flag.String("aussteller", "", "Aussteller im Token ohne /realms/<realm>; leer = https://<lausch>")
	client := flag.String("client", "pfoertner", "Client")
	geheimnis := flag.String("geheimnis", "", "Geheimnis des Clients")
	var ks konten
	flag.Var(&ks, "konto", "realm/benutzer:kennwort:totp-geheimnis (mehrfach)")
	flag.Parse()
	if *geheimnis == "" || *certAus == "" {
		log.Fatal("-geheimnis und -cert sind Pflicht")
	}
	type konto struct{ kennwort, totp string }
	alle := map[string]konto{}
	for _, k := range ks {
		t := strings.SplitN(k, ":", 3)
		if len(t) != 3 {
			log.Fatalf("konto %q: realm/benutzer:kennwort:totp-geheimnis", k)
		}
		alle[strings.ToLower(t[0])] = konto{t[1], t[2]}
	}
	if *aussteller == "" {
		*aussteller = "https://" + *lausch
	}

	// Zertifikat fuer TLS
	tk, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	vorlage := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: *name},
		NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(24 * time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, BasicConstraintsValid: true, IsCA: true}
	if ip := net.ParseIP(*name); ip != nil {
		vorlage.IPAddresses = []net.IP{ip}
	} else {
		vorlage.DNSNames = []string{*name}
	}
	der, err := x509.CreateCertificate(rand.Reader, vorlage, vorlage, &tk.PublicKey, tk)
	if err != nil {
		log.Fatal(err)
	}
	if err := os.WriteFile(*certAus, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o644); err != nil {
		log.Fatal(err)
	}

	// Schluessel fuer die Tokens
	sk, _ := rsa.GenerateKey(rand.Reader, 2048)
	b := func(x []byte) string { return base64.RawURLEncoding.EncodeToString(x) }
	var mu sync.Mutex
	benutzt := map[string]bool{}
	fehler := func(w http.ResponseWriter, status int, f, text string) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": f, "error_description": text})
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/realms/", func(w http.ResponseWriter, r *http.Request) {
		teile := strings.SplitN(strings.TrimPrefix(r.URL.Path, "/realms/"), "/", 2)
		if len(teile) != 2 {
			http.NotFound(w, r)
			return
		}
		realm := teile[0]
		switch teile[1] {
		case "protocol/openid-connect/certs":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]string{{"kid": "probe", "kty": "RSA", "use": "sig", "alg": "RS256",
				"n": b(sk.N.Bytes()), "e": b(big.NewInt(int64(sk.E)).Bytes())}}})
		case "protocol/openid-connect/token":
			_ = r.ParseForm()
			f := r.PostForm
			if r.Method != http.MethodPost || f.Get("client_id") != *client || f.Get("client_secret") != *geheimnis {
				fehler(w, 401, "invalid_client", "Invalid client or Invalid client credentials")
				return
			}
			wer := strings.ToLower(realm + "/" + f.Get("username"))
			k, da := alle[wer]
			soll, _ := ablage.TotpCode(k.totp, time.Now())
			mu.Lock()
			schon := benutzt[wer+"/"+f.Get("totp")]
			gut := da && f.Get("grant_type") == "password" && f.Get("password") == k.kennwort && f.Get("totp") == soll && !schon
			if gut {
				benutzt[wer+"/"+soll] = true
			}
			mu.Unlock()
			log.Printf("idp-probe: anmeldung %s: %v", wer, gut)
			if !gut {
				fehler(w, 401, "invalid_grant", "Invalid user credentials")
				return
			}
			kopf, _ := json.Marshal(map[string]string{"alg": "RS256", "kid": "probe", "typ": "JWT"})
			inhalt, _ := json.Marshal(map[string]any{"iss": *aussteller + "/realms/" + realm, "azp": *client,
				"exp": time.Now().Add(time.Minute).Unix(), "preferred_username": strings.ToLower(f.Get("username"))})
			teil := b(kopf) + "." + b(inhalt)
			h := sha256.Sum256([]byte(teil))
			sig, _ := rsa.SignPKCS1v15(rand.Reader, sk, crypto.SHA256, h[:])
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]string{"access_token": teil + "." + b(sig), "token_type": "Bearer"})
		default:
			http.NotFound(w, r)
		}
	})
	srv := &http.Server{Addr: *lausch, Handler: mux, ReadHeaderTimeout: 10 * time.Second,
		TLSConfig: &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: tk}}, MinVersion: tls.VersionTLS12}}
	log.Printf("idp-probe: lauscht auf https://%s, aussteller %s, %d konto/konten", *lausch, *aussteller, len(alle))
	log.Fatal(srv.ListenAndServeTLS("", ""))
}

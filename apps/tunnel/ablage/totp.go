package ablage

// Einmalcode (TOTP nach RFC 6238: HMAC-SHA1, 6 Stellen, 30 Sekunden) als zweiter Faktor des Tunnel-Benutzers.
// Eingerichtet wird er nur an der Anmelde-Seite von innen; geprueft wird er bei jeder Anmeldung im Tunnel.
// Das Geheimnis muss im Klartext in der Ablage liegen (sonst laesst sich kein Code nachrechnen) - die Datei gehoert nur
// dem Konto des Pfoertners. Ein Code gilt genau einmal: der letzte benutzte Zeitschritt wird festgehalten.

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/subtle"
	"encoding/base32"
	"encoding/binary"
	"fmt"
	"strings"
	"time"
)

const totpSchritt = 30 // Sekunden

var b32 = base32.StdEncoding.WithPadding(base32.NoPadding)

func totpCode(geheim []byte, schritt int64) string {
	var z [8]byte
	binary.BigEndian.PutUint64(z[:], uint64(schritt))
	m := hmac.New(sha1.New, geheim)
	m.Write(z[:])
	h := m.Sum(nil)
	o := h[len(h)-1] & 0x0f
	w := (uint32(h[o])&0x7f)<<24 | uint32(h[o+1])<<16 | uint32(h[o+2])<<8 | uint32(h[o+3])
	return fmt.Sprintf("%06d", w%1000000)
}

// TotpCode rechnet den Code zu einem Geheimnis (Base32) und einem Zeitpunkt aus (fuer Proben und Tests).
func TotpCode(geheim string, t time.Time) (string, error) {
	g, err := b32.DecodeString(strings.ToUpper(strings.ReplaceAll(geheim, " ", "")))
	if err != nil || len(g) < 10 {
		return "", ErrCode
	}
	return totpCode(g, t.Unix()/totpSchritt), nil
}

// totpTreffer sucht den Zeitschritt, zu dem der Code passt: jetzt, einen frueher oder einen spaeter (Uhren gehen nie
// ganz gleich). Liefert 0, wenn keiner passt oder der Schritt nicht nach "nach" liegt (Code schon benutzt).
func totpTreffer(geheim, code string, nach int64, jetzt time.Time) int64 {
	g, err := b32.DecodeString(geheim)
	code = strings.ReplaceAll(strings.TrimSpace(code), " ", "")
	if err != nil || len(code) != 6 {
		return 0
	}
	var treffer int64
	for _, s := range []int64{jetzt.Unix()/totpSchritt - 1, jetzt.Unix() / totpSchritt, jetzt.Unix()/totpSchritt + 1} {
		if subtle.ConstantTimeCompare([]byte(totpCode(g, s)), []byte(code)) == 1 && s > nach {
			treffer = s
		}
	}
	return treffer
}

// TotpBeginnen erzeugt ein neues Geheimnis fuer den Benutzer und merkt es als "noch nicht bestaetigt" vor. Ein schon
// gueltiges bleibt bis zur Bestaetigung in Kraft.
func (a *Ablage) TotpBeginnen(name string) (string, error) {
	roh := make([]byte, 20)
	if _, err := rand.Read(roh); err != nil {
		return "", err
	}
	geheim := b32.EncodeToString(roh)
	err := a.mit(func(z *zustand) (bool, error) {
		for i := range z.Benutzer {
			if z.Benutzer[i].Name == name {
				z.Benutzer[i].TotpNeu = geheim
				return true, nil
			}
		}
		return false, ErrUnbekannt
	})
	return geheim, err
}

// TotpStand liefert, ob ein Einmalcode gilt, und das vorgemerkte, noch nicht bestaetigte Geheimnis ("" = keins).
func (a *Ablage) TotpStand(name string) (eingerichtet bool, offen string) {
	_ = a.mit(func(z *zustand) (bool, error) {
		for _, b := range z.Benutzer {
			if b.Name == name {
				eingerichtet, offen = b.Totp != "", b.TotpNeu
			}
		}
		return false, nil
	})
	return
}

// TotpBestaetigen macht das vorgemerkte Geheimnis gueltig, wenn der Code dazu passt (die App ist also eingerichtet).
func (a *Ablage) TotpBestaetigen(name, code string) error {
	return a.mit(func(z *zustand) (bool, error) {
		for i := range z.Benutzer {
			b := &z.Benutzer[i]
			if b.Name != name {
				continue
			}
			if b.TotpNeu == "" {
				return false, ErrCode
			}
			s := totpTreffer(b.TotpNeu, code, 0, time.Now())
			if s == 0 {
				return false, ErrCode
			}
			b.Totp, b.TotpNeu, b.TotpSchritt = b.TotpNeu, "", s
			return true, nil
		}
		return false, ErrUnbekannt
	})
}

// TotpVerwerfen nimmt ein vorgemerktes, noch nicht bestaetigtes Geheimnis wieder weg.
func (a *Ablage) TotpVerwerfen(name string) error {
	return a.mit(func(z *zustand) (bool, error) {
		for i := range z.Benutzer {
			if z.Benutzer[i].Name == name {
				z.Benutzer[i].TotpNeu = ""
				return true, nil
			}
		}
		return false, ErrUnbekannt
	})
}

// SitzungPruefen ist die Anmeldung im Tunnel: Kennwort UND Einmalcode des Benutzers. Ohne eingerichteten Einmalcode gibt
// es keine Anmeldung (ErrKeinCode). Ein Code wird nur einmal angenommen.
func (a *Ablage) SitzungPruefen(name, kennwort, code string) error {
	hash := ""
	_ = a.mit(func(z *zustand) (bool, error) {
		for _, b := range z.Benutzer {
			if b.Name == name {
				hash = b.Hash
			}
		}
		return false, nil
	})
	if hash == "" {
		hashen(kennwort, make([]byte, 16))
		return ErrAnmeldung
	}
	if !passt(hash, kennwort) {
		return ErrAnmeldung
	}
	return a.mit(func(z *zustand) (bool, error) {
		for i := range z.Benutzer {
			b := &z.Benutzer[i]
			if b.Name != name {
				continue
			}
			if b.Totp == "" {
				return false, ErrKeinCode
			}
			s := totpTreffer(b.Totp, code, b.TotpSchritt, time.Now())
			if s == 0 {
				return false, ErrAnmeldung
			}
			b.TotpSchritt = s
			return true, nil
		}
		return false, ErrAnmeldung
	})
}

// GeraetVonAdresse findet das Geraet zu einer Adresse im Tunnel (so weiss der Pfoertner, wer eine Verbindung aufbaut).
func (a *Ablage) GeraetVonAdresse(adresse string) (Geraet, bool) {
	alle, _ := a.AlleGeraete()
	for _, g := range alle {
		if g.Adresse == adresse {
			return g, true
		}
	}
	return Geraet{}, false
}

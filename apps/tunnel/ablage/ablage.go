// Paket ablage haelt fest, wer den Tunnel benutzen darf: Tunnel-Benutzer (eigener Name, eigenes Kennwort - bewusst
// nicht das AD-Konto), ihre Geraete (je Browser ein WireGuard-Schluessel) und offene Einladungen.
//
// Alles liegt in einer JSON-Datei, die nur dem Konto des Pfoertners gehoert. Jeder Zugriff sperrt die Datei, liest sie
// neu und schreibt sie am Stueck; so koennen der laufende Dienst und das Kommando "einladen" nebeneinander arbeiten.
// Kennwoerter liegen nur als Argon2id-Hash vor, Einladungscodes nur als SHA-256.
package ablage

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"regexp"
	"strings"
	"syscall"
	"time"

	"golang.org/x/crypto/argon2"

	"wolke.example/tunnel/schluessel"
)

const (
	MaxGeraeteJeBenutzer = 5
	MinKennwort          = 14
)

var (
	ErrEinladung   = errors.New("Einladung unbekannt, abgelaufen oder schon benutzt")
	ErrKennwort    = fmt.Errorf("Kennwort: mindestens %d Zeichen, und der Benutzername darf nicht darin vorkommen", MinKennwort)
	ErrName        = errors.New("Benutzername: 3 bis 32 Zeichen, Kleinbuchstaben, Ziffern, Punkt, Strich; beginnt mit einem Buchstaben")
	ErrVorhanden   = errors.New("Benutzer gibt es schon")
	ErrSchluessel  = errors.New("Schluessel: 64 Hex-Zeichen erwartet")
	ErrDoppelt     = errors.New("dieser Schluessel ist schon eingetragen")
	ErrZuViele     = fmt.Errorf("hoechstens %d Geraete je Benutzer", MaxGeraeteJeBenutzer)
	ErrGeraetName  = errors.New("Geraetename: 1 bis 40 Zeichen")
	ErrUnbekannt   = errors.New("unbekannt")
	ErrCode        = errors.New("Einmalcode stimmt nicht")
	ErrKeinCode    = errors.New("fuer diesen Benutzer ist kein Einmalcode eingerichtet")
	ErrAnmeldung   = errors.New("Kennwort oder Einmalcode stimmt nicht")
	nameMuster     = regexp.MustCompile(`^[a-z][a-z0-9._-]{2,31}$`)
	schluesselMust = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

type Benutzer struct {
	Name     string    `json:"name"`
	Hash     string    `json:"hash"`
	Angelegt time.Time `json:"angelegt"`
	// Einmalcode (TOTP, RFC 6238): Totp = gueltiges Geheimnis (Base32), TotpNeu = noch nicht bestaetigtes,
	// TotpSchritt = letzter benutzter Zeitschritt (ein Code gilt genau einmal)
	Totp        string `json:"totp,omitempty"`
	TotpNeu     string `json:"totp_neu,omitempty"`
	TotpSchritt int64  `json:"totp_schritt,omitempty"`
}

type Geraet struct {
	ID          string    `json:"id"`
	Benutzer    string    `json:"benutzer"`
	Name        string    `json:"name"`
	Oeffentlich string    `json:"oeffentlich"`
	Adresse     string    `json:"adresse"`
	Angelegt    time.Time `json:"angelegt"`
}

type einladung struct {
	Hash     string    `json:"hash"`
	Benutzer string    `json:"benutzer"`
	Bis      time.Time `json:"bis"`
}

type zustand struct {
	Benutzer    []Benutzer  `json:"benutzer"`
	Geraete     []Geraet    `json:"geraete"`
	Einladungen []einladung `json:"einladungen"`
}

type Ablage struct{ pfad string }

func Neu(pfad string) *Ablage { return &Ablage{pfad: pfad} }

// mit sperrt die Datei, liest den Stand, ruft f und schreibt den Stand zurueck, wenn f true liefert.
func (a *Ablage) mit(f func(z *zustand) (bool, error)) error {
	sperre, err := os.OpenFile(a.pfad+".sperre", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	defer sperre.Close()
	if err := syscall.Flock(int(sperre.Fd()), syscall.LOCK_EX); err != nil {
		return err
	}
	defer syscall.Flock(int(sperre.Fd()), syscall.LOCK_UN)
	var z zustand
	b, err := os.ReadFile(a.pfad)
	if err == nil {
		if err := json.Unmarshal(b, &z); err != nil {
			return fmt.Errorf("%s: %w", a.pfad, err)
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	schreiben, err := f(&z)
	if err != nil || !schreiben {
		return err
	}
	neu, err := json.MarshalIndent(&z, "", " ")
	if err != nil {
		return err
	}
	tmp := a.pfad + ".neu"
	if err := os.WriteFile(tmp, neu, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, a.pfad)
}

// ---------------------------------------------------------------- Kennwort

func hashen(kennwort string, salz []byte) []byte {
	return argon2.IDKey([]byte(kennwort), salz, 3, 64*1024, 1, 32)
}

func neuerHash(kennwort string) (string, error) {
	salz := make([]byte, 16)
	if _, err := rand.Read(salz); err != nil {
		return "", err
	}
	return "argon2id$" + base64.RawStdEncoding.EncodeToString(salz) + "$" + base64.RawStdEncoding.EncodeToString(hashen(kennwort, salz)), nil
}

func passt(hash, kennwort string) bool {
	t := strings.Split(hash, "$")
	if len(t) != 3 || t[0] != "argon2id" {
		return false
	}
	salz, err1 := base64.RawStdEncoding.DecodeString(t[1])
	soll, err2 := base64.RawStdEncoding.DecodeString(t[2])
	if err1 != nil || err2 != nil {
		return false
	}
	return subtle.ConstantTimeCompare(hashen(kennwort, salz), soll) == 1
}

func kennwortOk(name, kennwort string) bool {
	return len([]rune(kennwort)) >= MinKennwort && len(kennwort) <= 200 && !strings.Contains(strings.ToLower(kennwort), strings.ToLower(name))
}

// ---------------------------------------------------------------- Einladungen

const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ" // Crockford, ohne I L O U

func codeNormal(c string) string {
	c = strings.ToUpper(strings.NewReplacer(" ", "", "-", "").Replace(c))
	return strings.NewReplacer("I", "1", "L", "1", "O", "0").Replace(c)
}

func codeHash(c string) string {
	s := sha256.Sum256([]byte(codeNormal(c)))
	return hex.EncodeToString(s[:])
}

// Einladen legt eine Einladung fuer einen neuen Tunnel-Benutzer an und liefert den Einmal-Code (Anzeige XXXXX-XXXXX).
// Eine aeltere Einladung fuer denselben Namen wird ersetzt.
func (a *Ablage) Einladen(name string, dauer time.Duration) (string, error) {
	if !nameMuster.MatchString(name) {
		return "", ErrName
	}
	roh := make([]byte, 10)
	if _, err := rand.Read(roh); err != nil {
		return "", err
	}
	code := make([]byte, 10)
	for i, b := range roh {
		code[i] = alphabet[int(b)%len(alphabet)]
	}
	err := a.mit(func(z *zustand) (bool, error) {
		for _, b := range z.Benutzer {
			if b.Name == name {
				return false, ErrVorhanden
			}
		}
		bleiben := z.Einladungen[:0]
		for _, e := range z.Einladungen {
			if e.Benutzer != name && e.Bis.After(time.Now()) {
				bleiben = append(bleiben, e)
			}
		}
		z.Einladungen = append(bleiben, einladung{Hash: codeHash(string(code)), Benutzer: name, Bis: time.Now().Add(dauer)})
		return true, nil
	})
	if err != nil {
		return "", err
	}
	return string(code[:5]) + "-" + string(code[5:]), nil
}

// Einloesen macht aus einer Einladung einen Benutzer mit dem gewaehlten Kennwort. Die Einladung gilt genau einmal.
func (a *Ablage) Einloesen(code, kennwort string) (string, error) {
	var name string
	h := codeHash(code)
	err := a.mit(func(z *zustand) (bool, error) {
		treffer := -1
		for i, e := range z.Einladungen {
			if subtle.ConstantTimeCompare([]byte(e.Hash), []byte(h)) == 1 && e.Bis.After(time.Now()) {
				treffer = i
			}
		}
		if treffer < 0 {
			return false, ErrEinladung
		}
		name = z.Einladungen[treffer].Benutzer
		if !kennwortOk(name, kennwort) {
			return false, ErrKennwort
		}
		hash, err := neuerHash(kennwort)
		if err != nil {
			return false, err
		}
		z.Einladungen = append(z.Einladungen[:treffer], z.Einladungen[treffer+1:]...)
		z.Benutzer = append(z.Benutzer, Benutzer{Name: name, Hash: hash, Angelegt: time.Now()})
		return true, nil
	})
	return name, err
}

// Pruefen vergleicht Name und Kennwort. Auch bei unbekanntem Namen wird gerechnet, damit die Antwortzeit nichts verraet.
func (a *Ablage) Pruefen(name, kennwort string) bool {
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
		return false
	}
	return passt(hash, kennwort)
}

// ---------------------------------------------------------------- Geraete

// AlleGeraete liefert alle eingetragenen Geraete (beim Start traegt der Pfoertner sie als Peers ein).
func (a *Ablage) AlleGeraete() ([]Geraet, error) {
	var g []Geraet
	err := a.mit(func(z *zustand) (bool, error) { g = append(g, z.Geraete...); return false, nil })
	return g, err
}

func (a *Ablage) Geraete(benutzer string) ([]Geraet, error) {
	alle, err := a.AlleGeraete()
	var g []Geraet
	for _, x := range alle {
		if x.Benutzer == benutzer {
			g = append(g, x)
		}
	}
	return g, err
}

// GeraetAnlegen traegt einen oeffentlichen Schluessel fuer einen Benutzer ein und vergibt die Tunnel-Adresse.
func (a *Ablage) GeraetAnlegen(benutzer, name, oeffentlich string) (Geraet, error) {
	name = strings.TrimSpace(name)
	oeffentlich = strings.ToLower(strings.TrimSpace(oeffentlich))
	if l := len([]rune(name)); l < 1 || l > 40 {
		return Geraet{}, ErrGeraetName
	}
	if !schluesselMust.MatchString(oeffentlich) {
		return Geraet{}, ErrSchluessel
	}
	var g Geraet
	err := a.mit(func(z *zustand) (bool, error) {
		eigene := 0
		for _, x := range z.Geraete {
			if x.Oeffentlich == oeffentlich {
				return false, ErrDoppelt
			}
			if x.Benutzer == benutzer {
				eigene++
			}
		}
		if eigene >= MaxGeraeteJeBenutzer {
			return false, ErrZuViele
		}
		// Die Adresse im Tunnel folgt aus dem Schluessel (schluessel.Adresse); der Browser rechnet dieselbe aus.
		a, err := schluessel.Adresse(oeffentlich)
		if err != nil {
			return false, ErrSchluessel
		}
		adr := a.String()
		id := make([]byte, 8)
		if _, err := rand.Read(id); err != nil {
			return false, err
		}
		g = Geraet{ID: hex.EncodeToString(id), Benutzer: benutzer, Name: name, Oeffentlich: oeffentlich, Adresse: adr, Angelegt: time.Now()}
		z.Geraete = append(z.Geraete, g)
		return true, nil
	})
	return g, err
}

// GeraetEntfernen loescht ein eigenes Geraet und liefert es zurueck (damit der Peer entfernt werden kann).
func (a *Ablage) GeraetEntfernen(benutzer, id string) (Geraet, error) {
	var g Geraet
	err := a.mit(func(z *zustand) (bool, error) {
		for i, x := range z.Geraete {
			if x.ID == id && x.Benutzer == benutzer {
				g = x
				z.Geraete = append(z.Geraete[:i], z.Geraete[i+1:]...)
				return true, nil
			}
		}
		return false, ErrUnbekannt
	})
	return g, err
}

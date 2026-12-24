// Paket bildschirm reicht den Bildschirm eines Rechners im LAN in den Tunnel. Es ist der einzige Weg vom Tunnel ins LAN,
// und er fuehrt nur zu den Zielen, die in der Konfiguration des Pfoertners stehen - der Client waehlt einen Namen, nie
// eine Adresse.
//
// Ablauf auf einer Verbindung im Tunnel (TCP-Port Port):
//
//	Client -> eine Zeile JSON (Anfrage), dann das Guacamole-Protokoll in beide Richtungen
//	Pfoertner -> guacd (lokal): Handshake mit den Werten des Ziels, danach wird nur noch durchgereicht
//
// Fehler vor dem Durchreichen kommen beim Client als Guacamole-Anweisung "error" an, damit er sie wie jeden anderen
// Fehler der Sitzung behandeln kann. Zugangsdaten des Ziels (Benutzer, Kennwort) kommen mit der Anfrage, werden nur an
// guacd weitergegeben und nirgends gespeichert oder protokolliert.
package bildschirm

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// Port ist der TCP-Port des Bildschirm-Dienstes im Tunnel.
const Port = 3390

// NichtAngemeldet ist der Fehlercode (Guacamole: Sitzung abgelaufen), wenn das Geraet nicht am Pfoertner angemeldet ist.
const NichtAngemeldet = 0x020A

// Ziel ist ein Rechner im LAN, dessen Bildschirm gezeigt werden darf.
type Ziel struct {
	Name      string            `json:"name"`      // so waehlt ihn der Client
	Titel     string            `json:"titel"`     // Anzeige
	Protokoll string            `json:"protokoll"` // "rdp" (Vorgabe)
	Host      string            `json:"host"`
	Port      int               `json:"port"`
	Parameter map[string]string `json:"parameter"` // weitere guacd-Parameter, z. B. "security", "ignore-cert"
	// Anmeldung: wo sich die Person am Rechner anmeldet.
	//   "vorab" (Vorgabe)  Benutzer und Kennwort kommen mit der Anfrage und gehen vor dem ersten Bild an den Rechner (NLA)
	//   "bildschirm"       es gehen KEINE Zugangsdaten mit - auch nicht, wenn der Client welche schickt. Der Rechner zeigt
	//                      seinen eigenen Anmeldebildschirm, getippt wird dort (der Rechner darf dafuer kein NLA verlangen).
	Anmeldung string `json:"anmeldung"`
}

const (
	AnmeldungVorab      = "vorab"
	AnmeldungBildschirm = "bildschirm"
)

// Anfrage ist die erste Zeile des Clients.
type Anfrage struct {
	Ziel     string `json:"ziel"`
	Benutzer string `json:"benutzer"`
	Kennwort string `json:"kennwort"`
	Domaene  string `json:"domaene"`
	Breite   int    `json:"breite"`
	Hoehe    int    `json:"hoehe"`
	DPI      int    `json:"dpi"`
}

type Dienst struct {
	Guacd string                       // Adresse von guacd, z. B. 127.0.0.1:4822
	Ziele map[string]Ziel              // nach Name
	Log   func(string, ...any)         // ohne Zugangsdaten
	Wer   func(absender string) string // optional: Absender-Adresse im Tunnel -> "benutzer/geraet" fuers Protokoll
	// Erlaubt, optional: Darf dieser Absender (Adresse:Port im Tunnel) ueberhaupt einen Bildschirm oeffnen? Hier haengt
	// die Anmeldung im Tunnel (Paket freigabe). nil = jedes Geraet, das im Tunnel ist.
	Erlaubt func(absender string) bool
}

// Neu prueft die Ziele und baut den Dienst.
func Neu(guacd string, ziele []Ziel, log func(string, ...any)) (*Dienst, error) {
	if guacd == "" {
		return nil, errors.New("bildschirm: guacd-Adresse fehlt")
	}
	d := &Dienst{Guacd: guacd, Ziele: map[string]Ziel{}, Log: log}
	if d.Log == nil {
		d.Log = func(string, ...any) {}
	}
	for _, z := range ziele {
		if z.Protokoll == "" {
			z.Protokoll = "rdp"
		}
		if z.Name == "" || z.Host == "" || z.Port < 1 || z.Port > 65535 || z.Protokoll != "rdp" {
			return nil, fmt.Errorf("bildschirm: ziel %q unvollstaendig (name, host, port; protokoll nur rdp)", z.Name)
		}
		if z.Titel == "" {
			z.Titel = z.Name
		}
		if z.Anmeldung == "" {
			z.Anmeldung = AnmeldungVorab
		}
		if z.Anmeldung != AnmeldungVorab && z.Anmeldung != AnmeldungBildschirm {
			return nil, fmt.Errorf("bildschirm: ziel %q: anmeldung %q gibt es nicht (vorab, bildschirm)", z.Name, z.Anmeldung)
		}
		if _, da := d.Ziele[z.Name]; da {
			return nil, fmt.Errorf("bildschirm: ziel %q doppelt", z.Name)
		}
		d.Ziele[z.Name] = z
	}
	return d, nil
}

// Liste liefert Name und Titel der Ziele (ohne Adressen), sortiert - fuer die Auswahl im Client.
func (d *Dienst) Liste() []map[string]string {
	var l []map[string]string
	for _, z := range d.Ziele {
		l = append(l, map[string]string{"name": z.Name, "titel": z.Titel, "anmeldung": z.Anmeldung})
	}
	sort.Slice(l, func(i, j int) bool { return l[i]["name"] < l[j]["name"] })
	return l
}

// Anweisung baut eine Guacamole-Anweisung: Laenge.Wert, durch Komma getrennt, Strichpunkt am Ende. Die Laenge zaehlt
// Zeichen (Codepunkte), nicht Bytes.
func Anweisung(teile ...string) string {
	var sb strings.Builder
	for i, t := range teile {
		if i > 0 {
			sb.WriteByte(',')
		}
		sb.WriteString(strconv.Itoa(utf8.RuneCountInString(t)))
		sb.WriteByte('.')
		sb.WriteString(t)
	}
	sb.WriteByte(';')
	return sb.String()
}

// Lesen liest genau eine Anweisung. Begrenzt auf 512 Teile und 64 kB je Teil - es wird nur fuer den Handshake benutzt.
func Lesen(r *bufio.Reader) ([]string, error) {
	var teile []string
	for {
		n := 0
		z := 0
		for {
			b, err := r.ReadByte()
			if err != nil {
				return nil, err
			}
			if b == '.' {
				break
			}
			if b < '0' || b > '9' || z > 6 {
				return nil, errors.New("guacamole: Laenge erwartet")
			}
			n = n*10 + int(b-'0')
			z++
		}
		if z == 0 || n > 64<<10 {
			return nil, errors.New("guacamole: Laenge fehlt oder zu gross")
		}
		var sb strings.Builder
		for i := 0; i < n; i++ {
			c, _, err := r.ReadRune()
			if err != nil {
				return nil, err
			}
			sb.WriteRune(c)
		}
		teile = append(teile, sb.String())
		b, err := r.ReadByte()
		if err != nil {
			return nil, err
		}
		if b == ';' {
			return teile, nil
		}
		if b != ',' || len(teile) >= 512 {
			return nil, errors.New("guacamole: Trenner erwartet")
		}
	}
}

func fehler(c net.Conn, text string, code int) {
	_ = c.SetWriteDeadline(time.Now().Add(5 * time.Second))
	_, _ = io.WriteString(c, Anweisung("error", text, strconv.Itoa(code)))
}

func grenze(w, min, max, vorgabe int) int {
	if w == 0 {
		return vorgabe
	}
	if w < min {
		return min
	}
	if w > max {
		return max
	}
	return w
}

// Bedienen fuehrt eine Verbindung aus dem Tunnel bis zu ihrem Ende. Schliesst c.
func (d *Dienst) Bedienen(c net.Conn) {
	defer c.Close()
	wer := c.RemoteAddr().String()
	if d.Wer != nil {
		if w := d.Wer(wer); w != "" {
			wer = w + " (" + wer + ")"
		}
	}
	if d.Erlaubt != nil && !d.Erlaubt(c.RemoteAddr().String()) {
		d.Log("bildschirm: %s abgelehnt, nicht am pfoertner angemeldet", wer)
		fehler(c, "Erst am Pfoertner anmelden", NichtAngemeldet)
		return
	}
	_ = c.SetReadDeadline(time.Now().Add(15 * time.Second))
	br := bufio.NewReaderSize(c, 16<<10)
	zeile, err := br.ReadSlice('\n')
	if err != nil {
		d.Log("bildschirm: %s: keine gueltige Anfrage (%v)", wer, err)
		fehler(c, "Anfrage fehlt", 0x0300)
		return
	}
	var a Anfrage
	if err := json.Unmarshal(zeile, &a); err != nil {
		d.Log("bildschirm: %s: Anfrage nicht lesbar", wer)
		fehler(c, "Anfrage nicht lesbar", 0x0300)
		return
	}
	z, ok := d.Ziele[a.Ziel]
	if !ok {
		d.Log("bildschirm: %s: unbekanntes Ziel %q abgelehnt", wer, a.Ziel)
		fehler(c, "Dieses Ziel gibt es nicht", 0x0303)
		return
	}
	breite, hoehe, dpi := grenze(a.Breite, 640, 3840, 1280), grenze(a.Hoehe, 480, 2160, 800), grenze(a.DPI, 72, 288, 96)
	g, err := net.DialTimeout("tcp", d.Guacd, 5*time.Second)
	if err != nil {
		d.Log("bildschirm: %s: guacd nicht erreichbar: %v", wer, err)
		fehler(c, "Der Bildschirm-Dienst laeuft nicht", 0x0200)
		return
	}
	defer g.Close()
	_ = g.SetDeadline(time.Now().Add(20 * time.Second))
	gr := bufio.NewReaderSize(g, 16<<10)
	if _, err := io.WriteString(g, Anweisung("select", z.Protokoll)); err != nil {
		fehler(c, "Der Bildschirm-Dienst antwortet nicht", 0x0200)
		return
	}
	args, err := Lesen(gr)
	if err != nil || len(args) < 1 || args[0] != "args" {
		d.Log("bildschirm: %s: guacd-Handshake fehlgeschlagen (%v)", wer, err)
		fehler(c, "Der Bildschirm-Dienst antwortet nicht wie erwartet", 0x0200)
		return
	}
	sicherheit := "nla"
	if z.Anmeldung == AnmeldungBildschirm {
		// nichts mitgeben: die Person meldet sich am Bildschirm des Rechners an
		a.Benutzer, a.Kennwort, a.Domaene = "", "", ""
		sicherheit = "tls"
	}
	werte := map[string]string{
		"hostname": z.Host, "port": strconv.Itoa(z.Port),
		"username": a.Benutzer, "password": a.Kennwort, "domain": a.Domaene,
		"width": strconv.Itoa(breite), "height": strconv.Itoa(hoehe), "dpi": strconv.Itoa(dpi),
		"security": sicherheit, "color-depth": "24", "resize-method": "display-update",
		"disable-audio": "true", "enable-drive": "false", "enable-printing": "false",
	}
	for k, v := range z.Parameter {
		switch k { // was das Ziel und die Anmeldung festlegt, bestimmt nie die Parameter-Liste
		case "hostname", "port", "username", "password", "domain":
		default:
			werte[k] = v
		}
	}
	verbinden := []string{"connect"}
	for _, n := range args[1:] {
		if strings.HasPrefix(n, "VERSION_") {
			if z.Anmeldung == AnmeldungBildschirm {
				// Fassung 1.1.0 ansagen: Ab 1.3.0 fragt guacd bei fehlenden Zugangsdaten per "required" beim Client
				// nach und wartet, statt zu verbinden. Mit 1.1.0 verbindet es ohne - der Rechner zeigt seinen
				// Anmeldebildschirm (gemessen am 08.12.2026 gegen Zielrechner).
				verbinden = append(verbinden, "VERSION_1_1_0")
				continue
			}
			verbinden = append(verbinden, n) // wir sprechen die Fassung, die guacd anbietet
			continue
		}
		verbinden = append(verbinden, werte[n])
	}
	hs := Anweisung("size", strconv.Itoa(breite), strconv.Itoa(hoehe), strconv.Itoa(dpi)) +
		Anweisung("audio") + Anweisung("video") + Anweisung("image", "image/png", "image/jpeg", "image/webp") +
		Anweisung(verbinden...)
	if _, err := io.WriteString(g, hs); err != nil {
		fehler(c, "Der Bildschirm-Dienst antwortet nicht", 0x0200)
		return
	}
	_ = g.SetDeadline(time.Time{})
	_ = c.SetReadDeadline(time.Time{})
	beginn := time.Now()
	als := fmt.Sprintf("als %q", a.Benutzer)
	if z.Anmeldung == AnmeldungBildschirm {
		als = "ohne zugangsdaten (anmeldung am bildschirm des rechners)"
	}
	d.Log("bildschirm: %s -> %s (%s:%d) %s, %dx%d", wer, z.Name, z.Host, z.Port, als, breite, hoehe)
	fertig := make(chan struct{}, 2)
	var bild, eingabe int64
	go func() { // Rechner -> Client; was guacd schon gepuffert geliefert hat, zuerst
		bild, _ = io.Copy(c, gr)
		fertig <- struct{}{}
	}()
	go func() { // Client -> Rechner; was der Client nach der Anfrage schon geschickt hat, zuerst
		eingabe, _ = io.Copy(g, br)
		fertig <- struct{}{}
	}()
	<-fertig
	_ = c.Close()
	_ = g.Close()
	<-fertig
	d.Log("bildschirm: %s -> %s beendet nach %s, %d kB bild zum client, %d byte eingaben vom client", wer, z.Name, time.Since(beginn).Round(time.Second), bild>>10, eingabe)
}

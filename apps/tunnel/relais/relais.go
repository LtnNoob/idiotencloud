// Paket relais ist ein Probe-Relais fuer Tests und zugleich die Beschreibung dessen, was das Relais in der IdiotenCloud
// (Graph) leisten muss. Es reicht Datagramme durch und kennt keinen Schluessel; es sieht nur WireGuard-Chiffrat.
//
//	GET /tunnel/v1/tor     WebSocket der Gegenstelle (Pfoertner). Anmeldung: Authorization: Bearer <token>.
//	                       Rahmen in beide Richtungen: 8 Byte Kanal (big endian) + Datagramm.
//	GET /tunnel/v1/klient  WebSocket eines Browsers. Rahmen: nur das Datagramm. Das Relais vergibt je Verbindung einen
//	                       zufaelligen Kanal und setzt ihn Richtung Pfoertner davor.
//
// Das echte Relais muss zusaetzlich: die Browser-Seite nur fuer angemeldete Personen oeffnen (Sitzung der IdiotenCloud,
// Origin pruefen), je Person und je Kanal bremsen und protokollieren, wer wann einen Kanal hatte.
package relais

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/binary"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"

	"wolke.example/tunnel/wsbind"
)

type Relais struct {
	token    string
	mu       sync.Mutex
	tor      *websocket.Conn
	klienten map[uint64]*websocket.Conn
}

func Neu(token string) *Relais {
	return &Relais{token: token, klienten: map[uint64]*websocket.Conn{}}
}

func (r *Relais) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	switch req.URL.Path {
	case "/tunnel/v1/tor":
		r.torVerbindung(w, req)
	case "/tunnel/v1/klient":
		r.klientVerbindung(w, req)
	default:
		http.NotFound(w, req)
	}
}

func schreiben(c *websocket.Conn, b []byte) {
	ctx, ab := context.WithTimeout(context.Background(), 5*time.Second)
	defer ab()
	_ = c.Write(ctx, websocket.MessageBinary, b)
}

func (r *Relais) torVerbindung(w http.ResponseWriter, req *http.Request) {
	if subtle.ConstantTimeCompare([]byte(req.Header.Get("Authorization")), []byte("Bearer "+r.token)) != 1 {
		http.Error(w, "nicht angemeldet", http.StatusUnauthorized)
		return
	}
	c, err := websocket.Accept(w, req, nil)
	if err != nil {
		return
	}
	c.SetReadLimit(wsbind.MaxPaket + 8)
	r.mu.Lock()
	alt := r.tor
	r.tor = c
	r.mu.Unlock()
	if alt != nil {
		_ = alt.Close(websocket.StatusPolicyViolation, "durch neue Verbindung ersetzt")
	}
	defer func() {
		r.mu.Lock()
		if r.tor == c {
			r.tor = nil
		}
		r.mu.Unlock()
		_ = c.CloseNow()
	}()
	for {
		typ, b, err := c.Read(context.Background())
		if err != nil {
			return
		}
		if typ != websocket.MessageBinary || len(b) <= 8 {
			continue
		}
		r.mu.Lock()
		k := r.klienten[binary.BigEndian.Uint64(b[:8])]
		r.mu.Unlock()
		if k != nil {
			schreiben(k, b[8:])
		}
	}
}

func (r *Relais) klientVerbindung(w http.ResponseWriter, req *http.Request) {
	// Probe-Relais: keine Sitzungs- und Origin-Pruefung. Das echte Relais prueft beides.
	c, err := websocket.Accept(w, req, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	c.SetReadLimit(wsbind.MaxPaket)
	var z [8]byte
	if _, err := rand.Read(z[:]); err != nil {
		_ = c.CloseNow()
		return
	}
	kanal := binary.BigEndian.Uint64(z[:])
	r.mu.Lock()
	r.klienten[kanal] = c
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		delete(r.klienten, kanal)
		r.mu.Unlock()
		_ = c.CloseNow()
	}()
	for {
		typ, b, err := c.Read(context.Background())
		if err != nil {
			return
		}
		if typ != websocket.MessageBinary || len(b) == 0 {
			continue
		}
		r.mu.Lock()
		t := r.tor
		r.mu.Unlock()
		if t == nil {
			continue
		}
		f := make([]byte, 8+len(b))
		copy(f, z[:])
		copy(f[8:], b)
		schreiben(t, f)
	}
}

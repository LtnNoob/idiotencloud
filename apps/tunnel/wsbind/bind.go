// Paket wsbind ist der Transport von wireguard-go fuer den Tunnel: statt UDP-Sockets (die es im Browser nicht gibt)
// gehen die WireGuard-Datagramme ueber eine Nachrichtenverbindung zum Relais (WebSocket). Das Relais sieht nur diese
// Datagramme, also nur Chiffrat.
//
// Ein "Kanal" ist die Kennung, die das Relais einer Browser-Verbindung gibt. Die Gegenstelle (Pfoertner) bekommt jedes
// Datagramm mit Kanal und schickt Antworten an denselben Kanal zurueck; fuer WireGuard ist der Kanal die "Adresse" des
// Peers. Im Browser gibt es nur den Kanal 0 (die eine Verbindung zum Relais).
package wsbind

import (
	"encoding/binary"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"

	"golang.zx2c4.com/wireguard/conn"
)

// MaxPaket ist die groesste Laenge eines Datagramms (inneres Paket hoechstens 1280 + WireGuard-Kopf; Reserve).
const MaxPaket = 2048

// Ziel ist ein Kanal als WireGuard-Endpunkt.
type Ziel uint64

func (z Ziel) ClearSrc()           {}
func (z Ziel) SrcToString() string { return "" }
func (z Ziel) DstToString() string { return "kanal:" + strconv.FormatUint(uint64(z), 10) }
func (z Ziel) DstToBytes() []byte {
	b := make([]byte, 8)
	binary.BigEndian.PutUint64(b, uint64(z))
	return b
}

// DstIP liefert eine Schein-Adresse je Kanal (fd00::/8), damit die Lastbremse von WireGuard je Kanal zaehlt.
func (z Ziel) DstIP() netip.Addr {
	var a [16]byte
	a[0] = 0xfd
	binary.BigEndian.PutUint64(a[8:], uint64(z))
	return netip.AddrFrom16(a)
}
func (z Ziel) SrcIP() netip.Addr { return netip.Addr{} }

type paket struct {
	kanal uint64
	daten []byte
}

// Bind erfuellt conn.Bind von wireguard-go.
type Bind struct {
	senden func(kanal uint64, daten []byte) error
	ein    chan paket
	mu     sync.Mutex
	zu     chan struct{}
}

// Neu legt einen Transport an. senden schreibt ein Datagramm an einen Kanal und darf den Puffer nach der Rueckkehr
// nicht behalten.
func Neu(senden func(kanal uint64, daten []byte) error) *Bind {
	return &Bind{senden: senden, ein: make(chan paket, 256)}
}

// Eingang nimmt ein vom Relais gelesenes Datagramm an (wird kopiert). Ist die Warteschlange voll, wird es verworfen -
// wie bei UDP; WireGuard und TCP im Tunnel gleichen das aus.
func (b *Bind) Eingang(kanal uint64, daten []byte) {
	if len(daten) == 0 || len(daten) > MaxPaket {
		return
	}
	k := make([]byte, len(daten))
	copy(k, daten)
	select {
	case b.ein <- paket{kanal, k}:
	default:
	}
}

func (b *Bind) Open(uint16) ([]conn.ReceiveFunc, uint16, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.zu != nil {
		return nil, 0, conn.ErrBindAlreadyOpen
	}
	zu := make(chan struct{})
	b.zu = zu
	lesen := func(pakete [][]byte, groessen []int, ziele []conn.Endpoint) (int, error) {
		select {
		case p := <-b.ein:
			groessen[0] = copy(pakete[0], p.daten)
			ziele[0] = Ziel(p.kanal)
			return 1, nil
		case <-zu:
			return 0, net.ErrClosed
		}
	}
	return []conn.ReceiveFunc{lesen}, 0, nil
}

func (b *Bind) Close() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.zu != nil {
		close(b.zu)
		b.zu = nil
	}
	return nil
}

func (b *Bind) SetMark(uint32) error { return nil }
func (b *Bind) BatchSize() int       { return 1 }

func (b *Bind) Send(pakete [][]byte, z conn.Endpoint) error {
	k, ok := z.(Ziel)
	if !ok {
		return conn.ErrWrongEndpointType
	}
	for _, p := range pakete {
		if err := b.senden(uint64(k), p); err != nil {
			return err
		}
	}
	return nil
}

func (b *Bind) ParseEndpoint(s string) (conn.Endpoint, error) {
	n, err := strconv.ParseUint(strings.TrimPrefix(s, "kanal:"), 10, 64)
	if err != nil {
		return nil, fmt.Errorf("Ziel %q: erwartet kanal:<zahl>", s)
	}
	return Ziel(n), nil
}

// Paket schluessel erzeugt WireGuard-Schluesselpaare in der Schreibweise, die wireguard-go erwartet (hex).
package schluessel

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/netip"

	"golang.org/x/crypto/curve25519"
)

// Neu erzeugt ein Schluesselpaar.
func Neu() (privat, oeffentlich string, err error) {
	var p [32]byte
	if _, err = rand.Read(p[:]); err != nil {
		return "", "", err
	}
	p[0] &= 248
	p[31] = (p[31] & 127) | 64
	o, err := curve25519.X25519(p[:], curve25519.Basepoint)
	if err != nil {
		return "", "", err
	}
	return hex.EncodeToString(p[:]), hex.EncodeToString(o), nil
}

// TorAdresse ist die Adresse des Pfoertners im Tunnel (IPv6), unter der Geraete mit abgeleiteter Adresse ihn erreichen.
var TorAdresse = netip.MustParseAddr("fd99::1")

// Adresse leitet die Tunnel-Adresse eines Geraets aus seinem oeffentlichen Schluessel ab (fd99::/64 + die ersten 8 Byte
// von SHA-256 des Schluessels). So muessen Browser und Pfoertner keine Adresse austauschen: beide rechnen dieselbe aus.
func Adresse(oeffentlich string) (netip.Addr, error) {
	o, err := hex.DecodeString(oeffentlich)
	if err != nil || len(o) != 32 {
		return netip.Addr{}, errors.New("oeffentlicher Schluessel: 64 Hex-Zeichen erwartet")
	}
	h := sha256.Sum256(o)
	var a [16]byte
	a[0], a[1] = 0xfd, 0x99
	copy(a[8:], h[:8])
	return netip.AddrFrom16(a), nil
}

// Oeffentlich rechnet zu einem privaten Schluessel (hex) den oeffentlichen aus.
func Oeffentlich(privat string) (string, error) {
	p, err := hex.DecodeString(privat)
	if err != nil || len(p) != 32 {
		return "", errors.New("privater Schluessel: 64 Hex-Zeichen erwartet")
	}
	o, err := curve25519.X25519(p, curve25519.Basepoint)
	if err != nil {
		return "", err
	}
	return hex.EncodeToString(o), nil
}

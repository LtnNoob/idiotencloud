package wsbind

import (
	"bytes"
	"encoding/hex"
)

// Vorstellung: der erste Rahmen eines Browsers, der dem Pfoertner noch unbekannt ist. Er nennt nur seinen oeffentlichen
// WireGuard-Schluessel - kein Geheimnis, keine Anmeldung. Der Pfoertner laesst so einen Schluessel als GAST in den Tunnel
// (wenn er Gaeste zulaesst); ein Gast erreicht dort nur die Anmeldung, sonst nichts.
//
// Der Rahmen ist kein WireGuard-Datagramm: die beginnen mit 1..4 und drei Nullbytes, dieser mit "IDCV1".
var vorstellung = []byte("IDCV1")

// VorstellungsRahmen baut den Rahmen zu einem oeffentlichen Schluessel (64 Hex-Zeichen); nil bei ungueltigem Schluessel.
func VorstellungsRahmen(oeffentlich string) []byte {
	b, err := hex.DecodeString(oeffentlich)
	if err != nil || len(b) != 32 {
		return nil
	}
	return append(append([]byte{}, vorstellung...), b...)
}

// VorstellungLesen erkennt einen Vorstellungs-Rahmen und liefert den Schluessel (hex).
func VorstellungLesen(rahmen []byte) (oeffentlich string, ok bool) {
	if len(rahmen) != len(vorstellung)+32 || !bytes.HasPrefix(rahmen, vorstellung) {
		return "", false
	}
	return hex.EncodeToString(rahmen[len(vorstellung):]), true
}

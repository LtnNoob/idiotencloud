//go:build js && wasm

// Der Tunnel-Client fuer den Browser. Stellt globalThis.idcTunnel bereit:
//
//	idcTunnel.schluessel()                 -> { privat, oeffentlich }   neues WireGuard-Schluesselpaar
//	idcTunnel.oeffentlich(privat)          -> oeffentlicher Schluessel zu einem privaten ("" bei ungueltiger Eingabe)
//	idcTunnel.starten({ relais, privat, tor, eigeneAdresse, torAdresse })   -> Promise<true>
//	idcTunnel.holen(url, { methode, inhalt })  -> Promise<{ status, text }>   HTTP-Abruf durch den Tunnel (zweites Argument optional)
//	idcTunnel.messen(url)                  -> Promise<{ status, bytes, ms }>   Abruf, Inhalt verworfen (Durchsatz)
//	idcTunnel.strom(adresse, { daten, ende }) -> Promise<{ senden, schliessen }>   TCP-Verbindung durch den Tunnel
//	idcTunnel.stand()                      -> Zustand des Tunnels in einer Zeile (fuer Fehlermeldungen)
//	idcTunnel.schliessen()
//
// Ist globalThis.idcTunnelBereit eine Funktion, wird sie aufgerufen, sobald die Schnittstelle steht.
package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"syscall/js"
	"time"

	"wolke.example/tunnel/klient"
	"wolke.example/tunnel/schluessel"
)

var tunnel *klient.Tunnel

func versprechen(f func() (any, error)) js.Value {
	return js.Global().Get("Promise").New(js.FuncOf(func(_ js.Value, a []js.Value) any {
		ja, nein := a[0], a[1]
		go func() {
			w, err := f()
			if err != nil {
				nein.Invoke(js.Global().Get("Error").New(err.Error()))
				return
			}
			ja.Invoke(w)
		}()
		return nil
	}))
}

func text(v js.Value, feld, vorgabe string) string {
	if f := v.Get(feld); f.Type() == js.TypeString {
		return f.String()
	}
	return vorgabe
}

func main() {
	api := js.Global().Get("Object").New()
	api.Set("schluessel", js.FuncOf(func(js.Value, []js.Value) any {
		p, o, err := schluessel.Neu()
		if err != nil {
			panic(err)
		}
		return map[string]any{"privat": p, "oeffentlich": o}
	}))
	api.Set("oeffentlich", js.FuncOf(func(_ js.Value, a []js.Value) any {
		o, err := schluessel.Oeffentlich(a[0].String())
		if err != nil {
			return ""
		}
		return o
	}))
	api.Set("starten", js.FuncOf(func(_ js.Value, a []js.Value) any {
		k := a[0]
		return versprechen(func() (any, error) {
			if tunnel != nil {
				return nil, errors.New("tunnel laeuft schon")
			}
			// Ohne Angabe: eigene Adresse aus dem eigenen Schluessel abgeleitet, Pfoertner unter fd99::1 - so wie ihn
			// die Anmeldung am Pfoertner eintraegt. Feste Adressen (IPv4) nur fuer das Labor.
			oe, err := schluessel.Oeffentlich(text(k, "privat", ""))
			if err != nil {
				return nil, err
			}
			eigene, err := schluessel.Adresse(oe)
			if err != nil {
				return nil, err
			}
			if s := text(k, "eigeneAdresse", ""); s != "" {
				if eigene, err = netip.ParseAddr(s); err != nil {
					return nil, err
				}
			}
			tor := schluessel.TorAdresse
			if s := text(k, "torAdresse", ""); s != "" {
				if tor, err = netip.ParseAddr(s); err != nil {
					return nil, err
				}
			}
			ctx, ab := context.WithTimeout(context.Background(), 20*time.Second)
			defer ab()
			t, err := klient.Starten(ctx, text(k, "relais", ""), text(k, "privat", ""), text(k, "tor", ""), eigene, tor)
			if err != nil {
				return nil, err
			}
			tunnel = t
			return true, nil
		})
	}))
	api.Set("holen", js.FuncOf(func(_ js.Value, a []js.Value) any {
		url := a[0].String()
		// zweites Argument, optional: { methode: "POST" | "DELETE" | ..., inhalt: "<json>" }
		methode, inhalt := "GET", ""
		if len(a) > 1 && a[1].Type() == js.TypeObject {
			methode, inhalt = text(a[1], "methode", "GET"), text(a[1], "inhalt", "")
		}
		return versprechen(func() (any, error) {
			if tunnel == nil {
				return nil, errors.New("tunnel nicht gestartet")
			}
			q, err := http.NewRequest(methode, url, strings.NewReader(inhalt))
			if err != nil {
				return nil, err
			}
			if inhalt != "" {
				q.Header.Set("Content-Type", "application/json")
			}
			r, err := tunnel.HTTP(15 * time.Second).Do(q)
			if err != nil {
				return nil, err
			}
			defer r.Body.Close()
			b, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
			return map[string]any{"status": r.StatusCode, "text": string(b)}, nil
		})
	}))
	// messen(url): Abruf durch den Tunnel, Inhalt wird verworfen -> { status, bytes, ms } (Durchsatz-Probe)
	api.Set("messen", js.FuncOf(func(_ js.Value, a []js.Value) any {
		url := a[0].String()
		return versprechen(func() (any, error) {
			if tunnel == nil {
				return nil, errors.New("tunnel nicht gestartet")
			}
			t0 := time.Now()
			r, err := tunnel.HTTP(120 * time.Second).Get(url)
			if err != nil {
				return nil, err
			}
			defer r.Body.Close()
			n, err := io.Copy(io.Discard, r.Body)
			if err != nil {
				return nil, err
			}
			return map[string]any{"status": r.StatusCode, "bytes": float64(n), "ms": float64(time.Since(t0).Milliseconds())}, nil
		})
	}))
	// strom(adresse, { daten(Uint8Array), ende(grund) }) -> Promise<{ senden(text | Uint8Array) -> bool, schliessen() }>
	// Eine TCP-Verbindung durch den Tunnel, z. B. zum Bildschirm-Dienst des Pfoertners. Die Rueckrufe kommen aus Go;
	// senden() reiht nur ein und blockiert nie (ein blockierender Rueckruf wuerde den Browser anhalten).
	api.Set("strom", js.FuncOf(func(_ js.Value, a []js.Value) any {
		adresse, rueck := a[0].String(), a[1]
		return versprechen(func() (any, error) {
			if tunnel == nil {
				return nil, errors.New("tunnel nicht gestartet")
			}
			ctx, ab := context.WithTimeout(context.Background(), 15*time.Second)
			defer ab()
			c, err := tunnel.Waehlen(ctx, adresse)
			if err != nil {
				return nil, err
			}
			var (
				mu      sync.Mutex
				warten  [][]byte
				signal  = make(chan struct{}, 1)
				zu      = make(chan struct{})
				einmal  sync.Once
				senden  js.Func
				beenden js.Func
			)
			schliessen := func(grund string) {
				einmal.Do(func() {
					close(zu)
					_ = c.Close()
					if f := rueck.Get("ende"); f.Type() == js.TypeFunction {
						f.Invoke(grund)
					}
					senden.Release()
					beenden.Release()
				})
			}
			go func() { // Pfoertner -> Seite
				buf := make([]byte, 32<<10)
				u8 := js.Global().Get("Uint8Array")
				daten := rueck.Get("daten")
				for {
					n, err := c.Read(buf)
					if n > 0 {
						feld := u8.New(n)
						js.CopyBytesToJS(feld, buf[:n])
						daten.Invoke(feld)
					}
					if err != nil {
						grund := ""
						if !errors.Is(err, io.EOF) {
							grund = err.Error()
						}
						schliessen(grund)
						return
					}
				}
			}()
			go func() { // Seite -> Pfoertner
				for {
					select {
					case <-zu:
						return
					case <-signal:
					}
					mu.Lock()
					stapel := warten
					warten = nil
					mu.Unlock()
					for _, b := range stapel {
						if _, err := c.Write(b); err != nil {
							schliessen(err.Error())
							return
						}
					}
				}
			}()
			senden = js.FuncOf(func(_ js.Value, a []js.Value) any {
				var b []byte
				if a[0].Type() == js.TypeString {
					b = []byte(a[0].String())
				} else {
					b = make([]byte, a[0].Get("byteLength").Int())
					js.CopyBytesToGo(b, a[0])
				}
				select {
				case <-zu:
					return false
				default:
				}
				mu.Lock()
				warten = append(warten, b)
				mu.Unlock()
				select {
				case signal <- struct{}{}:
				default:
				}
				return true
			})
			beenden = js.FuncOf(func(js.Value, []js.Value) any {
				go schliessen("")
				return nil
			})
			o := js.Global().Get("Object").New()
			o.Set("senden", senden)
			o.Set("schliessen", beenden)
			return o, nil
		})
	}))
	// stand() -> eine Zeile zum Zustand des Tunnels (letzter Handshake, Bytes in beide Richtungen), "" ohne Tunnel
	api.Set("stand", js.FuncOf(func(js.Value, []js.Value) any {
		if tunnel == nil {
			return ""
		}
		return tunnel.Stand()
	}))
	api.Set("schliessen", js.FuncOf(func(js.Value, []js.Value) any {
		if tunnel != nil {
			tunnel.Schliessen()
			tunnel = nil
		}
		return nil
	}))
	js.Global().Set("idcTunnel", api)
	if f := js.Global().Get("idcTunnelBereit"); f.Type() == js.TypeFunction {
		f.Invoke()
	}
	select {}
}

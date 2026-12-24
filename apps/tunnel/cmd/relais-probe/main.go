// Probe-Relais als Programm (nur fuer Tests und das Labor im LAN, nie oeffentlich betreiben - es prueft die
// Browser-Seite nicht).
// Aufruf: relais-probe <lauschadresse> <token-datei> [webordner]
//
//	z. B.  relais-probe 127.0.0.1:8787 /tmp/token
//	       relais-probe 192.168.210.57:8787 /etc/pfoertner/token /opt/pfoertner/labor   (liefert zusaetzlich die Testseite)
//
// Fuer Tests darf statt der Datei auch "wort:<token>" stehen.
package main

import (
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"wolke.example/tunnel/relais"
)

func main() {
	if len(os.Args) < 3 || len(os.Args) > 4 {
		log.Fatal("aufruf: relais-probe <lauschadresse> <token-datei> [webordner]")
	}
	token := strings.TrimPrefix(os.Args[2], "wort:")
	if token == os.Args[2] {
		b, err := os.ReadFile(os.Args[2])
		if err != nil {
			log.Fatal(err)
		}
		token = strings.TrimSpace(string(b))
	}
	r := relais.Neu(token)
	mux := http.NewServeMux()
	mux.Handle("/tunnel/", r)
	if len(os.Args) == 4 {
		ordner := os.Args[3]
		dateien := http.FileServer(http.Dir(ordner))
		mux.HandleFunc("/", func(w http.ResponseWriter, q *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			// die WebAssembly-Datei gepackt ausliefern, wenn der Browser das kann (16 MB -> 4 MB)
			if q.URL.Path == "/tunnel.wasm" && strings.Contains(q.Header.Get("Accept-Encoding"), "gzip") {
				if f, err := os.Open(filepath.Join(ordner, "tunnel.wasm.gz")); err == nil {
					defer f.Close()
					if st, err := f.Stat(); err == nil {
						w.Header().Set("Content-Type", "application/wasm")
						w.Header().Set("Content-Encoding", "gzip")
						http.ServeContent(w, q, "", st.ModTime(), f)
						return
					}
				}
			}
			dateien.ServeHTTP(w, q)
		})
	}
	log.Printf("probe-relais lauscht auf %s", os.Args[1])
	log.Fatal(http.ListenAndServe(os.Args[1], mux))
}

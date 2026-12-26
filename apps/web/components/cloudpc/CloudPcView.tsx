"use client";
// Cloud-PC: von jedem beliebigen PC aus, ohne Vorbereitung. Ein Knopf baut einen Tunnel aus diesem Browser zum Pförtner
// im LAN (Repo apps/tunnel): WireGuard läuft als WebAssembly in dieser Seite – kein Addon, kein VPN-Programm. Die
// IdiotenCloud reicht nur verschlüsselte Pakete durch.
//
// Was dieser PC dabei bekommt und behält:
//  - Für jeden Tunnel entsteht ein frischer WireGuard-Schlüssel, nur im Speicher dieser Seite. Auf dem PC bleibt nichts
//    zurück; ist der Tab zu, ist der Schlüssel weg.
//  - Der Pförtner lässt den Browser damit nur als GAST herein: Er sieht dort allein die Anmeldung. Rechner und Bildschirm
//    gibt es erst nach der Anmeldung am Pförtner (Bildschirm.tsx: Tunnel-Benutzer, Kennwort, Einmalcode) – die prüft der
//    Pförtner selbst, im Tunnel, an der IdiotenCloud vorbei.
//  - Den öffentlichen Schlüssel des Pförtners nennt die Graph mit dem Ticket (an einem fremden PC kann ihn niemand von
//    Hand hinterlegen). Das Ticket bekommt nur, wer an der IdiotenCloud angemeldet und für den Tunnel freigeschaltet ist.
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { EmptyState, ErrorBox } from "@/components/ui/basics";
import { graph, GraphError } from "@/lib/graph";
import { Bildschirm, type BildschirmApi } from "./Bildschirm";
import s from "./CloudPc.module.css";

interface TunnelApi extends BildschirmApi {
  schluessel(): { privat: string; oeffentlich: string };
  starten(k: { relais: string; privat: string; tor: string }): Promise<boolean>;
  schliessen(): void;
}
interface GoRuntime { importObject: WebAssembly.Imports; run(i: WebAssembly.Instance): Promise<void> }
declare global {
  interface Window { idcTunnel?: TunnelApi; idcTunnelBereit?: () => void; Go?: new () => GoRuntime }
}

const HEX64 = /^[0-9a-f]{64}$/;
/** Begrüßung des Pförtners im Tunnel (apps/tunnel/schluessel: TorAdresse) – zeigt, dass der Tunnel steht */
const TOR_ZIEL = "http://[fd99::1]/";
/** Frühere Fassung der Seite legte hier einen Schlüssel ab; den gibt es nicht mehr */
const ALTE_ABLAGE = "idc.tunnel.v1";

let laden: Promise<TunnelApi> | undefined;
/** tunnel.wasm samt Laufzeit laden (einmal je Seite) */
function tunnelLaden(): Promise<TunnelApi> {
  laden ??= (async () => {
    if (!window.Go) {
      await new Promise<void>((ok, nein) => {
        const e = document.createElement("script");
        e.src = "/cloudpc/wasm_exec.js";
        e.onload = () => ok();
        e.onerror = () => nein(new Error("wasm_exec.js"));
        document.head.appendChild(e);
      });
    }
    const go = new window.Go!();
    const bereit = new Promise<void>((r) => { window.idcTunnelBereit = r; });
    const { instance } = await WebAssembly.instantiateStreaming(fetch("/cloudpc/tunnel.wasm"), go.importObject);
    void go.run(instance);
    await bereit;
    return window.idcTunnel!;
  })();
  laden.catch(() => { laden = undefined; });
  return laden;
}

export function CloudPcView({ erlaubt, kasmUrl }: { erlaubt: boolean; kasmUrl: string }) {
  const t = useTranslations("cloudpc");
  const [api, setApi] = useState<TunnelApi>();
  const [fehler, setFehler] = useState<unknown>();
  const [zustand, setZustand] = useState<"aus" | "verbindet" | "verbunden">("aus");

  // Nachfrage bei Keycloak (AD-Kennwort + Einmalcode): Verlangt die Graph sie, geht es zur Anmeldung und mit
  // ?weiter=<runde> hierher zurück; dann verbindet die Seite von selbst weiter. Höchstens zwei Runden – die zweite
  // braucht es beim allerersten Mal, wenn Keycloak in der ersten den Einmalcode erst einrichtet.
  const runde = useRef(0);
  const selbst = useRef(false);

  useEffect(() => {
    if (!erlaubt) return;
    // WebAssembly erlaubt nur die Sicherheitsrichtlinie (CSP) der Seite /cloudpc, und die gilt für das DOKUMENT, mit dem
    // der Browser geladen wurde. Kommt man per Klick aus der Suite hierher, wechselt Next nur die Ansicht – es gilt dann
    // noch die Richtlinie der vorigen Seite, und das Laden von tunnel.wasm scheitert ("violates Content Security
    // Policy", so beim Betreiber am 08.12.2026). Deshalb: wurde das Dokument unter einem anderen Pfad geladen, einmal richtig laden.
    const geladen = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (geladen && new URL(geladen.name).pathname !== window.location.pathname) {
      window.location.replace(window.location.href);
      return;
    }
    let weg = false;
    try { localStorage.removeItem(ALTE_ABLAGE); } catch { /* kein Speicher */ }
    const w = Number(new URLSearchParams(window.location.search).get("weiter") ?? "0");
    if (w === 1 || w === 2) {
      runde.current = w;
      window.history.replaceState(null, "", window.location.pathname);
    }
    tunnelLaden().then((a) => { if (!weg) setApi(a); }).catch((e) => { if (!weg) setFehler(e); });
    return () => {
      weg = true;
      window.idcTunnel?.schliessen();
    };
  }, [erlaubt]);

  const verbinden = useCallback(async () => {
    if (!api) return;
    setFehler(undefined);
    setZustand("verbindet");
    try {
      let k: { ticket: string; path: string; gateOnline: boolean; gatePublicKey?: string };
      try {
        k = await graph<typeof k>("/me/tunnel/tickets", { method: "POST" });
      } catch (e) {
        if (e instanceof GraphError && e.code === "strongAuthenticationRequired") {
          if (runde.current < 2) {
            window.location.assign(`/api/auth/login?stufe=cloudpc&returnTo=${encodeURIComponent(`/cloudpc?weiter=${runde.current + 1}`)}`);
            return; // die Seite wird verlassen; der Knopf bleibt so lange auf "Verbindet …"
          }
          throw new Error(t("mfaFailed"), { cause: e });
        }
        throw e;
      }
      if (!k.gateOnline) throw new Error(t("gateOffline"));
      if (!k.gatePublicKey || !HEX64.test(k.gatePublicKey)) throw new Error(t("gateKeyMissing"));
      const relais = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${k.path}?ticket=${encodeURIComponent(k.ticket)}`;
      // frischer Schlüssel je Tunnel, nur im Speicher dieser Seite
      await api.starten({ relais, privat: api.schluessel().privat, tor: k.gatePublicKey });
      let a: { status: number };
      try { a = await api.holen(TOR_ZIEL); } catch { throw new Error(t("noAnswer")); }
      if (a.status !== 200) throw new Error(t("noAnswer"));
      setZustand("verbunden");
    } catch (e) {
      api.schliessen();
      setZustand("aus");
      setFehler(e);
    }
  }, [api, t]);

  // zurück von der Nachfrage: einmal von selbst weiter verbinden
  useEffect(() => {
    if (!api || runde.current === 0 || selbst.current) return;
    selbst.current = true;
    queueMicrotask(() => { void verbinden(); });
  }, [api, verbinden]);

  const trennen = useCallback(() => {
    api?.schliessen();
    setZustand("aus");
  }, [api]);

  if (!erlaubt) {
    return (
      <div className={s.page}>
        <EmptyState title={t("notEnabledTitle")} text={t("notEnabledText")}>
          <a className="ic-btn ic-btn-secondary" href={kasmUrl} target="_blank" rel="noreferrer">{t("openKasm")}</a>
        </EmptyState>
      </div>
    );
  }

  return (
    <div className={zustand === "verbunden" ? `${s.page} ${s.wide}` : s.page}>
      <h1 className="ic-h1">{t("title")}</h1>
      <p className="ic-muted">{t("subtitle")}</p>
      {fehler !== undefined && <ErrorBox error={fehler} />}
      {!api ? (
        fehler === undefined && <p className="ic-muted">{t("loading")}</p>
      ) : (
        <>
          <section className={`ic-card ic-card-pad ${s.card}`}>
            <h2 className="ic-h2">{t("connectTitle")}</h2>
            {zustand === "verbunden" ? (
              <div className={s.row}>
                <span className="ic-badge ic-badge-success">{t("connected")}</span>
                <button type="button" className="ic-btn ic-btn-secondary" onClick={trennen}>{t("disconnect")}</button>
              </div>
            ) : (
              <>
                <p className="ic-muted">{t("connectText")}</p>
                <div className={s.row}>
                  <button type="button" className="ic-btn ic-btn-primary" disabled={zustand === "verbindet"} onClick={() => { void verbinden(); }}>
                    {zustand === "verbindet" ? t("connecting") : t("connect")}
                  </button>
                </div>
              </>
            )}
          </section>

          {zustand === "verbunden" && <Bildschirm api={api} />}
        </>
      )}
    </div>
  );
}

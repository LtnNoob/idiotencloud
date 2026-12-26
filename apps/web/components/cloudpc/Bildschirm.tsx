"use client";
// Bildschirm des Cloud-PCs im Tunnel. Der Pförtner holt den Bildschirm im LAN ab (guacd -> RDP) und bietet ihn im Tunnel
// als Guacamole-Protokoll an (apps/tunnel/bildschirm, Port 3390). Hier läuft der Anzeige-Teil: guacamole-common-js von
// Apache Guacamole (aus der Quelle gebaut, /cloudpc/guacamole-common.js), mit einem eigenen Transport – die Anweisungen
// gehen nicht über WebSocket oder HTTP des Browsers, sondern über eine TCP-Verbindung im Tunnel (idcTunnel.strom).
//
// Die Windows-Anmeldung geschieht am Bildschirm des Rechners selbst (Ziel mit anmeldung "bildschirm"): von dieser Seite
// gehen dafür keine Zugangsdaten mit, getippt wird am Anmeldebildschirm des Rechners – als Tastendrücke durch den Tunnel.
// (Ziele der älteren Art "vorab" bekommen Benutzer und Kennwort mit der Anfrage.) Im Browser wird nichts gespeichert,
// auch kein Benutzername: die Seite soll an jedem fremden PC benutzbar sein und dort nichts zurücklassen.
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { ErrorBox } from "@/components/ui/basics";
import s from "./CloudPc.module.css";

export interface Strom { senden(d: string | Uint8Array): boolean; schliessen(): void }
export interface BildschirmApi {
  holen(url: string, wie?: { methode: string; inhalt?: string }): Promise<{ status: number; text: string }>;
  strom(adresse: string, rueck: { daten(d: Uint8Array): void; ende(grund: string): void }): Promise<Strom>;
  /** Zustand des Tunnels in einer Zeile (letzter Handshake, Bytes in beide Richtungen) */
  stand?(): string;
}

/** Fehler im Tunnel um dessen Zustand ergänzen: daran sieht man, ob er lebt und in welcher Richtung er stockt */
function mitStand(api: BildschirmApi, e: unknown): Error {
  const text = e instanceof Error ? e.message : String(e);
  let stand = "";
  try { stand = api.stand?.() ?? ""; } catch { /* ohne Zustand */ }
  return new Error(stand ? `${text} [${stand}]` : text);
}

interface GStatus { code: number; message?: string }
interface GTunnel {
  connect(data?: string): void;
  disconnect(): void;
  sendMessage(...teile: unknown[]): void;
  setState(z: number): void;
  setUUID?(u: string): void;
  oninstruction: ((opcode: string, args: string[]) => void) | null;
  onerror: ((st: GStatus) => void) | null;
}
interface GDisplay {
  getElement(): HTMLElement;
  getWidth(): number;
  getHeight(): number;
  scale(f: number): void;
  onresize: ((b: number, h: number) => void) | null;
}
interface GClient {
  connect(data?: string): void;
  disconnect(): void;
  getDisplay(): GDisplay;
  sendMouseState(zustand: unknown, mitSkalierung?: boolean): void;
  sendKeyEvent(gedrueckt: 0 | 1, taste: number): void;
  sendSize(b: number, h: number): void;
  onerror: ((st: GStatus) => void) | null;
  onstatechange: ((z: number) => void) | null;
}
interface GNamespace {
  Tunnel: { new (): GTunnel; State: { CONNECTING: number; OPEN: number; CLOSED: number } };
  Parser: { new (): { receive(p: string): void; oninstruction: ((opcode: string, args: string[]) => void) | null } };
  Client: new (t: GTunnel) => GClient;
  Mouse: new (e: Element) => { onEach(arten: string[], f: (e: { state: { x: number; y: number } }) => void): void };
  Keyboard: new (e: Element) => { onkeydown: ((taste: number) => boolean | void) | null; onkeyup: ((taste: number) => void) | null; reset(): void };
  Status: new (code: number, text?: string) => GStatus;
}
declare global {
  interface Window { Guacamole?: GNamespace }
}

/** Bildschirm-Dienst und Liste der Ziele des Pförtners im Tunnel (apps/tunnel: schluessel.TorAdresse, bildschirm.Port) */
const DIENST = "[fd99::1]:3390";
const ZIELE = "http://[fd99::1]/ziele";
const SITZUNG = "http://[fd99::1]/sitzung";
/** Konto-Seiten des internen Anmeldedienstes (nur von innen erreichbar): dort richtet man Kennwort und Einmalcode ein */
const INNEN_TUNNEL = "https://anmeldung.wolke.internal/realms/tunnel/account";
const INNEN_AD = "https://anmeldung.wolke.internal/realms/ad/account";
/** Ziel mit dieser Art der Anmeldung: keine Zugangsdaten von hier, der Rechner zeigt seinen Anmeldebildschirm */
const AM_BILDSCHIRM = "bildschirm";
/** Fehlercode des Bildschirm-Dienstes, wenn das Gerät nicht (mehr) am Pförtner angemeldet ist (bildschirm.NichtAngemeldet) */
const NICHT_ANGEMELDET = 0x020a;
/** Client-Zustand „verbunden“ (Guacamole.Client: 3 = CONNECTED) */
const VERBUNDEN = 3;

let laden: Promise<GNamespace> | undefined;
function guacamoleLaden(): Promise<GNamespace> {
  laden ??= new Promise<GNamespace>((ok, nein) => {
    if (window.Guacamole) { ok(window.Guacamole); return; }
    const e = document.createElement("script");
    e.src = "/cloudpc/guacamole-common.js";
    e.onload = () => { if (window.Guacamole) ok(window.Guacamole); else nein(new Error("guacamole-common.js")); };
    e.onerror = () => nein(new Error("guacamole-common.js"));
    document.head.appendChild(e);
  });
  laden.catch(() => { laden = undefined; });
  return laden;
}

/** Eine Guacamole-Anweisung: Länge.Wert, Komma, Strichpunkt am Ende; die Länge zählt Zeichen (Codepunkte) */
function anweisung(teile: unknown[]): string {
  return teile.map((t) => { const w = String(t); return `${Array.from(w).length}.${w}`; }).join(",") + ";";
}

interface Sitzung { client: GClient; tastatur: { reset(): void; onkeydown: unknown; onkeyup: unknown }; aufraeumen(): void }

/**
 * Stand der Kette der Anmeldungen im Tunnel (apps/tunnel/freigabe): stufe 0–3, naechste = welche Art von Benutzer jetzt
 * an der Reihe ist ("tunnel" = eigener Tunnel-Benutzer, "ad" = AD-Konto), angemeldet = alle drei bestanden.
 */
interface TorStand { stufe: number; naechste: "tunnel" | "ad" | ""; angemeldet: boolean; tunnelBenutzer?: string; adBenutzer?: string }

/**
 * Erst die Anmeldungen im Tunnel, dann der Bildschirm. Vorgabe, 08.12.2026: abwechselnd mit zwei verschiedenen Benutzern –
 * Tunnel-Benutzer, AD-Konto, noch einmal der Tunnel-Benutzer. Jede mit Kennwort und Einmalcode; geprüft vom internen
 * Anmeldedienst im Heimnetz (nie öffentlich), den der Pförtner fragt. Die Reihenfolge legt der Pförtner fest, nicht
 * diese Seite. Davor liegt die Anmeldung an der IdiotenCloud, danach die Windows-Anmeldung am Bildschirm des Rechners.
 * Ein Pförtner ohne diese Kette (Labor, Proben) antwortet auf /sitzung mit 404 – dann geht es direkt weiter.
 */
export function Bildschirm({ api }: { api: BildschirmApi }) {
  const t = useTranslations("cloudpc");
  const [tor, setTor] = useState<TorStand | "ohne">();
  const [fehler, setFehler] = useState<unknown>();
  const [name, setName] = useState("");
  const [kennwort, setKennwort] = useState("");
  const [code, setCode] = useState("");
  const [meldung, setMeldung] = useState("");
  const [laeuft, setLaeuft] = useState(false);

  const lesen = useCallback(async () => {
    const a = await api.holen(SITZUNG);
    if (a.status === 404) return "ohne" as const;
    if (a.status !== 200) throw new Error(t("gateUnknownDevice"));
    return JSON.parse(a.text) as TorStand;
  }, [api, t]);

  useEffect(() => {
    let weg = false;
    lesen().then((s) => { if (!weg) setTor(s); }).catch((e) => { if (!weg) setFehler(mitStand(api, e)); });
    return () => { weg = true; };
  }, [lesen, api]);

  const stufe = tor !== undefined && tor !== "ohne" ? tor.stufe : 0;
  const art = tor !== undefined && tor !== "ohne" ? tor.naechste : "";
  // bei der dritten Anmeldung steht der Benutzer fest: derselbe Tunnel-Benutzer wie bei der ersten
  const fest = tor !== undefined && tor !== "ohne" && stufe === 2 ? tor.tunnelBenutzer ?? "" : "";

  const anmelden = useCallback(async () => {
    setLaeuft(true);
    setMeldung("");
    try {
      const a = await api.holen(SITZUNG, { methode: "POST", inhalt: JSON.stringify({ benutzer: (fest || name).trim(), kennwort, code: code.replace(/\s/g, "") }) });
      setKennwort("");
      setCode("");
      if (a.status === 200) {
        setName("");
        setTor(JSON.parse(a.text) as TorStand);
        return;
      }
      let grund = "";
      try { grund = (JSON.parse(a.text) as { fehler?: string }).fehler ?? ""; } catch { /* ohne Grund */ }
      if (a.status === 429) setMeldung(t("gateLocked"));
      else if (a.status === 503) setMeldung(t("gateService"));
      else if (a.status === 409 && grund === "nicht-eingerichtet") setMeldung(t("gateNotReady", { url: art === "ad" ? INNEN_AD : INNEN_TUNNEL }));
      else if (a.status === 409) { setMeldung(t("gateOrder")); setTor(await lesen()); }
      else setMeldung(t("gateLoginFailed"));
    } catch (e) {
      setFehler(mitStand(api, e));
    } finally {
      setLaeuft(false);
    }
  }, [api, art, code, fest, kennwort, lesen, name, t]);

  const abmelden = useCallback(async () => {
    try {
      const a = await api.holen(SITZUNG, { methode: "DELETE" });
      if (a.status === 200) setTor(JSON.parse(a.text) as TorStand);
    } catch (e) {
      setFehler(e);
    }
  }, [api]);

  const abgelaufen = useCallback(() => {
    setMeldung(t("gateExpired"));
    lesen().then(setTor).catch(setFehler);
  }, [lesen, t]);

  if (tor === undefined) {
    return (
      <section className={`ic-card ic-card-pad ${s.card}`}>
        <h2 className="ic-h2">{t("gateTitle")}</h2>
        {fehler !== undefined ? <ErrorBox error={fehler} /> : <p className="ic-muted">{t("loading")}</p>}
      </section>
    );
  }
  // Die ganze Kette, wie der Betreiber sie zählt: 1 = IdiotenCloud (liegt hinter uns), 2–4 = im Tunnel, 5 = am Rechner
  const kette = (
    <ol className={s.steps}>
      {[t("chainStep1"), t("chainStep2"), t("chainStep3"), t("chainStep4"), t("chainStep5")].map((text, i) => {
        const zustand = i <= stufe ? "fertig" : i === stufe + 1 ? "jetzt" : "offen";
        const wer = i === 1 && tor !== "ohne" && tor.tunnelBenutzer ? ` (${tor.tunnelBenutzer})` : i === 2 && tor !== "ohne" && tor.adBenutzer ? ` (${tor.adBenutzer})` : "";
        return (
          <li key={text} data-schritt={zustand} aria-current={zustand === "jetzt" ? "step" : undefined}>
            {text}{zustand === "fertig" ? wer : ""}
            {zustand === "fertig" && <span className="ic-muted"> – {t("chainDone")}</span>}
          </li>
        );
      })}
    </ol>
  );
  if (tor !== "ohne" && !tor.angemeldet) {
    const ad = art === "ad";
    return (
      <section className={`ic-card ic-card-pad ${s.card}`}>
        <h2 className="ic-h2">{t("gateTitle")}</h2>
        {fehler !== undefined && <ErrorBox error={fehler} />}
        <p className="ic-muted">{t("gateText")}</p>
        {kette}
        {meldung && <p className={s.note} role="status">{meldung}</p>}
        <form className={s.form} data-stufe={stufe} onSubmit={(e) => { e.preventDefault(); void anmelden(); }}>
          <label className="ic-label" htmlFor="cpc-tor-benutzer">{ad ? t("gateUserAd") : t("gateUserTunnel")}</label>
          <input id="cpc-tor-benutzer" className={`ic-input ${s.input}`} value={fest || name} readOnly={fest !== ""} maxLength={64} autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={(e) => setName(e.target.value)} />
          <label className="ic-label" htmlFor="cpc-tor-kennwort">{ad ? t("gatePasswordAd") : t("gatePasswordTunnel")}</label>
          <input id="cpc-tor-kennwort" type="password" className={`ic-input ${s.input}`} value={kennwort} maxLength={200} autoComplete="off" onChange={(e) => setKennwort(e.target.value)} />
          <label className="ic-label" htmlFor="cpc-tor-code">{ad ? t("gateCodeAd") : stufe === 2 ? t("gateCodeTunnelAgain") : t("gateCodeTunnel")}</label>
          <input id="cpc-tor-code" className={`ic-input ic-mono ${s.input}`} value={code} maxLength={7} inputMode="numeric" autoComplete="off" onChange={(e) => setCode(e.target.value)} />
          <div className={s.row}>
            <button type="submit" className="ic-btn ic-btn-primary" disabled={laeuft || !(fest || name).trim() || !kennwort || code.replace(/\s/g, "").length !== 6}>{t("gateLogin", { n: stufe + 2 })}</button>
            {stufe > 0 && <button type="button" className="ic-btn ic-btn-ghost" onClick={() => { void abmelden(); }}>{t("gateRestart")}</button>}
          </div>
        </form>
      </section>
    );
  }
  return (
    <>
      {tor !== "ohne" && (
        <section className={`ic-card ic-card-pad ${s.card}`}>
          <h2 className="ic-h2">{t("gateTitle")}</h2>
          {kette}
          <div className={s.row}>
            <span className="ic-badge ic-badge-success">{t("gateLoggedIn", { tunnel: tor.tunnelBenutzer ?? "", ad: tor.adBenutzer ?? "" })}</span>
            <button type="button" className="ic-btn ic-btn-ghost" onClick={() => { void abmelden(); }}>{t("gateLogout")}</button>
          </div>
        </section>
      )}
      <Flaeche api={api} abgelaufen={abgelaufen} />
    </>
  );
}

function Flaeche({ api, abgelaufen }: { api: BildschirmApi; abgelaufen: () => void }) {
  const t = useTranslations("cloudpc");
  const [ziele, setZiele] = useState<{ name: string; titel: string; anmeldung?: string }[]>();
  const [ziel, setZiel] = useState("");
  const [benutzer, setBenutzer] = useState("");
  const [kennwort, setKennwort] = useState("");
  const [zustand, setZustand] = useState<"aus" | "oeffnet" | "offen">("aus");
  const [meldung, setMeldung] = useState("");
  const [fehler, setFehler] = useState<unknown>();
  const flaeche = useRef<HTMLDivElement>(null);
  const sitzung = useRef<Sitzung | undefined>(undefined);

  useEffect(() => {
    let weg = false;
    api.holen(ZIELE).then((a) => {
      if (weg) return;
      const l = a.status === 200 ? (JSON.parse(a.text) as { name: string; titel: string; anmeldung?: string }[]) : [];
      setZiele(l);
      setZiel(l[0]?.name ?? "");
    }).catch((e) => { if (!weg) setFehler(mitStand(api, e)); });
    return () => {
      weg = true;
      sitzung.current?.aufraeumen();
      sitzung.current = undefined;
    };
  }, [api]);

  const schliessen = useCallback((text = "") => {
    sitzung.current?.aufraeumen();
    sitzung.current = undefined;
    setZustand("aus");
    setMeldung(text);
  }, []);

  // Anmeldung am Bildschirm des Rechners: von dieser Seite gehen dann keine Zugangsdaten mit (der Pförtner würde sie
  // ohnehin verwerfen) – getippt wird am Anmeldebildschirm des Rechners.
  const amBildschirm = ziele?.find((z) => z.name === ziel)?.anmeldung === AM_BILDSCHIRM;

  const oeffnen = useCallback(async () => {
    const platz = flaeche.current;
    if (!platz || !ziel || (!amBildschirm && (!benutzer || !kennwort))) return;
    setFehler(undefined);
    setMeldung("");
    setZustand("oeffnet");
    const breite = Math.min(1920, Math.max(800, Math.floor(platz.clientWidth)));
    const hoehe = Math.min(1200, Math.max(600, Math.floor(window.innerHeight - 160)));
    const anfrage = JSON.stringify(amBildschirm ? { ziel, breite, hoehe, dpi: 96 } : { ziel, benutzer, kennwort, breite, hoehe, dpi: 96 }) + "\n";
    setKennwort("");
    try {
      const G = await guacamoleLaden();
      let strom: Strom | undefined;
      let zu = false;
      const tunnel = new G.Tunnel();
      const leser = new G.Parser();
      const text = new TextDecoder();
      leser.oninstruction = (opcode, args) => tunnel.oninstruction?.(opcode, args);
      tunnel.connect = () => {
        tunnel.setState(G.Tunnel.State.CONNECTING);
        api.strom(DIENST, {
          daten: (d) => {
            try { leser.receive(text.decode(d, { stream: true })); }
            catch { tunnel.onerror?.(new G.Status(0x0207)); strom?.schliessen(); }
          },
          ende: () => { zu = true; tunnel.setState(G.Tunnel.State.CLOSED); },
        }).then((st) => {
          strom = st;
          if (zu) { st.schliessen(); return; }
          st.senden(anfrage);
          tunnel.setUUID?.(crypto.randomUUID());
          tunnel.setState(G.Tunnel.State.OPEN);
        }).catch(() => { tunnel.onerror?.(new G.Status(0x0208)); tunnel.setState(G.Tunnel.State.CLOSED); });
      };
      tunnel.sendMessage = (...teile) => { if (teile.length > 0) strom?.senden(anweisung(teile)); };
      tunnel.disconnect = () => { zu = true; strom?.schliessen(); tunnel.setState(G.Tunnel.State.CLOSED); };

      const client = new G.Client(tunnel);
      const anzeige = client.getDisplay();
      const bild = anzeige.getElement();
      const passen = () => {
        const b = anzeige.getWidth();
        if (b > 0 && platz.clientWidth > 0) anzeige.scale(Math.min(1, platz.clientWidth / b));
        platz.style.height = b > 0 ? `${Math.ceil(anzeige.getHeight() * Math.min(1, platz.clientWidth / b))}px` : "";
      };
      anzeige.onresize = passen;
      window.addEventListener("resize", passen);
      platz.replaceChildren(bild);
      // Mausposition selbst bestimmen: Guacamole.Mouse rechnet über die offsetParent-Kette und liegt daneben, sobald ein
      // innerer Bereich der Seite gescrollt ist (der Zeiger landete in der Probe am unteren Bildrand). Der Lauscher in
      // der Fangphase läuft vor denen von Guacamole.Mouse und merkt sich die Stelle relativ zum sichtbaren Bild.
      const stelle = { x: 0, y: 0 };
      const merken = (ev: MouseEvent) => {
        const r = bild.getBoundingClientRect();
        stelle.x = Math.max(0, ev.clientX - r.left);
        stelle.y = Math.max(0, ev.clientY - r.top);
      };
      for (const art of ["mousedown", "mousemove", "mouseup", "wheel"] as const) bild.addEventListener(art, merken, true);
      const maus = new G.Mouse(bild);
      maus.onEach(["mousedown", "mousemove", "mouseup"], (e) => {
        e.state.x = stelle.x;
        e.state.y = stelle.y;
        client.sendMouseState(e.state, true);
      });
      const tastatur = new G.Keyboard(platz);
      tastatur.onkeydown = (taste) => { client.sendKeyEvent(1, taste); };
      tastatur.onkeyup = (taste) => { client.sendKeyEvent(0, taste); };
      const fokus = () => platz.focus();
      bild.addEventListener("mousedown", fokus);
      let fertig = false;
      const aufraeumen = () => {
        if (fertig) return;
        fertig = true;
        window.removeEventListener("resize", passen);
        bild.removeEventListener("mousedown", fokus);
        for (const art of ["mousedown", "mousemove", "mouseup", "wheel"] as const) bild.removeEventListener(art, merken, true);
        tastatur.onkeydown = null;
        tastatur.onkeyup = null;
        tastatur.reset();
        client.onerror = null;
        client.onstatechange = null;
        client.disconnect();
        platz.replaceChildren();
        platz.style.height = "";
      };
      sitzung.current = { client, tastatur, aufraeumen };
      client.onerror = (st) => {
        const code = st.code;
        if (code === NICHT_ANGEMELDET) { schliessen(); abgelaufen(); return; }
        schliessen(code === 0x0301 ? t("desktopAuthFailed") : code === 0x0207 || code === 0x0208 || code === 0x0202 ? t("desktopUnreachable") : t("desktopError", { code: `0x${code.toString(16).padStart(4, "0")}` }));
      };
      client.onstatechange = (z) => {
        if (z === VERBUNDEN) { setZustand("offen"); platz.focus(); }
        if (z > VERBUNDEN && sitzung.current?.client === client) schliessen(t("desktopEnded"));
      };
      client.connect();
    } catch (e) {
      schliessen();
      setFehler(e);
    }
  }, [abgelaufen, amBildschirm, api, benutzer, kennwort, schliessen, t, ziel]);

  // Strg+Alt+Entf an den Rechner (der Browser gibt diese Kombination nie weiter): Keysyms Control_L, Alt_L, Delete
  const strgAltEntf = useCallback(() => {
    const c = sitzung.current?.client;
    if (!c) return;
    for (const taste of [0xffe3, 0xffe9, 0xffff]) c.sendKeyEvent(1, taste);
    for (const taste of [0xffff, 0xffe9, 0xffe3]) c.sendKeyEvent(0, taste);
    flaeche.current?.focus();
  }, []);

  return (
    <section className={`ic-card ic-card-pad ${s.card}`}>
      <h2 className="ic-h2">{t("desktopTitle")}</h2>
      {fehler !== undefined && <ErrorBox error={fehler} />}
      {ziele === undefined ? (
        fehler === undefined && <p className="ic-muted">{t("loading")}</p>
      ) : ziele.length === 0 ? (
        <p className="ic-muted">{t("desktopNone")}</p>
      ) : (
        <>
          {zustand === "aus" && (
            <form className={s.form} onSubmit={(e) => { e.preventDefault(); void oeffnen(); }}>
              <p className="ic-muted">{amBildschirm ? t("desktopTextScreen") : t("desktopText")}</p>
              {meldung && <p className={s.note} role="status">{meldung}</p>}
              <label className="ic-label" htmlFor="cpc-ziel">{t("desktopTarget")}</label>
              <select id="cpc-ziel" className={`ic-input ${s.input}`} value={ziel} onChange={(e) => setZiel(e.target.value)}>
                {ziele.map((z) => <option key={z.name} value={z.name}>{z.titel}</option>)}
              </select>
              {!amBildschirm && (
                <>
                  <label className="ic-label" htmlFor="cpc-benutzer">{t("desktopUser")}</label>
                  <input id="cpc-benutzer" className={`ic-input ${s.input}`} value={benutzer} maxLength={120} autoComplete="off" spellCheck={false} onChange={(e) => setBenutzer(e.target.value)} />
                  <label className="ic-label" htmlFor="cpc-kennwort">{t("desktopPassword")}</label>
                  <input id="cpc-kennwort" type="password" className={`ic-input ${s.input}`} value={kennwort} maxLength={256} autoComplete="off" onChange={(e) => setKennwort(e.target.value)} />
                </>
              )}
              <div className={s.row}>
                <button type="submit" className="ic-btn ic-btn-primary" disabled={!ziel || (!amBildschirm && (!benutzer || !kennwort))}>{t("desktopOpen")}</button>
              </div>
            </form>
          )}
          {zustand === "oeffnet" && <p className="ic-muted">{t("desktopOpening")}</p>}
          {zustand === "offen" && (
            <div className={s.row}>
              <span className="ic-muted">{t("desktopClickHint")}</span>
              <button type="button" className="ic-btn ic-btn-ghost" onClick={strgAltEntf}>{t("desktopCad")}</button>
              <button type="button" className="ic-btn ic-btn-ghost" onClick={() => { void flaeche.current?.requestFullscreen(); }}>{t("desktopFullscreen")}</button>
              <button type="button" className="ic-btn ic-btn-secondary" onClick={() => schliessen()}>{t("desktopClose")}</button>
            </div>
          )}
          <div ref={flaeche} className={s.screen} tabIndex={0} data-zustand={zustand} aria-label={t("desktopTitle")} />
        </>
      )}
    </section>
  );
}

"use client";
// Meldungen aufs Handy für Meine Sitzungen: Service Worker (/sw.js) anmelden, Web-Push-Abo beim Browser holen und bei
// der Graph hinterlegen (/v1.0/me/companions/push/…). Der Inhalt jeder Meldung ist Ende-zu-Ende verschlüsselt.
import { useLocale } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { graph, useGraph } from "@/lib/graph";

export type PushState = "unsupported" | "disabled" | "denied" | "off" | "on" | "loading";

interface PushInfo { enabled: boolean; publicKey: string | null; subscriptions: number }

const supported = () => typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

const keyBytes = (b64u: string) => {
  const s = atob(b64u.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64u.length % 4)) % 4));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
};

async function registration() {
  const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  await navigator.serviceWorker.ready;
  return reg;
}

export function usePush() {
  const locale = useLocale();
  const info = useGraph<PushInfo>("/me/companions/push", { revalidateOnFocus: false });
  const [state, setState] = useState<PushState>("loading");
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (!supported()) { setState("unsupported"); return; }
    if (!info.data) return;
    if (!info.data.enabled || !info.data.publicKey) { setState("disabled"); return; }
    if (Notification.permission === "denied") { setState("denied"); return; }
    let alive = true;
    navigator.serviceWorker.getRegistration("/").then(async (reg) => {
      const sub = await reg?.pushManager.getSubscription();
      if (alive) setState(sub ? "on" : "off");
    }).catch(() => { if (alive) setState("off"); });
    return () => { alive = false; };
  }, [info.data]);

  const enable = useCallback(async () => {
    if (!info.data?.publicKey) return;
    setError(null);
    setState("loading");
    try {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") { setState(perm === "denied" ? "denied" : "off"); return; }
      const reg = await registration();
      const old = await reg.pushManager.getSubscription();
      // anderer Serverschlüssel (neu erzeugt): altes Abo ersetzen
      if (old) await old.unsubscribe().catch(() => undefined);
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(info.data.publicKey) });
      const j = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
      await graph("/me/companions/push/subscriptions", { method: "POST", body: { endpoint: j.endpoint, keys: j.keys, lang: locale.startsWith("de") ? "de" : "en" } });
      setState("on");
      void info.mutate();
    } catch (e) { setError(e); setState("off"); }
  }, [info, locale]);

  const disable = useCallback(async () => {
    setError(null);
    setState("loading");
    try {
      const reg = await navigator.serviceWorker.getRegistration("/");
      const sub = await reg?.pushManager.getSubscription();
      if (sub) {
        await graph("/me/companions/push/subscriptions/remove", { method: "POST", body: { endpoint: sub.endpoint } }).catch(() => undefined);
        await sub.unsubscribe();
      }
      setState("off");
      void info.mutate();
    } catch (e) { setError(e); setState("on"); }
  }, [info]);

  const test = useCallback(async () => {
    setError(null);
    try { await graph("/me/companions/push/test", { method: "POST" }); } catch (e) { setError(e); }
  }, []);

  return { state, error, enable, disable, test };
}

/** Meldungen einer Sitzung schliessen, sobald man sie ansieht (Tag "fern-<Sitzung>") */
export async function closeNotifications(sessionId: string) {
  if (!supported()) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration("/");
    for (const n of (await reg?.getNotifications({ tag: `fern-${sessionId}` })) ?? []) n.close();
  } catch { /* ohne Service Worker */ }
}

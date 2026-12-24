"use client";
// Avatar mit Profilfoto aus dem AD (GET /users/{id}/photo/$value bzw. /me/photo/$value). Ohne Foto (404) bleiben die
// Initialen; das Ergebnis je Adresse merkt sich die Seite, damit fehlende Fotos nicht ständig neu angefragt werden.
import { useEffect, useState, type CSSProperties } from "react";
import { Avatar } from "./basics";

const known = new Map<string, boolean>();

export function usePhotoUrl(userId: string | "me" | null | undefined): string | undefined {
  const url = userId ? `/api/graph/v1.0/${userId === "me" ? "me" : `users/${encodeURIComponent(userId)}`}/photo/$value` : undefined;
  const [ok, setOk] = useState(() => (url ? known.get(url) === true : false));
  useEffect(() => {
    if (!url) return;
    const k = known.get(url);
    if (k !== undefined) { setOk(k); return; }
    let alive = true;
    const img = new Image();
    img.onload = () => { known.set(url, true); if (alive) setOk(true); };
    img.onerror = () => { known.set(url, false); if (alive) setOk(false); };
    img.src = url;
    return () => { alive = false; };
  }, [url]);
  return ok ? url : undefined;
}

export function UserAvatar({ userId, name, email, size = 32, className, style }: { userId?: string | "me" | null; name?: string | null; email?: string | null; size?: number; className?: string; style?: CSSProperties }) {
  const src = usePhotoUrl(userId);
  return <Avatar name={name} email={email} size={size} src={src} className={className} style={style} />;
}

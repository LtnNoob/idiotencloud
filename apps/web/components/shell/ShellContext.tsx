"use client";
// Gemeinsamer Zustand der Hülle: angemeldete Person, Suchziel der aktuellen App.
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

export interface ShellUser {
  name: string;
  email: string;
  username: string;
  /** Mitglied einer Admin-Gruppe: Admin Center im Starter und in der App-Leiste */
  admin?: boolean;
  /** Meine Sitzungen freigeschaltet (Begleiter auf eigenen Rechnern) */
  sessions?: boolean;
}

interface ShellState {
  user: ShellUser;
  /** verfügbare Sprachen (messages/*.json) */
  locales: string[];
  /** Eine App kann die globale Suche übernehmen (z. B. Mail filtert die Liste). */
  searchHandler: React.MutableRefObject<((q: string) => void) | null>;
  searchValue: string;
  setSearchValue: (v: string) => void;
}

const Ctx = createContext<ShellState | null>(null);

export function ShellProvider({ user, locales, children }: { user: ShellUser; locales: string[]; children: ReactNode }) {
  const [searchValue, setSearchValue] = useState("");
  const searchHandler = useRef<((q: string) => void) | null>(null);
  const v = useMemo(() => ({ user, locales, searchHandler, searchValue, setSearchValue }), [user, locales, searchValue]);
  return <Ctx.Provider value={v}>{children}</Ctx.Provider>;
}

export function useShell() {
  const c = useContext(Ctx);
  if (!c) throw new Error("useShell ausserhalb der Hülle");
  return c;
}

/** Die globale Suche in der Suite-Leiste an die aktuelle App binden (solange die Komponente lebt). */
export function useSuiteSearch(handler: (q: string) => void) {
  const { searchHandler, setSearchValue } = useShell();
  const h = useRef(handler);
  h.current = handler;
  useEffect(() => {
    searchHandler.current = (q) => h.current(q);
    return () => {
      searchHandler.current = null;
      setSearchValue("");
    };
  }, [searchHandler, setSearchValue]);
}

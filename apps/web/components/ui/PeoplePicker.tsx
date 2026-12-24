"use client";
// Personenauswahl (Empfänger, Teilnehmer, Freigaben): relevante Personen (/me/people), Verzeichnis (/users),
// eigene Kontakte, freie Adressen.
import { X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useId, useMemo, useRef, useState } from "react";
import { useGraph, type Page } from "@/lib/graph";
import type { Contact, EmailAddress, User } from "@/lib/types";
import { Avatar } from "./basics";

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/** "Name <a@b.de>" oder "a@b.de" -> EmailAddress */
export function parseAddress(s: string): EmailAddress | undefined {
  const t = s.trim().replace(/[;,]$/, "");
  const m = /^(.*)<([^>]+)>$/.exec(t);
  const addr = (m ? m[2] : t).trim();
  if (!EMAIL.test(addr)) return undefined;
  const name = m ? m[1].trim().replace(/^"|"$/g, "") : "";
  return { name: name || addr, address: addr };
}

interface Person { displayName: string; scoredEmailAddresses?: { address: string }[]; jobTitle?: string | null; companyName?: string | null }

/** Vorschläge: zuerst relevante Personen (/me/people wie Outlook), dann Verzeichnis und Kontakte. */
export function usePeopleDirectory() {
  const people = useGraph<Page<Person>>("/me/people?$top=50", { revalidateOnFocus: false, shouldRetryOnError: false });
  const users = useGraph<Page<User>>("/users?$top=999&$select=id,displayName,mail,userPrincipalName,jobTitle,department", { revalidateOnFocus: false });
  const contacts = useGraph<Page<Contact>>("/me/contacts?$top=500", { revalidateOnFocus: false });
  return useMemo(() => {
    const out: (EmailAddress & { hint?: string; relevant?: boolean })[] = [];
    const seen = new Set<string>();
    for (const p of people.data?.value ?? []) {
      const a = p.scoredEmailAddresses?.[0]?.address;
      if (a && !seen.has(a.toLowerCase())) { seen.add(a.toLowerCase()); out.push({ name: p.displayName, address: a, hint: p.jobTitle ?? p.companyName ?? undefined, relevant: true }); }
    }
    for (const u of users.data?.value ?? []) {
      const a = u.mail ?? u.userPrincipalName;
      if (a && !seen.has(a.toLowerCase())) { seen.add(a.toLowerCase()); out.push({ name: u.displayName, address: a, hint: u.jobTitle ?? u.department ?? undefined }); }
    }
    for (const c of contacts.data?.value ?? []) {
      for (const e of c.emailAddresses ?? []) {
        if (e.address && !seen.has(e.address.toLowerCase())) { seen.add(e.address.toLowerCase()); out.push({ name: c.displayName || e.address, address: e.address, hint: c.companyName ?? undefined }); }
      }
    }
    return out;
  }, [people.data, users.data, contacts.data]);
}

export function PeoplePicker({ value, onChange, label, placeholder, id: idProp, autoFocus }: { value: EmailAddress[]; onChange: (v: EmailAddress[]) => void; label: string; placeholder?: string; id?: string; autoFocus?: boolean }) {
  const t = useTranslations("common");
  const dir = usePeopleDirectory();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const [nav, setNav] = useState(false);
  const auto = useId();
  const id = idProp ?? auto;
  const input = useRef<HTMLInputElement>(null);
  const hits = useMemo(() => {
    const s = q.trim().toLowerCase();
    const taken = new Set(value.map((v) => v.address.toLowerCase()));
    // ohne Eingabe: die relevantesten Personen (wie Outlook beim Klick ins Feld)
    if (!s) return dir.filter((p) => p.relevant && !taken.has(p.address.toLowerCase())).slice(0, 5);
    return dir.filter((p) => !taken.has(p.address.toLowerCase()) && (p.name?.toLowerCase().includes(s) || p.address.toLowerCase().includes(s))).slice(0, 8);
  }, [q, dir, value]);

  const add = (a: EmailAddress) => {
    if (!value.some((v) => v.address.toLowerCase() === a.address.toLowerCase())) onChange([...value, a]);
    setQ("");
    setHi(0);
    setNav(false);
  };
  const commitText = () => {
    const parts = q.split(/[;,]/).map(parseAddress).filter(Boolean) as EmailAddress[];
    if (parts.length) { onChange([...value, ...parts.filter((p) => !value.some((v) => v.address.toLowerCase() === p.address.toLowerCase()))]); setQ(""); return true; }
    return false;
  };

  return (
    <div className="ic-people" onClick={() => input.current?.focus()}>
      <label htmlFor={id} className="ic-sr">{label}</label>
      {value.map((v) => (
        <span key={v.address} className="ic-people-chip" title={v.address}>
          <Avatar name={v.name} email={v.address} size={18} />
          <span className="ic-ellipsis">{v.name && v.name !== v.address ? v.name : v.address}</span>
          <button type="button" aria-label={`${t("delete")}: ${v.name || v.address}`} onClick={(e) => { e.stopPropagation(); onChange(value.filter((x) => x !== v)); }}><X size={12} /></button>
        </span>
      ))}
      <input
        ref={input}
        id={id}
        autoFocus={autoFocus}
        role="combobox"
        aria-expanded={open && hits.length > 0}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        className="ic-people-input"
        value={q}
        placeholder={value.length ? undefined : placeholder}
        onChange={(e) => { setQ(e.target.value); setOpen(true); setHi(0); }}
        onFocus={() => setOpen(true)}
        onBlur={() => { setTimeout(() => setOpen(false), 150); commitText(); }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") { e.preventDefault(); setNav(true); setHi((h) => Math.min(h + 1, hits.length - 1)); }
          else if (e.key === "ArrowUp") { e.preventDefault(); setNav(true); setHi((h) => Math.max(h - 1, 0)); }
          else if (e.key === "Enter" || e.key === "," || e.key === ";" || (e.key === "Tab" && q)) {
            // Vorschläge ohne Eingabe nur nach Pfeiltaste übernehmen (Eingabe im leeren Feld sendet sonst ungewollt)
            if (hits[hi] && e.key !== "," && e.key !== ";" && (q || nav)) { e.preventDefault(); add(hits[hi]); }
            else if (q && commitText()) e.preventDefault();
          } else if (e.key === "Backspace" && !q && value.length) onChange(value.slice(0, -1));
          else if (e.key === "Escape") setOpen(false);
        }}
      />
      {open && hits.length > 0 && (
        <ul id={`${id}-list`} role="listbox" className="ic-menu ic-people-list">
          {hits.map((p, i) => (
            <li key={p.address} role="option" aria-selected={i === hi} className="ic-menuitem" onMouseDown={(e) => { e.preventDefault(); add(p); }} onMouseEnter={() => setHi(i)}>
              <Avatar name={p.name} email={p.address} size={24} />
              <span style={{ display: "flex", flexDirection: "column", lineHeight: 1.25, minWidth: 0 }}>
                <span className="ic-ellipsis">{p.name}</span>
                <span className="ic-label ic-ellipsis">{p.address}{p.hint ? ` · ${p.hint}` : ""}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

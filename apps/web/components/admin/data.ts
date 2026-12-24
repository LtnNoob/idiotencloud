"use client";
// Daten des Admin Centers: Verzeichnis (/users, /groups) und Laufwerke (/drives) aus der Graph.
import { useMemo } from "react";
import { useGraph, type Page } from "@/lib/graph";
import type { Drive, Group, User } from "@/lib/types";

export function useDirectory() {
  const users = useGraph<Page<User>>("/users?$top=999", { revalidateOnFocus: false });
  const groups = useGraph<Page<Group>>("/groups?$top=999", { revalidateOnFocus: false });
  const drives = useGraph<Page<Drive>>("/drives", { revalidateOnFocus: false });
  const personalByUser = useMemo(() => {
    const m = new Map<string, Drive>();
    for (const d of drives.data?.value ?? []) {
      const kind = d["@idiotencloud.driveType"] ?? d.driveType;
      if (kind !== "personal" && d.driveType !== "business") continue;
      const owner = d.owner?.user;
      if (owner?.id) m.set(owner.id, d);
      if (owner?.displayName) m.set(`name:${owner.displayName.toLowerCase()}`, d);
    }
    return m;
  }, [drives.data]);
  const spaces = useMemo(() => (drives.data?.value ?? []).filter((d) => (d["@idiotencloud.driveType"] ?? "") === "project" || d.driveType === "documentLibrary"), [drives.data]);
  const storage = useMemo(() => {
    let used = 0, total = 0, unknownTotal = false;
    for (const d of drives.data?.value ?? []) {
      used += d.quota?.used ?? 0;
      if (d.quota?.total) total += d.quota.total; else unknownTotal = true;
    }
    return { used, total: unknownTotal ? 0 : total };
  }, [drives.data]);
  const driveOf = (u: User) => personalByUser.get(u.id) ?? personalByUser.get(`name:${u.displayName.toLowerCase()}`);
  return { users, groups, drives, spaces, storage, driveOf };
}

export interface MailboxUsage { userPrincipalName: string; storageUsedInBytes: number | null; prohibitSendReceiveQuotaInBytes: number | null; itemCount: number | null }
export interface DriveUsage { ownerPrincipalName: string | null; "@idiotencloud.ownerId"?: string | null; storageUsedInBytes: number | null; storageAllocatedInBytes: number | null }
export interface Usage { used: number | null; total: number | null }

/**
 * Speicher je Benutzer aus den Berichten der Graph (wie Microsoft /reports/getMailboxUsageDetail und
 * getOneDriveUsageAccountDetail): Postfach aus Mailcow, Dateien aus OpenCloud. Nur für Admins (sonst 403).
 */
export function useUsage() {
  const mail = useGraph<{ value: MailboxUsage[] }>("/reports/getMailboxUsageDetail(period='D7')", { revalidateOnFocus: false, shouldRetryOnError: false });
  const files = useGraph<{ value: DriveUsage[] }>("/reports/getOneDriveUsageAccountDetail(period='D7')", { revalidateOnFocus: false, shouldRetryOnError: false });
  const byMail = useMemo(() => new Map((mail.data?.value ?? []).map((m) => [m.userPrincipalName.toLowerCase(), m])), [mail.data]);
  const byOwner = useMemo(() => {
    const m = new Map<string, DriveUsage>();
    for (const d of files.data?.value ?? []) {
      if (d["@idiotencloud.ownerId"]) m.set(d["@idiotencloud.ownerId"], d);
      if (d.ownerPrincipalName) m.set(d.ownerPrincipalName.toLowerCase(), d);
    }
    return m;
  }, [files.data]);
  const mailOf = (u: User): Usage | undefined => {
    const m = byMail.get((u.mail ?? u.userPrincipalName ?? "").toLowerCase());
    return m ? { used: m.storageUsedInBytes, total: m.prohibitSendReceiveQuotaInBytes } : undefined;
  };
  const filesOf = (u: User): Usage | undefined => {
    const d = byOwner.get(u.id) ?? byOwner.get((u.mail ?? u.userPrincipalName ?? "").toLowerCase());
    return d ? { used: d.storageUsedInBytes, total: d.storageAllocatedInBytes } : undefined;
  };
  const sum = (xs: { storageUsedInBytes: number | null }[] | undefined) => (xs ?? []).reduce((a, x) => a + (x.storageUsedInBytes ?? 0), 0);
  const denied = (mail.error as { status?: number } | undefined)?.status === 403;
  return { mail, files, mailOf, filesOf, totals: { mail: sum(mail.data?.value), files: sum(files.data?.value) }, available: !!mail.data || !!files.data, denied };
}

/** Mindestlänge der Kennwortrichtlinie im AD (Default Domain Policy: 14 Zeichen, Komplexität). */
export const PASSWORD_MIN = 14;

/** Zufallskennwort, das die AD-Richtlinie sicher erfüllt: 16 Zeichen, je mindestens ein Groß-, Kleinbuchstabe, Ziffer, Zeichen. */
export function generatePassword(length = 16) {
  const sets = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnpqrstuvwxyz", "23456789", "!$%&*?"];
  const all = sets.join("");
  const rnd = (n: number) => { const a = new Uint32Array(1); crypto.getRandomValues(a); return a[0] % n; };
  const chars = sets.map((s) => s[rnd(s.length)]);
  while (chars.length < length) chars.push(all[rnd(all.length)]);
  for (let i = chars.length - 1; i > 0; i--) { const j = rnd(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join("");
}

/** Erfüllt das Kennwort die AD-Richtlinie (Länge und drei von vier Zeichenarten)? */
export function passwordOk(pw: string) {
  const kinds = [/[A-Z]/, /[a-z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length;
  return pw.length >= PASSWORD_MIN && kinds >= 3;
}

/** Über die Graph pflegbare Gruppen: Rollen GR-FP-<lokalteil> (Funktionspostfächer); alle anderen pflegt das AD. */
export const isRoleGroup = (g: { displayName?: string | null }) => /^GR-FP-.+/i.test(g.displayName ?? "");

/** Füllstand: grün bis 60 %, gelb bis 85 %, rot darüber (Design-System UsageBar). */
export function usageColor(p: number) {
  return p >= 0.85 ? "hsl(var(--danger))" : p >= 0.6 ? "hsl(var(--warning))" : "hsl(var(--success))";
}

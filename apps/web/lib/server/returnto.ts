/** Nur relative Ziele innerhalb der Suite (kein offener Redirect). */
export function safeReturnTo(v: string | null | undefined): string {
  return v && v.startsWith("/") && !v.startsWith("//") && !v.startsWith("/\\") && !v.startsWith("/api/") ? v : "/";
}

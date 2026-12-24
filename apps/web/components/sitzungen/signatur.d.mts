// Typen zu signatur.mjs (gemeinsame Datei mit dem Begleiter, siehe dort).
export interface Signatur { kid: string; ts: number; nonce: string; sig: string }

export const PRAEFIX: string;
export const SIGNIERTE_OPS: string[];
export function b64u(bytes: Uint8Array | ArrayBuffer): string;
export function vonB64u(s: string): Uint8Array;
export function kanon(v: unknown): string;
export function sha256(eingabe: string | Uint8Array): Promise<string>;
export function schluesselBytes(schluessel: string): Uint8Array;
export function schluesselKennung(schluessel: string): Promise<string>;
export function fingerabdruck(kennung: string): string;
export function frageHash(daten: unknown): Promise<string>;
export function befehlFelder(op: string, c: Record<string, unknown>, zusatz?: { frage?: string }): Promise<Record<string, unknown>>;
export function signierText(u: { dev: string; kid: string; nonce: string; op: string; ts: number; f: Record<string, unknown> }): string;
export function signaturForm(s: unknown): boolean;
export function signiere(privaterSchluessel: CryptoKey, u: { dev: string; kid: string; op: string; f: Record<string, unknown>; ts?: number; nonce?: string }): Promise<Signatur>;
export function pruefe(schluessel: string, signierterText: string, sig: string): Promise<boolean>;

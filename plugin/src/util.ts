import diff from "fast-diff";
import type * as Y from "yjs";

export function b64enc(u8: Uint8Array): string {
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
}

export function b64dec(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function toHex(u8: Uint8Array): string {
  return Array.from(u8, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function fromHex(s: string): Uint8Array {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const buf = new Uint8Array(data).buffer as ArrayBuffer;
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", buf)));
}

export function newFileId(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(16)));
}

export function fastHash(s: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36) + ":" + s.length;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

const DIFF_LIMIT = 400_000;

export function applyTextDiff(ytext: Y.Text, next: string): boolean {
  const prev = ytext.toString();
  if (prev === next) return false;
  if (prev.length + next.length > DIFF_LIMIT) {
    let s = 0;
    const max = Math.min(prev.length, next.length);
    while (s < max && prev.charCodeAt(s) === next.charCodeAt(s)) s++;
    let e = 0;
    while (e < max - s && prev.charCodeAt(prev.length - 1 - e) === next.charCodeAt(next.length - 1 - e)) e++;
    if (prev.length - s - e > 0) ytext.delete(s, prev.length - s - e);
    if (next.length - s - e > 0) ytext.insert(s, next.slice(s, next.length - e));
    return true;
  }
  let pos = 0;
  for (const [op, text] of diff(prev, next)) {
    if (op === diff.EQUAL) pos += text.length;
    else if (op === diff.DELETE) ytext.delete(pos, text.length);
    else {
      ytext.insert(pos, text);
      pos += text.length;
    }
  }
  return true;
}

export function textChanges(prev: string, next: string): { from: number; to: number; insert: string }[] {
  const out: { from: number; to: number; insert: string }[] = [];
  let pos = 0;
  let pending: { from: number; to: number; insert: string } | null = null;
  const flush = () => {
    if (pending) out.push(pending);
    pending = null;
  };
  if (prev.length + next.length > DIFF_LIMIT) {
    let s = 0;
    const max = Math.min(prev.length, next.length);
    while (s < max && prev.charCodeAt(s) === next.charCodeAt(s)) s++;
    let e = 0;
    while (e < max - s && prev.charCodeAt(prev.length - 1 - e) === next.charCodeAt(next.length - 1 - e)) e++;
    return [{ from: s, to: prev.length - e, insert: next.slice(s, next.length - e) }];
  }
  for (const [op, text] of diff(prev, next)) {
    if (op === diff.EQUAL) {
      flush();
      pos += text.length;
    } else if (op === diff.DELETE) {
      pending ??= { from: pos, to: pos, insert: "" };
      pending.to += text.length;
      pos += text.length;
    } else {
      pending ??= { from: pos, to: pos, insert: "" };
      pending.insert += text;
    }
  }
  flush();
  return out;
}

import diff from "fast-diff";
import type * as YDoc from "yjs";

export function b64enc(bytes2: Uint8Array): string {
  let text5 = "";

  for (let i = 0; i < bytes2.length; i += 0x8000) text5 += String.fromCharCode(...bytes2.subarray(i, i + 0x8000));

  return btoa(text5);
}

export function b64dec(text4: string): Uint8Array {
  const bin = atob(text4);
  const out = new Uint8Array(bin.length);

  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);

  return out;
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (right) => right.toString(16).padStart(2, "0")).join("");
}

export function fromHex(text3: string): Uint8Array {
  const out = new Uint8Array(text3.length / 2);

  for (let i = 0; i < out.length; i++) out[i] = parseInt(text3.slice(i * 2, i * 2 + 2), 16);

  return out;
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const buf = new Uint8Array(data).buffer as ArrayBuffer;

  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", buf)));
}

export function newFileId(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(16)));
}

export function fastHash(text2: string): string {
  let hashOne = 0xdeadbeef;
  let hashTwo = 0x41c6ce57;

  for (let i = 0; i < text2.length; i++) {
    const change = text2.charCodeAt(i);

    hashOne = Math.imul(hashOne ^ change, 2654435761);
    hashTwo = Math.imul(hashTwo ^ change, 1597334677);
  }

  hashOne = Math.imul(hashOne ^ (hashOne >>> 16), 2246822507) ^ Math.imul(hashTwo ^ (hashTwo >>> 13), 3266489909);
  hashTwo = Math.imul(hashTwo ^ (hashTwo >>> 16), 2246822507) ^ Math.imul(hashOne ^ (hashOne >>> 13), 3266489909);

  return (4294967296 * (2097151 & hashTwo) + (hashOne >>> 0)).toString(36) + ":" + text2.length;
}

export function deepEqual(first: unknown, second: unknown): boolean {
  if (first === second) return true;

  if (typeof first !== "object" || typeof second !== "object" || first === null || second === null) return false;

  if (Array.isArray(first) !== Array.isArray(second)) return false;

  const keyA = Object.keys(first as object);
  const keyB = Object.keys(second as object);

  if (keyA.length !== keyB.length) return false;

  return keyA.every((key) => deepEqual((first as Record<string, unknown>)[key], (second as Record<string, unknown>)[key]));
}

const DIFF_LIMIT = 400_000;

/** Lengths of the common prefix and of the common suffix after it. */
function commonAffixes(prev: string, next: string): { head: number; tail: number } {
  const max = Math.min(prev.length, next.length);
  let head = 0;

  while (head < max && prev.charCodeAt(head) === next.charCodeAt(head)) head++;

  let tail = 0;

  while (tail < max - head && prev.charCodeAt(prev.length - 1 - tail) === next.charCodeAt(next.length - 1 - tail)) tail++;

  return { head, tail };
}

function applyOneEdit(ytext: YDoc.Text, prev: string, next: string): void {
  const { head, tail } = commonAffixes(prev, next);

  if (prev.length - head - tail > 0) ytext.delete(head, prev.length - head - tail);

  if (next.length - head - tail > 0) ytext.insert(head, next.slice(head, next.length - tail));
}

export function applyTextDiff(ytext: YDoc.Text, next: string): boolean {
  const prev = ytext.toString();

  if (prev === next) return false;

  if (prev.length + next.length > DIFF_LIMIT) {
    applyOneEdit(ytext, prev, next);

    return true;
  }

  let pos = 0;

  for (const [operation, text] of diff(prev, next)) {
    if (operation === diff.EQUAL) pos += text.length;
    else if (operation === diff.DELETE) ytext.delete(pos, text.length);
    else {
      ytext.insert(pos, text);
      pos += text.length;
    }
  }

  return true;
}

type TextChange = { from: number; to: number; insert: string };

export function textChanges(prev: string, next: string): TextChange[] {
  if (prev.length + next.length > DIFF_LIMIT) {
    const { head, tail } = commonAffixes(prev, next);

    return [{ from: head, to: prev.length - tail, insert: next.slice(head, next.length - tail) }];
  }

  const out: TextChange[] = [];
  let pos = 0;
  let pending: TextChange | null = null;
  const flush = () => {
    if (pending) out.push(pending);

    pending = null;
  };

  for (const [operation, text] of diff(prev, next)) {
    if (operation === diff.EQUAL) {
      flush();
      pos += text.length;
    } else if (operation === diff.DELETE) {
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

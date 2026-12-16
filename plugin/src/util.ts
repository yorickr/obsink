import diff from "fast-diff";
import type * as YDoc from "yjs";

export function b64enc(rawBytes: Uint8Array): string {
  let binaryString = "";

  for (let i = 0; i < rawBytes.length; i += 0x8000)
    binaryString += String.fromCharCode(...rawBytes.subarray(i, i + 0x8000));

  return btoa(binaryString);
}

export function b64dec(encodedText: string): Uint8Array {
  const bin = atob(encodedText);
  const out = new Uint8Array(bin.length);

  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);

  return out;
}

export function toHex(rawBytes: Uint8Array): string {
  return Array.from(rawBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function fromHex(hexText: string): Uint8Array {
  const out = new Uint8Array(hexText.length / 2);

  for (let i = 0; i < out.length; i++) out[i] = parseInt(hexText.slice(i * 2, i * 2 + 2), 16);

  return out;
}

export async function sha256Hex(rawBytes: Uint8Array): Promise<string> {
  const buf = new Uint8Array(rawBytes).buffer as ArrayBuffer;

  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", buf)));
}

export function newFileId(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(16)));
}

export function fastHash(inputText: string): string {
  let hashLow = 0xdeadbeef;
  let hashHigh = 0x41c6ce57;

  for (let i = 0; i < inputText.length; i++) {
    const change = inputText.charCodeAt(i);

    hashLow = Math.imul(hashLow ^ change, 2654435761);
    hashHigh = Math.imul(hashHigh ^ change, 1597334677);
  }

  hashLow = Math.imul(hashLow ^ (hashLow >>> 16), 2246822507) ^ Math.imul(hashHigh ^ (hashHigh >>> 13), 3266489909);
  hashHigh = Math.imul(hashHigh ^ (hashHigh >>> 16), 2246822507) ^ Math.imul(hashLow ^ (hashLow >>> 13), 3266489909);

  return (4294967296 * (2097151 & hashHigh) + (hashLow >>> 0)).toString(36) + ":" + inputText.length;
}

export function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;

  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) return false;

  if (Array.isArray(left) !== Array.isArray(right)) return false;

  const keysFirst = Object.keys(left as object);
  const keysSecond = Object.keys(right as object);

  if (keysFirst.length !== keysSecond.length) return false;

  return keysFirst.every((fieldKey) =>
    deepEqual((left as Record<string, unknown>)[fieldKey], (right as Record<string, unknown>)[fieldKey]),
  );
}

const DIFF_LIMIT = 400_000;

/** Lengths of the common prefix and of the common suffix after it. */
function commonAffixes(prev: string, next: string): { head: number; tail: number } {
  const max = Math.min(prev.length, next.length);
  let head = 0;

  while (head < max && prev.charCodeAt(head) === next.charCodeAt(head)) head++;

  let tail = 0;

  while (tail < max - head && prev.charCodeAt(prev.length - 1 - tail) === next.charCodeAt(next.length - 1 - tail))
    tail++;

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

  for (const [operation, diffText] of diff(prev, next)) {
    if (operation === diff.EQUAL) pos += diffText.length;
    else if (operation === diff.DELETE) ytext.delete(pos, diffText.length);
    else {
      ytext.insert(pos, diffText);
      pos += diffText.length;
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

  for (const [operation, diffText] of diff(prev, next)) {
    if (operation === diff.EQUAL) {
      flush();
      pos += diffText.length;
    } else if (operation === diff.DELETE) {
      pending ??= { from: pos, to: pos, insert: "" };
      pending.to += diffText.length;
      pos += diffText.length;
    } else {
      pending ??= { from: pos, to: pos, insert: "" };
      pending.insert += diffText;
    }
  }

  flush();

  return out;
}

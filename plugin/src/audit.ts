import type { Codec } from "./codec";
import { b64dec, b64enc } from "./util";

export type AuditKind = "conflict" | "rename" | "delete" | "restore" | "compact" | "error" | "resync";

export interface AuditFields {
  path?: string;
  doc?: string;
  seq?: number;
  upto?: number;
  other?: string;
  message?: string;
}

export interface AuditRow {
  id: number;
  time: number;
  device: string;
  kind: string;
  doc?: string;
  seq?: number;
  size?: number;
  payload?: string;
}

export interface AuditEntry {
  id: number;
  /** Server time in milliseconds. */
  time: number;
  device: string;
  deviceName: string;
  kind: string;
  path?: string;
  message?: string;
  doc?: string;
  seq?: number;
  upto?: number;
  size?: number;
  other?: string;
  otherDevice?: string;
  app?: string;
  /** The row is sealed and this device could not open it. */
  unreadable?: boolean;
}

export const AUDIT_QUEUE_LIMIT = 200;
const FIELD_MAX = 400;
const enc = new TextEncoder();
const dec = new TextDecoder();

export function sealAudit(codec: Codec, f: AuditFields, app: string | undefined): string {
  const clip = (s: string | undefined) => (s === undefined ? undefined : s.slice(0, FIELD_MAX));
  const body = { ...f, path: clip(f.path), message: clip(f.message), app: clip(app) };
  return b64enc(codec.seal("audit", "audit", enc.encode(JSON.stringify(body))));
}

/** Decrypts audit rows. A conflict names the device that last wrote the file it lost to. */
export function openAudit(codec: Codec, rows: AuditRow[], devices: { id: string; name: string }[]): AuditEntry[] {
  const names = new Map(devices.map((d) => [d.id, d.name]));
  const nameOf = (id: string) => names.get(id) ?? id;
  const writer = new Map<string, string>();
  for (const r of rows) if (r.kind === "index_put" && r.doc) writer.set(r.doc, r.device);
  return rows.map((r) => {
    const e: AuditEntry = { id: r.id, time: r.time * 1000, device: r.device, deviceName: nameOf(r.device), kind: r.kind };
    if (r.doc !== undefined) e.doc = r.doc;
    if (r.seq !== undefined) e.seq = r.seq;
    if (r.size !== undefined) e.size = r.size;
    if (r.payload !== undefined) {
      try {
        const p = JSON.parse(dec.decode(codec.open("audit", "audit", b64dec(r.payload))));
        for (const k of ["path", "message", "doc", "seq", "upto", "other", "app"] as const) if (p[k] !== undefined) (e as any)[k] = p[k];
        const w = e.other ? writer.get(e.other) : undefined;
        if (w) e.otherDevice = nameOf(w);
      } catch {
        e.unreadable = true;
      }
    }
    return e;
  });
}

export function auditText(e: AuditEntry): string {
  const parts = [new Date(e.time).toLocaleString(), e.deviceName, e.kind];
  if (e.path) parts.push(e.path);
  if (e.doc && !e.path) parts.push(e.doc);
  if (e.seq !== undefined) parts.push(`seq ${e.seq}`);
  if (e.size !== undefined) parts.push(`${e.size} bytes`);
  if (e.message) parts.push(e.message);
  if (e.otherDevice) parts.push(`other device ${e.otherDevice}`);
  if (e.unreadable) parts.push("(cannot decrypt)");
  return parts.join("  ");
}

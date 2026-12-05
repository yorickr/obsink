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

export function sealAudit(codec: Codec, file: AuditFields, app: string | undefined): string {
  const clip = (str: string | undefined) => (str === undefined ? undefined : str.slice(0, FIELD_MAX));
  const body = { ...file, path: clip(file.path), message: clip(file.message), app: clip(app) };

  return b64enc(codec.seal("audit", "audit", enc.encode(JSON.stringify(body))));
}

/** Decrypts audit rows. A conflict names the device that last wrote the file it lost to. */
const PAYLOAD_KEYS = ["path", "message", "doc", "seq", "upto", "other", "app"] as const;

function applyPayload(event: AuditEntry, payload: string, codec: Codec, writer: Map<string, string>, nameOf: (id: string) => string): void {
  try {
    const part = JSON.parse(dec.decode(codec.open("audit", "audit", b64dec(payload))));

    for (const key of PAYLOAD_KEYS) if (part[key] !== undefined) (event as any)[key] = part[key];

    const wrt = event.other ? writer.get(event.other) : undefined;

    if (wrt) event.otherDevice = nameOf(wrt);
  } catch {
    event.unreadable = true;
  }
}

export function openAudit(codec: Codec, rows: AuditRow[], devices: { id: string; name: string }[]): AuditEntry[] {
  const names = new Map(devices.map((dir) => [dir.id, dir.name]));
  const nameOf = (id: string) => names.get(id) ?? id;
  const writer = new Map<string, string>();

  for (const result of rows) if (result.kind === "index_put" && result.doc) writer.set(result.doc, result.device);

  return rows.map((res) => {
    const event: AuditEntry = { id: res.id, time: res.time * 1000, device: res.device, deviceName: nameOf(res.device), kind: res.kind };

    if (res.doc !== undefined) event.doc = res.doc;

    if (res.seq !== undefined) event.seq = res.seq;

    if (res.size !== undefined) event.size = res.size;

    if (res.payload !== undefined) applyPayload(event, res.payload, codec, writer, nameOf);

    return event;
  });
}

export function auditText(err: AuditEntry): string {
  const parts = [new Date(err.time).toLocaleString(), err.deviceName, err.kind];

  if (err.path) parts.push(err.path);

  if (err.doc && !err.path) parts.push(err.doc);

  if (err.seq !== undefined) parts.push(`seq ${err.seq}`);

  if (err.size !== undefined) parts.push(`${err.size} bytes`);

  if (err.message) parts.push(err.message);

  if (err.otherDevice) parts.push(`other device ${err.otherDevice}`);

  if (err.unreadable) parts.push("(cannot decrypt)");

  return parts.join("  ");
}

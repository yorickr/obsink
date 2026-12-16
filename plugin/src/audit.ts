import type { Codec } from "./codec";
import { AUDIT_FIELD_MAX } from "./protocol-constants";
import { b64dec, b64enc } from "./util";

export type AuditKind = "conflict" | "rename" | "delete" | "restore" | "compact" | "error" | "resync";

const SERVER_KINDS = [
  "push",
  "snapshot",
  "index_put",
  "path_conflict",
  "blob_put",
  "pair",
  "connect",
  "disconnect",
  "auth_ok",
  "auth_fail",
  "nonce_reuse",
  "reauth_fail",
  "oversize",
  "revoke",
];
const CLIENT_KINDS: AuditKind[] = ["conflict", "rename", "delete", "restore", "compact", "error", "resync"];
const KNOWN_KINDS = new Set<string>([...CLIENT_KINDS, ...SERVER_KINDS]);

export function isKnownKind(kind: string): boolean {
  return KNOWN_KINDS.has(kind);
}

export type AuditOrigin = "local";

export interface AuditFields {
  origin?: AuditOrigin;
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
  origin?: AuditOrigin;
  app?: string;
  /** The row is sealed and this device could not open it. */
  unreadable?: boolean;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export function sealAudit(codec: Codec, auditFields: AuditFields, app: string | undefined): string {
  const clip = (fieldText: string | undefined) =>
    fieldText === undefined ? undefined : Array.from(fieldText).slice(0, AUDIT_FIELD_MAX).join("");
  const body = { ...auditFields, path: clip(auditFields.path), message: clip(auditFields.message), app: clip(app) };

  return b64enc(codec.seal("audit", "audit", enc.encode(JSON.stringify(body))));
}

/** Decrypts audit rows. A conflict names the device that last wrote the file it lost to. */
const PAYLOAD_KEYS = ["path", "message", "doc", "seq", "upto", "other", "app", "origin"] as const;

function applyPayload(
  entry: AuditEntry,
  payload: string,
  codec: Codec,
  writer: Map<string, string>,
  nameOf: (id: string) => string,
): void {
  try {
    const part = JSON.parse(dec.decode(codec.open("audit", "audit", b64dec(payload))));

    for (const payloadKey of PAYLOAD_KEYS)
      if (part[payloadKey] !== undefined) (entry as any)[payloadKey] = part[payloadKey];

    const writerId = entry.other ? writer.get(entry.other) : undefined;

    if (writerId) entry.otherDevice = nameOf(writerId);
  } catch {
    entry.unreadable = true;
  }
}

export function openAudit(codec: Codec, rows: AuditRow[], devices: { id: string; name: string }[]): AuditEntry[] {
  const names = new Map(devices.map((device) => [device.id, device.name]));
  const nameOf = (id: string) => names.get(id) ?? id;
  const writer = new Map<string, string>();

  for (const row of rows) if (row.kind === "index_put" && row.doc) writer.set(row.doc, row.device);

  return rows.map((row) => {
    const entry: AuditEntry = {
      id: row.id,
      time: row.time * 1000,
      device: row.device,
      deviceName: nameOf(row.device),
      kind: row.kind,
    };

    if (row.doc !== undefined) entry.doc = row.doc;

    if (row.seq !== undefined) entry.seq = row.seq;

    if (row.size !== undefined) entry.size = row.size;

    if (row.payload !== undefined) applyPayload(entry, row.payload, codec, writer, nameOf);

    return entry;
  });
}

/** The newest local delete of each file, from entries that are newest first. */
export function localDeletions(entries: AuditEntry[]): Map<string, AuditEntry> {
  const deletions = new Map<string, AuditEntry>();

  for (const entry of entries) {
    if (entry.kind === "delete" && entry.origin === "local" && entry.doc && !deletions.has(entry.doc))
      deletions.set(entry.doc, entry);
  }

  return deletions;
}

export function auditText(entry: AuditEntry): string {
  const parts = [new Date(entry.time).toLocaleString(), entry.deviceName, entry.kind];

  if (entry.path) parts.push(entry.path);

  if (entry.doc && !entry.path) parts.push(entry.doc);

  if (entry.seq !== undefined) parts.push(`seq ${entry.seq}`);

  if (entry.size !== undefined) parts.push(`${entry.size} bytes`);

  if (entry.message) parts.push(entry.message);

  if (entry.otherDevice) parts.push(`other device ${entry.otherDevice}`);

  if (entry.unreadable) parts.push("(cannot decrypt)");

  return parts.join("  ");
}

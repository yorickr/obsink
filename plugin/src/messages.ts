import type { AuditRow } from "./audit";
import type { VersionInfo } from "./engine";
import type { FileType } from "./models";

/** An index entry as the server sends it. */
export interface WireEntry {
  file: string;
  type: FileType;
  path_key: string;
  meta: string;
  blob: string | null;
  deleted: boolean;
  rev?: number;
}

export interface WireBlobVersion {
  rev: number;
  blob: string;
  meta: string;
  created: number;
  size: number;
}

export type ServerMessage =
  | { t: "ready"; rev: number; epoch: string }
  | { t: "reauthed"; expires: number }
  | { t: "pong" }
  | { t: "update"; doc: string; seq: number; data: string }
  | { t: "snapshot"; doc: string; upto: number; data: string }
  | { t: "synced"; doc: string; seq: number; after?: number }
  | { t: "index"; rev: number; entries: WireEntry[] }
  | { t: "index_entry"; entry: WireEntry }
  | { t: "awareness"; from: string; data: string }
  | { t: "ack"; id: string; doc?: string; seq?: number; rev?: number }
  | { t: "reject"; id: string; reason: "path_conflict"; file: string }
  | { t: "versions"; id: string; doc: string; list: VersionInfo[] }
  | { t: "snapshot_data"; id: string; doc: string; upto: number; data: string }
  | { t: "blob_versions"; id: string; file: string; list: WireBlobVersion[] }
  | { t: "audit"; id: string; rows: AuditRow[]; devices: { id: string; name: string }[] }
  | { t: "error"; id: string; message: string };

export type ServerReply = Extract<ServerMessage, { id: string }>;

export type ServerMsgOf<K extends ServerMessage["t"]> = Extract<ServerMessage, { t: K }>;

export const SERVER_MESSAGE_TYPES = {
  ready: true,
  reauthed: true,
  pong: true,
  update: true,
  snapshot: true,
  synced: true,
  index: true,
  index_entry: true,
  awareness: true,
  ack: true,
  reject: true,
  versions: true,
  snapshot_data: true,
  blob_versions: true,
  audit: true,
  error: true,
} satisfies Record<ServerMessage["t"], true>;

/** Returns the reply with the wanted tag, and throws for any other reply. */
export function expectReply<K extends ServerReply["t"]>(reply: ServerReply, want: K, fallback: string): ServerMsgOf<K> {
  if (reply.t === want) return reply as ServerMsgOf<K>;

  throw new Error(reply.t === "error" ? reply.message : fallback);
}

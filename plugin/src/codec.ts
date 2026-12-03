export type SealKind = "update" | "snapshot" | "blob" | "meta" | "awareness" | "audit";

export interface Codec {
  seal(kind: SealKind, id: string, data: Uint8Array): Uint8Array;
  open(kind: SealKind, id: string, data: Uint8Array): Uint8Array;
  pathKey(path: string): string;
}

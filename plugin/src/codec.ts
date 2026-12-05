export type SealKind = "update" | "snapshot" | "blob" | "meta" | "awareness" | "audit";

export interface Codec {
  seal(sealKind: SealKind, id: string, plainBytes: Uint8Array): Uint8Array;
  open(sealKind: SealKind, id: string, sealedBytes: Uint8Array): Uint8Array;
  pathKey(path: string): string;
}

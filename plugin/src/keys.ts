/** The key prefixes of the per-file entries in the local store. */
export const PREFIX = {
  INDEX: "index:",
  CURSOR: "cur:",
  LAST_HASH: "lh:",
  STAT: "st:",
  SEEN: "sn:",
  PENDING_INDEX: "pidx:",
  STATE_VECTOR: "sv:",
  DIRTY: "dirty:",
  CONFLICT: "conflict:",
  FAILED: "fail:",
  BLOB_STATE: "bs:",
  BLOB_PENDING: "bup:",
  SNAPSHOT: "snap:",
  BASE: "base:",
  MANIFEST_VERSION: "mv:",
  PREV_REV: "prev:",
} as const;

export const META = {
  ENROLLED_AT: "meta:enrolledAt",
  INDEX_REV: "meta:indexRev",
  EPOCH: "meta:epoch",
  MIGRATED: "meta:migrated",
} as const;

export const AUTH_KEY = "auth:key";

export function dbName(namespace: string): string {
  return `obsink:${namespace}`;
}

/** The local storage name of a vault folder: the vault ID plus a hash of the folder path. Without a path (mobile) it is the vault ID. */
export async function folderNamespace(vaultId: string, basePath: string | undefined): Promise<string> {
  if (basePath === undefined) return vaultId;

  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(basePath)));

  return `${vaultId}-${Array.from(digest.slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function unprefix(storeKey: string, prefix: string): string {
  return storeKey.slice(prefix.length);
}

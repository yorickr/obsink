/** What a device does with its local file when another device deletes it. `keep` uploads the unsent edit again. */
export type RemoteDelete = "ignore" | "remove" | "keep";

export interface RemoteDeleteInput {
  /** The delete is newer than the saved entry. */
  newer: boolean;
  /** This device syncs the path. */
  synced: boolean;
  /** An index change of this file is not sent yet. */
  pending: boolean;
  /** The file was written or read on this device. */
  known: boolean;
  /** The file on the disk has a change that the relay does not have. */
  unsent: boolean;
}

export function remoteDelete({ newer, synced, pending, known, unsent }: RemoteDeleteInput): RemoteDelete {
  if (!newer || !synced || pending) return "ignore";

  if (unsent) return "keep";

  return known ? "remove" : "ignore";
}

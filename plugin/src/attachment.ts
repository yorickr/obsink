/** What a device does with an attachment when its file or its remote version changes. `download` also asks for
 *  the remote content, to fill in `same`. `aside` keeps the file as a conflict copy. `delete` is a file that was
 *  deleted on this device. */
export type AttachmentChange = "upload" | "download" | "adopt" | "aside" | "delete" | "wait";

export interface AttachmentChangeInput {
  /** The file is on the disk. */
  file: boolean;
  /** The file was written or read on this device. */
  synced: boolean;
  /** The relay has a version that this device did not write or read. */
  remote: boolean;
  /** The synced file has a change that the relay does not have. */
  edited: boolean;
  /** The file has the content of the remote version. Null until it is downloaded. */
  same: boolean | null;
}

export function attachmentChange({ file, synced, remote, edited, same }: AttachmentChangeInput): AttachmentChange {
  if (!file) {
    if (synced) return "delete";

    return remote ? "download" : "wait";
  }

  if (synced && !edited) return remote ? "download" : "wait";

  if (!remote) return "upload";

  if (same === null) return "download";

  return same ? "adopt" : "aside";
}

/** What a remote rename does with a local file at the new path. `replace` puts the renamed file in its place,
 *  because both have the same content. `stepAside` moves a synced file to a free name on this device only, until
 *  its own entry arrives. `merge` keeps the keys of both files. `aside` keeps the file as a conflict copy. */
export type RenameChange = "move" | "replace" | "stepAside" | "merge" | "aside";

export interface RenameChangeInput {
  /** The renamed file is on the disk, and another local file is at its new path. */
  target: boolean;
  /** Both files have the same content. */
  same: boolean;
  /** The relay has the local file at the new path, with no unsent index change. */
  synced: boolean;
  /** The two files are data or config files whose keys merge. */
  merges: boolean;
}

export function renameChange({ target, same, synced, merges }: RenameChangeInput): RenameChange {
  if (!target) return "move";

  if (same) return "replace";

  if (synced) return "stepAside";

  return merges ? "merge" : "aside";
}

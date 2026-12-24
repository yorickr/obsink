//! What a device does with an attachment when its file or its remote version changes, and with a local file that
//! a remote rename meets.

#[derive(Debug, PartialEq, Eq)]
pub enum AttachmentChange {
    Upload,
    /// Also asks for the remote content, to fill in `same`.
    Download,
    /// The file has the remote content already.
    Adopt,
    /// The file stays as a conflict copy and the remote version takes its path.
    Aside,
    /// The file was deleted on this device.
    Delete,
    Wait,
}

#[derive(Debug, Clone, Copy)]
pub struct AttachmentChangeInput {
    /// The file is on the disk.
    pub file: bool,
    /// The file was written or read on this device.
    pub synced: bool,
    /// The relay has a version that this device did not write or read.
    pub remote: bool,
    /// The synced file has a change that the relay does not have.
    pub edited: bool,
    /// The file has the content of the remote version. None until it is downloaded.
    pub same: Option<bool>,
}

pub fn attachment_change(input: AttachmentChangeInput) -> AttachmentChange {
    if !input.file {
        return if input.synced {
            AttachmentChange::Delete
        } else if input.remote {
            AttachmentChange::Download
        } else {
            AttachmentChange::Wait
        };
    }
    if input.synced && !input.edited {
        return if input.remote {
            AttachmentChange::Download
        } else {
            AttachmentChange::Wait
        };
    }
    if !input.remote {
        return AttachmentChange::Upload;
    }
    match input.same {
        None => AttachmentChange::Download,
        Some(true) => AttachmentChange::Adopt,
        Some(false) => AttachmentChange::Aside,
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum RenameChange {
    /// Only the renamed file moves.
    Move,
    /// The renamed file takes the place of the local file, which has the same content.
    Replace,
    /// The local file is synced. It moves to a free name on this device only, until its own entry arrives.
    StepAside,
    /// The keys of both files stay.
    Merge,
    /// The local file stays as a conflict copy.
    Aside,
}

#[derive(Debug, Clone, Copy)]
pub struct RenameChangeInput {
    /// The renamed file is on the disk, and another local file is at its new path.
    pub target: bool,
    /// Both files have the same content.
    pub same: bool,
    /// The relay has the local file at the new path, with no unsent index change.
    pub synced: bool,
    /// The two files are data or config files whose keys merge.
    pub merges: bool,
}

/// What a remote rename does with a local file at the new path.
pub fn rename_change(input: RenameChangeInput) -> RenameChange {
    if !input.target {
        RenameChange::Move
    } else if input.same {
        RenameChange::Replace
    } else if input.synced {
        RenameChange::StepAside
    } else if input.merges {
        RenameChange::Merge
    } else {
        RenameChange::Aside
    }
}

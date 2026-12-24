//! What a device does with an attachment when its file or its remote version changes.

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

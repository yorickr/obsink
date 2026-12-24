//! What a device does with its local file when another device deletes it.

#[derive(Debug, PartialEq, Eq)]
pub enum RemoteDelete {
    Ignore,
    Remove,
    /// The file stays and uploads its unsent edit again.
    Keep,
}

#[derive(Debug, Clone, Copy)]
pub struct RemoteDeleteInput {
    /// The delete is newer than the saved entry.
    pub newer: bool,
    /// This device syncs the path.
    pub synced: bool,
    /// An index change of this file is not sent yet.
    pub pending: bool,
    /// The file was written or read on this device.
    pub known: bool,
    /// The file on the disk has a change that the relay does not have.
    pub unsent: bool,
}

pub fn remote_delete(input: RemoteDeleteInput) -> RemoteDelete {
    if !input.newer || !input.synced || input.pending {
        RemoteDelete::Ignore
    } else if input.unsent {
        RemoteDelete::Keep
    } else if input.known {
        RemoteDelete::Remove
    } else {
        RemoteDelete::Ignore
    }
}

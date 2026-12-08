use crate::ids::FileType;
use serde::{Deserialize, Serialize};

/// The type of an index entry. A newer program can send a type that this one does not know.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum EntryType {
    Known(FileType),
    Unknown(String),
}

impl EntryType {
    pub fn as_str(&self) -> &str {
        match self {
            EntryType::Known(file_type) => file_type.as_str(),
            EntryType::Unknown(name) => name,
        }
    }
}

impl From<FileType> for EntryType {
    fn from(file_type: FileType) -> EntryType {
        EntryType::Known(file_type)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RejectReason {
    PathConflict,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Entry {
    pub file: String,
    #[serde(rename = "type")]
    pub kind: EntryType,
    pub path_key: String,
    pub meta: String,
    pub blob: Option<String>,
    pub deleted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rev: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct VersionInfo {
    pub upto: i64,
    pub created: i64,
    pub size: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BlobVersionInfo {
    pub rev: i64,
    pub blob: String,
    pub meta: String,
    pub created: i64,
    pub size: i64,
}

/// Kinds that a device may append with `audit_put`.
pub const AUDIT_CLIENT_KINDS: [&str; 7] = [
    "conflict", "rename", "delete", "restore", "compact", "error", "resync",
];

/// Largest `audit_put` payload, in bytes after base64 decoding.
pub const AUDIT_PAYLOAD_MAX: usize = 4096;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AuditRow {
    pub id: i64,
    pub time: i64,
    pub device: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doc: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AuditDevice {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum ClientMsg {
    Auth {
        session: String,
    },
    Reauth {
        session: String,
    },
    Pull {
        doc: String,
        after: i64,
    },
    Push {
        id: String,
        doc: String,
        data: String,
    },
    Snapshot {
        id: String,
        doc: String,
        upto: i64,
        data: String,
    },
    Versions {
        id: String,
        doc: String,
    },
    GetSnapshot {
        id: String,
        doc: String,
        upto: i64,
    },
    BlobVersions {
        id: String,
        file: String,
    },
    IndexPull {
        after: i64,
    },
    IndexPut {
        id: String,
        entry: Entry,
    },
    AuditPut {
        id: String,
        kind: String,
        payload: String,
    },
    AuditPull {
        id: String,
        after: i64,
        limit: i64,
    },
    Awareness {
        data: String,
    },
    Ping,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum ServerMsg {
    Ready {
        rev: i64,
        epoch: String,
    },
    Reauthed {
        expires: i64,
    },
    Update {
        doc: String,
        seq: i64,
        data: String,
    },
    Snapshot {
        doc: String,
        upto: i64,
        data: String,
    },
    Synced {
        doc: String,
        seq: i64,
    },
    Ack {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        doc: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        seq: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rev: Option<i64>,
    },
    Reject {
        id: String,
        reason: RejectReason,
        file: String,
    },
    Versions {
        id: String,
        doc: String,
        list: Vec<VersionInfo>,
    },
    SnapshotData {
        id: String,
        doc: String,
        upto: i64,
        data: String,
    },
    BlobVersions {
        id: String,
        file: String,
        list: Vec<BlobVersionInfo>,
    },
    Index {
        rev: i64,
        entries: Vec<Entry>,
    },
    IndexEntry {
        entry: Entry,
    },
    Audit {
        id: String,
        rows: Vec<AuditRow>,
        devices: Vec<AuditDevice>,
    },
    Awareness {
        from: String,
        data: String,
    },
    Error {
        id: String,
        message: String,
    },
    Pong,
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::Value;

    pub fn vectors() -> Value {
        let p = concat!(env!("CARGO_MANIFEST_DIR"), "/vectors/frames.json");
        serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
    }

    #[test]
    fn client_vectors_roundtrip() {
        for v in vectors()["client"].as_array().unwrap() {
            let m: ClientMsg = serde_json::from_value(v.clone()).unwrap();
            assert_eq!(&serde_json::to_value(&m).unwrap(), v);
        }
    }

    #[test]
    fn server_vectors_roundtrip() {
        for v in vectors()["server"].as_array().unwrap() {
            let m: ServerMsg = serde_json::from_value(v.clone()).unwrap();
            assert_eq!(&serde_json::to_value(&m).unwrap(), v);
        }
    }
}

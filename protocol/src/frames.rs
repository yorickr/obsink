use crate::ids::FileType;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::fmt;
use std::str::FromStr;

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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuditKind {
    Conflict,
    Rename,
    Delete,
    Restore,
    Compact,
    Error,
    Resync,
    Push,
    Snapshot,
    IndexPut,
    PathConflict,
    BlobPut,
    Pair,
    Connect,
    Disconnect,
    AuthOk,
    AuthFail,
    NonceReuse,
    ReauthFail,
    Oversize,
    Revoke,
}

impl AuditKind {
    pub const ALL: [AuditKind; 21] = [
        AuditKind::Conflict,
        AuditKind::Rename,
        AuditKind::Delete,
        AuditKind::Restore,
        AuditKind::Compact,
        AuditKind::Error,
        AuditKind::Resync,
        AuditKind::Push,
        AuditKind::Snapshot,
        AuditKind::IndexPut,
        AuditKind::PathConflict,
        AuditKind::BlobPut,
        AuditKind::Pair,
        AuditKind::Connect,
        AuditKind::Disconnect,
        AuditKind::AuthOk,
        AuditKind::AuthFail,
        AuditKind::NonceReuse,
        AuditKind::ReauthFail,
        AuditKind::Oversize,
        AuditKind::Revoke,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            AuditKind::Conflict => "conflict",
            AuditKind::Rename => "rename",
            AuditKind::Delete => "delete",
            AuditKind::Restore => "restore",
            AuditKind::Compact => "compact",
            AuditKind::Error => "error",
            AuditKind::Resync => "resync",
            AuditKind::Push => "push",
            AuditKind::Snapshot => "snapshot",
            AuditKind::IndexPut => "index_put",
            AuditKind::PathConflict => "path_conflict",
            AuditKind::BlobPut => "blob_put",
            AuditKind::Pair => "pair",
            AuditKind::Connect => "connect",
            AuditKind::Disconnect => "disconnect",
            AuditKind::AuthOk => "auth_ok",
            AuditKind::AuthFail => "auth_fail",
            AuditKind::NonceReuse => "nonce_reuse",
            AuditKind::ReauthFail => "reauth_fail",
            AuditKind::Oversize => "oversize",
            AuditKind::Revoke => "revoke",
        }
    }

    /// True for the kinds that a device may append with `audit_put`.
    pub fn is_client(self) -> bool {
        matches!(
            self,
            AuditKind::Conflict
                | AuditKind::Rename
                | AuditKind::Delete
                | AuditKind::Restore
                | AuditKind::Compact
                | AuditKind::Error
                | AuditKind::Resync
        )
    }
}

impl FromStr for AuditKind {
    type Err = String;

    fn from_str(name: &str) -> Result<AuditKind, String> {
        AuditKind::ALL
            .into_iter()
            .find(|kind| kind.as_str() == name)
            .ok_or_else(|| format!("unknown audit kind {name}"))
    }
}

impl fmt::Display for AuditKind {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl Serialize for AuditKind {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for AuditKind {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<AuditKind, D::Error> {
        String::deserialize(deserializer)?
            .parse()
            .map_err(serde::de::Error::custom)
    }
}

/// The kind of a stored audit row. A newer program can write a kind that this one does not know.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum RowKind {
    Known(AuditKind),
    Unknown(String),
}

impl fmt::Display for RowKind {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RowKind::Known(kind) => kind.fmt(formatter),
            RowKind::Unknown(name) => formatter.write_str(name),
        }
    }
}

/// Largest `audit_put` payload, in bytes after base64 decoding.
pub const AUDIT_PAYLOAD_MAX: usize = 4096;
/// Most audit events that a device holds before it sends them.
pub const AUDIT_QUEUE_LIMIT: usize = 200;
/// Most characters of one text field of an audit event.
pub const AUDIT_FIELD_MAX: usize = 400;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AuditRow {
    pub id: i64,
    pub time: i64,
    pub device: String,
    pub kind: RowKind,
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
        kind: AuditKind,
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
    fn audit_kind_wire_names() {
        for kind in AuditKind::ALL {
            assert_eq!(serde_json::to_value(kind).unwrap(), kind.as_str());
            assert_eq!(kind.as_str().parse::<AuditKind>(), Ok(kind));
        }
        let client: Vec<&str> = AuditKind::ALL
            .into_iter()
            .filter(|kind| kind.is_client())
            .map(AuditKind::as_str)
            .collect();
        assert_eq!(
            client,
            ["conflict", "rename", "delete", "restore", "compact", "error", "resync"]
        );
        assert!("nonsense".parse::<AuditKind>().is_err());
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

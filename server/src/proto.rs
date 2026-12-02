use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Entry {
    pub file: String,
    #[serde(rename = "type")]
    pub kind: String,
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
    IndexPull {
        after: i64,
    },
    IndexPut {
        id: String,
        entry: Entry,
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
        reason: String,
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
    Index {
        rev: i64,
        entries: Vec<Entry>,
    },
    IndexEntry {
        entry: Entry,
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

pub fn is_hex(s: &str, len: usize) -> bool {
    s.len() == len
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn valid_entry(e: &Entry) -> Result<(), &'static str> {
    if !is_hex(&e.file, 32) {
        return Err("bad file id");
    }
    if !matches!(
        e.kind.as_str(),
        "note" | "canvas" | "data" | "blob" | "config"
    ) {
        return Err("bad type");
    }
    if !is_hex(&e.path_key, 64) {
        return Err("bad path key");
    }
    if e.blob.as_ref().is_some_and(|b| !is_hex(b, 64)) {
        return Err("bad blob hash");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn vectors() -> Value {
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../protocol/vectors/frames.json"
        );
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

    #[test]
    fn entry_validation() {
        let v = &vectors()["client"][8]["entry"];
        let mut e: Entry = serde_json::from_value(v.clone()).unwrap();
        assert!(valid_entry(&e).is_ok());
        e.path_key = "ABC".into();
        assert!(valid_entry(&e).is_err());
    }
}

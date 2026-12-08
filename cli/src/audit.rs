use std::collections::HashMap;

use obsink_protocol::frames::{AuditDevice, AuditKind, AuditRow, RowKind};
use obsink_protocol::time::fmt_utc;
use serde::Serialize;
use serde_json::Value;

use crate::crypto::{Codec, Kind};
use crate::transport::{b64d, b64e};

pub const QUEUE_LIMIT: usize = 200;
const FIELD_MAX: usize = 400;
const AUDIT_ID: &str = "audit";

/// Where a delete came from.
#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Origin {
    Local,
}

/// The sealed part of a client audit event.
#[derive(Default, Serialize)]
pub struct Fields {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doc: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upto: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub other: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<Origin>,
}

fn clip(field_text: Option<String>) -> Option<String> {
    field_text.map(|field_text| field_text.chars().take(FIELD_MAX).collect())
}

pub fn seal(codec: &Codec, mut file: Fields) -> String {
    file.path = clip(file.path);
    file.message = clip(file.message);
    file.app = clip(file.app);
    let body = serde_json::to_vec(&file).expect("serializable");
    b64e(&codec.seal(Kind::Audit, AUDIT_ID, &body))
}

#[derive(Debug, Clone)]
pub struct Entry {
    pub id: i64,
    pub time: i64,
    pub device: String,
    pub device_name: String,
    pub kind: AuditKind,
    pub path: Option<String>,
    pub message: Option<String>,
    pub doc: Option<String>,
    pub seq: Option<i64>,
    pub upto: Option<i64>,
    pub size: Option<i64>,
    pub other: Option<String>,
    pub other_device: Option<String>,
    pub app: Option<String>,
    pub unreadable: bool,
}

impl Entry {
    /// The fields that the server stores in the clear.
    fn from_row(row: AuditRow, kind: AuditKind, name_of: impl Fn(&str) -> String) -> Entry {
        Entry {
            id: row.id,
            time: row.time,
            device_name: name_of(&row.device),
            device: row.device,
            kind,
            doc: row.doc,
            seq: row.seq,
            size: row.size,
            path: None,
            message: None,
            upto: None,
            other: None,
            other_device: None,
            app: None,
            unreadable: false,
        }
    }
}

/// Decrypts audit rows. Skips a row of an unknown kind. A conflict names the device that last wrote the file it lost to.
pub fn open_rows(codec: &Codec, rows: Vec<AuditRow>, devices: &[AuditDevice]) -> Vec<Entry> {
    let names: HashMap<&str, &str> = devices
        .iter()
        .map(|dir| (dir.id.as_str(), dir.name.as_str()))
        .collect();
    let name_of = |id: &str| {
        names
            .get(id)
            .map_or_else(|| id.to_string(), |n| n.to_string())
    };
    let mut writer: HashMap<String, String> = HashMap::new();
    for row in &rows {
        if row.kind == RowKind::Known(AuditKind::IndexPut)
            && let Some(doc) = &row.doc
        {
            writer.insert(doc.clone(), row.device.clone());
        }
    }
    rows.into_iter()
        .filter_map(|row| {
            let &RowKind::Known(kind) = &row.kind else {
                return None;
            };
            let payload = row.payload.clone();
            let mut entry = Entry::from_row(row, kind, name_of);
            if let Some(pth) = payload {
                let opened = b64d(&pth)
                    .ok()
                    .and_then(|raw| codec.open(Kind::Audit, AUDIT_ID, &raw).ok())
                    .and_then(|plain| serde_json::from_slice::<Value>(&plain).ok());
                match opened {
                    Some(value) => {
                        let string_field = |field_name: &str| value.get(field_name).and_then(Value::as_str).map(str::to_string);
                        let n = |field_name: &str| value.get(field_name).and_then(Value::as_i64);
                        entry.path = string_field("path");
                        entry.message = string_field("message");
                        entry.doc = string_field("doc").or(entry.doc);
                        entry.seq = n("seq").or(entry.seq);
                        entry.upto = n("upto");
                        entry.other = string_field("other");
                        entry.app = string_field("app");
                        entry.other_device = entry
                            .other
                            .as_ref()
                            .and_then(|out| writer.get(out))
                            .map(|dir| name_of(dir));
                    }
                    None => entry.unreadable = true,
                }
            }
            Some(entry)
        })
        .collect()
}

pub fn line(entry: &Entry) -> String {
    let mut parts = vec![fmt_utc(entry.time), entry.device_name.clone(), entry.kind.to_string()];
    if let Some(entry_path) = &entry.path {
        parts.push(entry_path.clone());
    } else if let Some(doc_id) = &entry.doc {
        parts.push(doc_id.clone());
    }
    if let Some(seq) = entry.seq {
        parts.push(format!("seq {seq}"));
    }
    if let Some(upto) = entry.upto {
        parts.push(format!("upto {upto}"));
    }
    if let Some(size) = entry.size {
        parts.push(format!("{size} bytes"));
    }
    if let Some(message) = &entry.message {
        parts.push(message.clone());
    }
    if let Some(other_device) = &entry.other_device {
        parts.push(format!("other device {other_device}"));
    }
    if entry.unreadable {
        parts.push("(cannot decrypt)".into());
    }
    parts.join("  ")
}

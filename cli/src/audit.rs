use std::collections::HashMap;

use obsink_protocol::frames::{AuditDevice, AuditRow};
use obsink_protocol::time::fmt_utc;
use serde::Serialize;
use serde_json::Value;

use crate::crypto::{Codec, Kind};
use crate::transport::{b64d, b64e};

pub const QUEUE_LIMIT: usize = 200;
const FIELD_MAX: usize = 400;
const AUDIT_ID: &str = "audit";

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
}

fn clip(s: Option<String>) -> Option<String> {
    s.map(|s| s.chars().take(FIELD_MAX).collect())
}

pub fn seal(codec: &Codec, mut f: Fields) -> String {
    f.path = clip(f.path);
    f.message = clip(f.message);
    f.app = clip(f.app);
    let body = serde_json::to_vec(&f).expect("serializable");
    b64e(&codec.seal(Kind::Audit, AUDIT_ID, &body))
}

#[derive(Debug, Clone, Default)]
pub struct Entry {
    pub id: i64,
    pub time: i64,
    pub device: String,
    pub device_name: String,
    pub kind: String,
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

/// Decrypts audit rows. A conflict names the device that last wrote the file it lost to.
pub fn open_rows(codec: &Codec, rows: Vec<AuditRow>, devices: &[AuditDevice]) -> Vec<Entry> {
    let names: HashMap<&str, &str> = devices
        .iter()
        .map(|d| (d.id.as_str(), d.name.as_str()))
        .collect();
    let name_of = |id: &str| {
        names
            .get(id)
            .map_or_else(|| id.to_string(), |n| n.to_string())
    };
    let mut writer: HashMap<String, String> = HashMap::new();
    for r in &rows {
        if r.kind == "index_put"
            && let Some(doc) = &r.doc
        {
            writer.insert(doc.clone(), r.device.clone());
        }
    }
    rows.into_iter()
        .map(|r| {
            let mut e = Entry {
                id: r.id,
                time: r.time,
                device_name: name_of(&r.device),
                device: r.device,
                kind: r.kind,
                doc: r.doc,
                seq: r.seq,
                size: r.size,
                ..Entry::default()
            };
            if let Some(p) = r.payload {
                let opened = b64d(&p)
                    .ok()
                    .and_then(|raw| codec.open(Kind::Audit, AUDIT_ID, &raw).ok())
                    .and_then(|plain| serde_json::from_slice::<Value>(&plain).ok());
                match opened {
                    Some(v) => {
                        let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
                        let n = |k: &str| v.get(k).and_then(Value::as_i64);
                        e.path = s("path");
                        e.message = s("message");
                        e.doc = s("doc").or(e.doc);
                        e.seq = n("seq").or(e.seq);
                        e.upto = n("upto");
                        e.other = s("other");
                        e.app = s("app");
                        e.other_device = e
                            .other
                            .as_ref()
                            .and_then(|o| writer.get(o))
                            .map(|d| name_of(d));
                    }
                    None => e.unreadable = true,
                }
            }
            e
        })
        .collect()
}

pub fn line(e: &Entry) -> String {
    let mut parts = vec![fmt_utc(e.time), e.device_name.clone(), e.kind.clone()];
    if let Some(p) = &e.path {
        parts.push(p.clone());
    } else if let Some(d) = &e.doc {
        parts.push(d.clone());
    }
    if let Some(s) = e.seq {
        parts.push(format!("seq {s}"));
    }
    if let Some(u) = e.upto {
        parts.push(format!("upto {u}"));
    }
    if let Some(s) = e.size {
        parts.push(format!("{s} bytes"));
    }
    if let Some(m) = &e.message {
        parts.push(m.clone());
    }
    if let Some(o) = &e.other_device {
        parts.push(format!("other device {o}"));
    }
    if e.unreadable {
        parts.push("(cannot decrypt)".into());
    }
    parts.join("  ")
}

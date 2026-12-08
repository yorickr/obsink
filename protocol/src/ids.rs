use crate::frames::{Entry, EntryType};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use sha2::{Digest, Sha256};

/// Hex length of a file ID (16 bytes).
pub const FILE_ID_HEX: usize = 32;
/// Hex length of a SHA-256 hash: blob hash and path key.
pub const HASH_HEX: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileType {
    Note,
    Canvas,
    Data,
    Blob,
    Config,
}

impl FileType {
    pub fn as_str(self) -> &'static str {
        match self {
            FileType::Note => "note",
            FileType::Canvas => "canvas",
            FileType::Data => "data",
            FileType::Blob => "blob",
            FileType::Config => "config",
        }
    }

    pub fn parse(type_name: &str) -> Option<FileType> {
        Some(match type_name {
            "note" => FileType::Note,
            "canvas" => FileType::Canvas,
            "data" => FileType::Data,
            "blob" => FileType::Blob,
            "config" => FileType::Config,
            _ => return None,
        })
    }

    pub fn is_doc(self) -> bool {
        self != FileType::Blob
    }
}

impl Serialize for FileType {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for FileType {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<FileType, D::Error> {
        let name = String::deserialize(deserializer)?;
        FileType::parse(&name)
            .ok_or_else(|| serde::de::Error::custom(format!("unknown file type {name}")))
    }
}

pub fn is_hex(hex_text: &str, len: usize) -> bool {
    hex_text.len() == len
        && hex_text.bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn valid_entry(entry: &Entry) -> Result<(), &'static str> {
    if !is_hex(&entry.file, FILE_ID_HEX) {
        return Err("bad file id");
    }
    if matches!(entry.kind, EntryType::Unknown(_)) {
        return Err("bad type");
    }
    if !is_hex(&entry.path_key, HASH_HEX) {
        return Err("bad path key");
    }
    if entry.blob.as_ref().is_some_and(|blob| !is_hex(blob, HASH_HEX)) {
        return Err("bad blob hash");
    }
    Ok(())
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

pub fn new_file_id() -> String {
    hex::encode(rand::random::<[u8; FILE_ID_HEX / 2]>())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frames::tests::vectors;

    #[test]
    fn file_type_serde() {
        assert_eq!(serde_json::to_string(&FileType::Blob).unwrap(), "\"blob\"");
        assert!(serde_json::from_str::<FileType>("\"folder\"").is_err());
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

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::{Map, Value};
use yrs::any::Number;
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{
    Any, Doc, GetString, Map as _, MapRef, OffsetKind, Options, Out, ReadTxn, StateVector, Text,
    TextRef, Transact, TransactionMut, Update,
};

pub type Obj = Map<String, Value>;

pub const LOCAL: &str = "local";
pub const REMOTE: &str = "remote";
pub const RESTORE: &str = "restore";

const DIFF_LIMIT: usize = 400_000;

pub fn new_doc() -> Doc {
    Doc::with_options(Options {
        offset_kind: OffsetKind::Utf16,
        ..Options::default()
    })
}

pub fn new_doc_for_client(client_id: u64) -> Doc {
    Doc::with_options(Options {
        client_id: yrs::block::ClientID::new(client_id),
        offset_kind: OffsetKind::Utf16,
        ..Options::default()
    })
}

/// Runs `f` and tells whether it changed the document.
pub fn detect_change(doc: &Doc, edit: impl FnOnce()) -> bool {
    let flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let file_two = flag.clone();
    let sub = doc.observe_update_v1("detect", move |_, _| {
        file_two.store(true, std::sync::atomic::Ordering::SeqCst)
    });
    edit();
    drop(sub);
    flag.load(std::sync::atomic::Ordering::SeqCst)
}

pub fn doc_sv(doc: &Doc) -> StateVector {
    doc.transact().state_vector()
}

/// Client ids that have blocks in this update.
pub fn update_clients(update: &[u8]) -> Vec<u64> {
    match Update::decode_v1(update) {
        Ok(url) => url
            .state_vector_lower()
            .iter()
            .map(|(client, _)| client.get())
            .collect(),
        Err(_) => Vec::new(),
    }
}

/// Raises `acked` to the document state for the given remote clients.
pub fn sv_advance_for(acked: &[u8], doc: &Doc, clients: &[u64], skip: u64) -> Vec<u8> {
    let mut merged = sv_decode(acked);
    let cur = doc_sv(doc);
    for client in clients {
        if *client == skip {
            continue;
        }
        let id = yrs::block::ClientID::new(*client);
        let clock = cur.get(&id);
        if clock > merged.get(&id) {
            merged.set_max(id, clock);
        }
    }
    merged.encode_v1()
}

pub fn utf16_len(text: &str) -> u32 {
    text.encode_utf16().count() as u32
}

pub fn cmp_utf16(first: &str, second: &str) -> std::cmp::Ordering {
    first.encode_utf16().cmp(second.encode_utf16())
}

fn norm_f64(value: f64) -> Value {
    if value.is_finite() && value.fract() == 0.0 && value.abs() <= 9007199254740991.0 {
        Value::from(value as i64)
    } else {
        serde_json::Number::from_f64(value).map_or(Value::Null, Value::Number)
    }
}

/// Makes numbers look like JS numbers: integral floats become integers.
pub fn norm_number(number: &serde_json::Number) -> Value {
    if number.is_i64() || number.is_u64() {
        Value::Number(number.clone())
    } else {
        norm_f64(number.as_f64().unwrap_or(0.0))
    }
}

fn is_array_index(key: &str) -> Option<u64> {
    if key.is_empty()
        || key.len() > 10
        || (key.len() > 1 && key.starts_with('0'))
        || !key.bytes().all(|buf| buf.is_ascii_digit())
    {
        return None;
    }
    let index: u64 = key.parse().ok()?;
    (index < 4_294_967_295).then_some(index)
}

/// Puts keys in the order JS gives an object: integer-like keys ascending, then the rest in insertion order.
pub fn js_order(value: Value) -> Value {
    match value {
        Value::Object(fields) => {
            let mut ints: Vec<(u64, String, Value)> = Vec::new();
            let mut rest: Vec<(String, Value)> = Vec::new();
            for (key, value) in fields {
                let value = js_order(value);
                match is_array_index(&key) {
                    Some(n) => ints.push((n, key, value)),
                    None => rest.push((key, value)),
                }
            }
            ints.sort_by_key(|x| x.0);
            let mut out = Map::new();
            for (_, key, value) in ints {
                out.insert(key, value);
            }
            for (key, value) in rest {
                out.insert(key, value);
            }
            Value::Object(out)
        }
        Value::Array(first) => Value::Array(first.into_iter().map(js_order).collect()),
        Value::Number(n) => norm_number(&n),
        other => other,
    }
}

pub fn any_to_json(any: &Any) -> Value {
    match any {
        Any::Null | Any::Undefined => Value::Null,
        Any::Bool(second) => Value::Bool(*second),
        Any::Number(Number::Int(i)) => Value::from(*i),
        Any::Number(Number::Float(file)) => norm_f64(*file),
        Any::String(text) => Value::String(text.to_string()),
        Any::Buffer(_) => Value::Null,
        Any::Array(items) => Value::Array(items.iter().map(any_to_json).collect()),
        Any::Map(fields) => {
            let mut keys: Vec<&String> = fields.keys().collect();
            keys.sort_by(|any, second| cmp_utf16(any, second));
            Value::Object(
                keys.into_iter()
                    .map(|key| (key.clone(), any_to_json(&fields[key])))
                    .collect(),
            )
        }
    }
}

pub fn json_to_any(value: &Value) -> Any {
    match value {
        Value::Null => Any::Null,
        Value::Bool(bytes) => Any::Bool(*bytes),
        Value::Number(n) => match norm_number(n) {
            Value::Number(other_num) if other_num.is_i64() => Any::Number(Number::Int(other_num.as_i64().unwrap())),
            Value::Number(other_num) => Any::Number(Number::Float(other_num.as_f64().unwrap_or(0.0))),
            _ => Any::Null,
        },
        Value::String(text) => Any::String(Arc::from(text.as_str())),
        Value::Array(first) => Any::Array(first.iter().map(json_to_any).collect::<Vec<_>>().into()),
        Value::Object(other) => {
            let fields: HashMap<String, Any> =
                other.iter().map(|(key, value)| (key.clone(), json_to_any(value))).collect();
            Any::Map(Arc::new(fields))
        }
    }
}

pub fn out_to_json<T: ReadTxn>(transaction: &T, out: &Out) -> Value {
    match out {
        Out::Any(first) => any_to_json(first),
        Out::YMap(inner) => Value::Object(map_to_object(transaction, inner)),
        _ => Value::Null,
    }
}

pub fn map_to_object<T: ReadTxn>(transaction: &T, map: &MapRef) -> Obj {
    let mut out = Map::new();
    for (key, value) in map.iter(transaction) {
        out.insert(key.to_string(), out_to_json(transaction, &value));
    }
    out
}

/// Applies a minimal text edit so that a small change stays a small update.
pub fn apply_text_diff(transaction: &mut TransactionMut, text: &TextRef, next: &str) -> bool {
    let prev = text.get_string(transaction);
    if prev == next {
        return false;
    }
    if prev.len() + next.len() > DIFF_LIMIT {
        let old_chars: Vec<char> = prev.chars().collect();
        let new_chars: Vec<char> = next.chars().collect();
        let max = old_chars.len().min(new_chars.len());
        let mut prefix = 0;
        while prefix < max && old_chars[prefix] == new_chars[prefix] {
            prefix += 1;
        }
        let mut suffix = 0;
        while suffix < max - prefix && old_chars[old_chars.len() - 1 - suffix] == new_chars[new_chars.len() - 1 - suffix] {
            suffix += 1;
        }
        let del: String = old_chars[prefix..old_chars.len() - suffix].iter().collect();
        let ins: String = new_chars[prefix..new_chars.len() - suffix].iter().collect();
        let start: u32 = old_chars[..prefix].iter().map(|chr| chr.len_utf16() as u32).sum();
        if !del.is_empty() {
            text.remove_range(transaction, start, utf16_len(&del));
        }
        if !ins.is_empty() {
            text.insert(transaction, start, &ins);
        }
        return true;
    }
    let mut pos = 0u32;
    for chunk in dissimilar::diff(&prev, next) {
        match chunk {
            dissimilar::Chunk::Equal(removed) => pos += utf16_len(removed),
            dissimilar::Chunk::Delete(removed) => text.remove_range(transaction, pos, utf16_len(removed)),
            dissimilar::Chunk::Insert(removed) => {
                text.insert(transaction, pos, removed);
                pos += utf16_len(removed);
            }
        }
    }
    true
}

pub fn sv_bytes(doc: &Doc) -> Vec<u8> {
    doc.transact().state_vector().encode_v1()
}

pub fn empty_sv() -> Vec<u8> {
    StateVector::default().encode_v1()
}

pub fn sv_decode(bytes: &[u8]) -> StateVector {
    StateVector::decode_v1(bytes).unwrap_or_default()
}

pub fn sv_merge(bytes: &[u8], data: &StateVector) -> Vec<u8> {
    let mut vector = sv_decode(bytes);
    vector.merge(data.clone());
    vector.encode_v1()
}

pub fn update_sv(update: &[u8]) -> StateVector {
    Update::decode_v1(update)
        .map(|url| url.state_vector())
        .unwrap_or_default()
}

pub fn apply_update(doc: &Doc, update: &[u8], origin: &str) -> Result<(), String> {
    let url = Update::decode_v1(update).map_err(|error| error.to_string())?;
    let mut transaction = doc.transact_mut_with(origin);
    transaction.apply_update(url).map_err(|error| error.to_string())
}

pub fn encode_full(doc: &Doc) -> Vec<u8> {
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

pub fn encode_diff(doc: &Doc, since: &[u8]) -> Vec<u8> {
    doc.transact().encode_state_as_update_v1(&sv_decode(since))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf16_offsets_with_emoji() {
        let doc = new_doc();
        let t = doc.get_or_insert_text("body");
        {
            let mut transaction = doc.transact_mut_with(LOCAL);
            apply_text_diff(&mut transaction, &t, "a😀b");
        }
        {
            let mut transaction = doc.transact_mut_with(LOCAL);
            apply_text_diff(&mut transaction, &t, "a😀xb");
        }
        let transaction = doc.transact();
        assert_eq!(t.get_string(&transaction), "a😀xb");
        assert_eq!(t.len(&transaction), 5);
    }

    #[test]
    fn small_edit_is_small_update() {
        let doc = new_doc();
        let t = doc.get_or_insert_text("body");
        let big: String = "line of text\n".repeat(500);
        {
            let mut transaction = doc.transact_mut_with(LOCAL);
            apply_text_diff(&mut transaction, &t, &big);
        }
        let sv = doc.transact().state_vector().encode_v1();
        {
            let mut transaction = doc.transact_mut_with(LOCAL);
            let next = big.replacen("text", "TEXT!", 1);
            apply_text_diff(&mut transaction, &t, &next);
        }
        assert!(encode_diff(&doc, &sv).len() < 60);
    }

    #[test]
    fn combining_characters_roundtrip() {
        let doc = new_doc();
        let t = doc.get_or_insert_text("body");
        let a = "cafe\u{301} 👨‍👩‍👧 𝄞";
        let b = "cafe\u{301} 👨‍👩‍👧 𝄞 end";
        for s in [a, b, "𝄞"] {
            let mut transaction = doc.transact_mut_with(LOCAL);
            apply_text_diff(&mut transaction, &t, s);
            drop(transaction);
            assert_eq!(t.get_string(&doc.transact()), s);
        }
    }

    #[test]
    fn js_key_order() {
        let v: Value = serde_json::from_str(r#"{"b":1,"10":2,"2":3,"a":4}"#).unwrap();
        let keys: Vec<String> = js_order(v).as_object().unwrap().keys().cloned().collect();
        assert_eq!(keys, ["2", "10", "b", "a"]);
    }
}

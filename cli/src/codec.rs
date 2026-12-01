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
pub fn detect_change(doc: &Doc, f: impl FnOnce()) -> bool {
    let flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let f2 = flag.clone();
    let sub = doc.observe_update_v1("detect", move |_, _| {
        f2.store(true, std::sync::atomic::Ordering::SeqCst)
    });
    f();
    drop(sub);
    flag.load(std::sync::atomic::Ordering::SeqCst)
}

pub fn doc_sv(doc: &Doc) -> StateVector {
    doc.transact().state_vector()
}

/// Client ids that have blocks in this update.
pub fn update_clients(update: &[u8]) -> Vec<u64> {
    match Update::decode_v1(update) {
        Ok(u) => u
            .state_vector_lower()
            .iter()
            .map(|(c, _)| c.get())
            .collect(),
        Err(_) => Vec::new(),
    }
}

/// Raises `acked` to the document state for the given remote clients.
pub fn sv_advance_for(acked: &[u8], doc: &Doc, clients: &[u64], skip: u64) -> Vec<u8> {
    let mut a = sv_decode(acked);
    let cur = doc_sv(doc);
    for c in clients {
        if *c == skip {
            continue;
        }
        let id = yrs::block::ClientID::new(*c);
        let n = cur.get(&id);
        if n > a.get(&id) {
            a.set_max(id, n);
        }
    }
    a.encode_v1()
}

pub fn utf16_len(s: &str) -> u32 {
    s.encode_utf16().count() as u32
}

pub fn cmp_utf16(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn norm_f64(f: f64) -> Value {
    if f.is_finite() && f.fract() == 0.0 && f.abs() <= 9007199254740991.0 {
        Value::from(f as i64)
    } else {
        serde_json::Number::from_f64(f).map_or(Value::Null, Value::Number)
    }
}

/// Makes numbers look like JS numbers: integral floats become integers.
pub fn norm_number(n: &serde_json::Number) -> Value {
    if n.is_i64() || n.is_u64() {
        Value::Number(n.clone())
    } else {
        norm_f64(n.as_f64().unwrap_or(0.0))
    }
}

fn is_array_index(k: &str) -> Option<u64> {
    if k.is_empty()
        || k.len() > 10
        || (k.len() > 1 && k.starts_with('0'))
        || !k.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let n: u64 = k.parse().ok()?;
    (n < 4_294_967_295).then_some(n)
}

/// Puts keys in the order JS gives an object: integer-like keys ascending, then the rest in insertion order.
pub fn js_order(v: Value) -> Value {
    match v {
        Value::Object(o) => {
            let mut ints: Vec<(u64, String, Value)> = Vec::new();
            let mut rest: Vec<(String, Value)> = Vec::new();
            for (k, v) in o {
                let v = js_order(v);
                match is_array_index(&k) {
                    Some(n) => ints.push((n, k, v)),
                    None => rest.push((k, v)),
                }
            }
            ints.sort_by_key(|x| x.0);
            let mut out = Map::new();
            for (_, k, v) in ints {
                out.insert(k, v);
            }
            for (k, v) in rest {
                out.insert(k, v);
            }
            Value::Object(out)
        }
        Value::Array(a) => Value::Array(a.into_iter().map(js_order).collect()),
        Value::Number(n) => norm_number(&n),
        other => other,
    }
}

pub fn any_to_json(a: &Any) -> Value {
    match a {
        Any::Null | Any::Undefined => Value::Null,
        Any::Bool(b) => Value::Bool(*b),
        Any::Number(Number::Int(i)) => Value::from(*i),
        Any::Number(Number::Float(f)) => norm_f64(*f),
        Any::String(s) => Value::String(s.to_string()),
        Any::Buffer(_) => Value::Null,
        Any::Array(items) => Value::Array(items.iter().map(any_to_json).collect()),
        Any::Map(m) => {
            let mut keys: Vec<&String> = m.keys().collect();
            keys.sort_by(|a, b| cmp_utf16(a, b));
            Value::Object(
                keys.into_iter()
                    .map(|k| (k.clone(), any_to_json(&m[k])))
                    .collect(),
            )
        }
    }
}

pub fn json_to_any(v: &Value) -> Any {
    match v {
        Value::Null => Any::Null,
        Value::Bool(b) => Any::Bool(*b),
        Value::Number(n) => match norm_number(n) {
            Value::Number(n2) if n2.is_i64() => Any::Number(Number::Int(n2.as_i64().unwrap())),
            Value::Number(n2) => Any::Number(Number::Float(n2.as_f64().unwrap_or(0.0))),
            _ => Any::Null,
        },
        Value::String(s) => Any::String(Arc::from(s.as_str())),
        Value::Array(a) => Any::Array(a.iter().map(json_to_any).collect::<Vec<_>>().into()),
        Value::Object(o) => {
            let m: HashMap<String, Any> =
                o.iter().map(|(k, v)| (k.clone(), json_to_any(v))).collect();
            Any::Map(Arc::new(m))
        }
    }
}

pub fn out_to_json<T: ReadTxn>(txn: &T, out: &Out) -> Value {
    match out {
        Out::Any(a) => any_to_json(a),
        Out::YMap(m) => Value::Object(map_to_object(txn, m)),
        _ => Value::Null,
    }
}

pub fn map_to_object<T: ReadTxn>(txn: &T, map: &MapRef) -> Obj {
    let mut out = Map::new();
    for (k, v) in map.iter(txn) {
        out.insert(k.to_string(), out_to_json(txn, &v));
    }
    out
}

/// Applies a minimal text edit so that a small change stays a small update.
pub fn apply_text_diff(txn: &mut TransactionMut, text: &TextRef, next: &str) -> bool {
    let prev = text.get_string(txn);
    if prev == next {
        return false;
    }
    if prev.len() + next.len() > DIFF_LIMIT {
        let p: Vec<char> = prev.chars().collect();
        let n: Vec<char> = next.chars().collect();
        let max = p.len().min(n.len());
        let mut s = 0;
        while s < max && p[s] == n[s] {
            s += 1;
        }
        let mut e = 0;
        while e < max - s && p[p.len() - 1 - e] == n[n.len() - 1 - e] {
            e += 1;
        }
        let del: String = p[s..p.len() - e].iter().collect();
        let ins: String = n[s..n.len() - e].iter().collect();
        let start: u32 = p[..s].iter().map(|c| c.len_utf16() as u32).sum();
        if !del.is_empty() {
            text.remove_range(txn, start, utf16_len(&del));
        }
        if !ins.is_empty() {
            text.insert(txn, start, &ins);
        }
        return true;
    }
    let mut pos = 0u32;
    for chunk in dissimilar::diff(&prev, next) {
        match chunk {
            dissimilar::Chunk::Equal(t) => pos += utf16_len(t),
            dissimilar::Chunk::Delete(t) => text.remove_range(txn, pos, utf16_len(t)),
            dissimilar::Chunk::Insert(t) => {
                text.insert(txn, pos, t);
                pos += utf16_len(t);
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

pub fn sv_decode(b: &[u8]) -> StateVector {
    StateVector::decode_v1(b).unwrap_or_default()
}

pub fn sv_merge(a: &[u8], b: &StateVector) -> Vec<u8> {
    let mut m = sv_decode(a);
    m.merge(b.clone());
    m.encode_v1()
}

pub fn update_sv(update: &[u8]) -> StateVector {
    Update::decode_v1(update)
        .map(|u| u.state_vector())
        .unwrap_or_default()
}

pub fn apply_update(doc: &Doc, update: &[u8], origin: &str) -> Result<(), String> {
    let u = Update::decode_v1(update).map_err(|e| e.to_string())?;
    let mut txn = doc.transact_mut_with(origin);
    txn.apply_update(u).map_err(|e| e.to_string())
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
            let mut txn = doc.transact_mut_with(LOCAL);
            apply_text_diff(&mut txn, &t, "a😀b");
        }
        {
            let mut txn = doc.transact_mut_with(LOCAL);
            apply_text_diff(&mut txn, &t, "a😀xb");
        }
        let txn = doc.transact();
        assert_eq!(t.get_string(&txn), "a😀xb");
        assert_eq!(t.len(&txn), 5);
    }

    #[test]
    fn small_edit_is_small_update() {
        let doc = new_doc();
        let t = doc.get_or_insert_text("body");
        let big: String = "line of text\n".repeat(500);
        {
            let mut txn = doc.transact_mut_with(LOCAL);
            apply_text_diff(&mut txn, &t, &big);
        }
        let sv = doc.transact().state_vector().encode_v1();
        {
            let mut txn = doc.transact_mut_with(LOCAL);
            let next = big.replacen("text", "TEXT!", 1);
            apply_text_diff(&mut txn, &t, &next);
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
            let mut txn = doc.transact_mut_with(LOCAL);
            apply_text_diff(&mut txn, &t, s);
            drop(txn);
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

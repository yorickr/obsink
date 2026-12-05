use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;
use yaml_splice::render::{EmitOptions, render_value};
use yaml_splice::{EditOptions, FieldEdit, Mapping, edit_yaml_with};
use yrs::{
    Array, ArrayRef, Doc, GetString, Map, MapPrelim, MapRef, Out, ReadTxn, Transact, TransactionMut,
};

use crate::codec::{
    Obj, any_to_json, apply_text_diff, cmp_utf16, js_order, json_to_any, map_to_object,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Md,
    Canvas,
    Json,
    Yaml,
    Text,
}

fn is_obj(v: &Value) -> bool {
    v.is_object()
}

// ---------- map <-> object ----------

pub fn json_equal(a: &Value, b: &Value) -> bool {
    a == b
}

pub fn sync_object_into_map(txn: &mut TransactionMut, map: &MapRef, obj: &Obj) {
    let existing: Vec<String> = map.keys(txn).map(|k| k.to_string()).collect();
    for k in existing {
        if !obj.contains_key(&k) {
            map.remove(txn, &k);
        }
    }
    for (k, v) in obj {
        let cur = map.get(txn, k);
        if let Value::Object(o) = v {
            if let Some(Out::YMap(m)) = cur {
                sync_object_into_map(txn, &m, o);
            } else {
                let m = map.insert(txn, k.as_str(), MapPrelim::default());
                sync_object_into_map(txn, &m, o);
            }
        } else {
            let same = matches!(&cur, Some(Out::Any(a)) if json_equal(&any_to_json(a), v));
            if !same {
                map.insert(txn, k.as_str(), json_to_any(v));
            }
        }
    }
}

pub fn order_like(value: &Value, hint: Option<&Value>, top_order: &[String]) -> Value {
    let Value::Object(obj) = value else {
        return value.clone();
    };
    let empty = Obj::new();
    let h = match hint {
        Some(Value::Object(h)) => h,
        _ => &empty,
    };
    let mut out = Obj::new();
    for k in h.keys() {
        if let Some(v) = obj.get(k) {
            out.insert(k.clone(), order_like(v, h.get(k), &[]));
        }
    }
    for k in top_order {
        if let Some(v) = obj.get(k)
            && !out.contains_key(k)
        {
            out.insert(k.clone(), order_like(v, None, &[]));
        }
    }
    let mut rest: Vec<&String> = obj.keys().filter(|k| !out.contains_key(*k)).collect();
    rest.sort_by(|a, b| cmp_utf16(a, b));
    for k in rest {
        out.insert(k.clone(), order_like(&obj[k], None, &[]));
    }
    js_order(Value::Object(out))
}

fn array_strings<T: ReadTxn>(txn: &T, arr: &ArrayRef) -> Vec<String> {
    arr.iter(txn)
        .filter_map(|o| match o {
            Out::Any(yrs::Any::String(s)) => Some(s.to_string()),
            _ => None,
        })
        .collect()
}

fn sync_order(txn: &mut TransactionMut, arr: &ArrayRef, keys: &[String]) {
    let mut have = std::collections::HashSet::new();
    let len = arr.len(txn);
    for i in (0..len).rev() {
        let k = match arr.get(txn, i) {
            Some(Out::Any(yrs::Any::String(s))) => s.to_string(),
            _ => String::new(),
        };
        if !keys.contains(&k) || have.contains(&k) {
            arr.remove_range(txn, i, 1);
        } else {
            have.insert(k);
        }
    }
    for k in keys {
        if !have.contains(k) {
            arr.push_back(txn, yrs::Any::String(k.as_str().into()));
        }
    }
}

fn set_root(txn: &mut TransactionMut, map: &MapRef, v: &Value) {
    match v {
        Value::Object(o) => {
            map.remove(txn, "$set");
            map.remove(txn, "$root");
            sync_object_into_map(txn, map, o);
        }
        Value::Array(a) if a.iter().all(|x| x.is_string()) => {
            let others: Vec<String> = map
                .keys(txn)
                .filter(|k| *k != "$set")
                .map(|k| k.to_string())
                .collect();
            for k in others {
                map.remove(txn, &k);
            }
            let set = match map.get(txn, "$set") {
                Some(Out::YMap(m)) => m,
                _ => map.insert(txn, "$set", MapPrelim::default()),
            };
            let want: Vec<&str> = a.iter().filter_map(|x| x.as_str()).collect();
            let have: Vec<String> = set.keys(txn).map(|k| k.to_string()).collect();
            for k in have {
                if !want.contains(&k.as_str()) {
                    set.remove(txn, &k);
                }
            }
            for k in want {
                if set.get(txn, k).is_none() {
                    set.insert(txn, k, yrs::Any::Bool(true));
                }
            }
        }
        _ => {
            let others: Vec<String> = map
                .keys(txn)
                .filter(|k| *k != "$root")
                .map(|k| k.to_string())
                .collect();
            for k in others {
                map.remove(txn, &k);
            }
            let same = matches!(map.get(txn, "$root"), Some(Out::Any(a)) if any_to_json(&a) == *v);
            if !same {
                map.insert(txn, "$root", json_to_any(v));
            }
        }
    }
}

fn get_root<T: ReadTxn>(
    txn: &T,
    map: &MapRef,
    hint: Option<&Value>,
    top_order: &[String],
) -> Value {
    if let Some(Out::YMap(set)) = map.get(txn, "$set") {
        let keys: Vec<String> = set.keys(txn).map(|k| k.to_string()).collect();
        let h: Vec<String> = match hint {
            Some(Value::Array(a)) => a
                .iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect(),
            _ => Vec::new(),
        };
        let mut out: Vec<String> = h.iter().filter(|k| keys.contains(k)).cloned().collect();
        let mut rest: Vec<String> = keys.into_iter().filter(|k| !h.contains(k)).collect();
        rest.sort_by(|a, b| cmp_utf16(a, b));
        out.extend(rest);
        return Value::Array(out.into_iter().map(Value::String).collect());
    }
    if let Some(Out::Any(a)) = map.get(txn, "$root") {
        return any_to_json(&a);
    }
    order_like(&Value::Object(map_to_object(txn, map)), hint, top_order)
}

// ---------- YAML ----------

#[derive(Debug, Clone, Copy)]
pub struct ParseError;

pub fn parse_yaml(text: &str) -> Result<Value, ParseError> {
    use yaml_rust2::{Yaml, YamlLoader};
    fn conv(y: &Yaml) -> Result<Value, ParseError> {
        Ok(match y {
            Yaml::Null | Yaml::Alias(_) => Value::Null,
            Yaml::Boolean(b) => Value::Bool(*b),
            Yaml::Integer(i) => Value::from(*i),
            Yaml::Real(s) => match s.parse::<f64>() {
                Ok(f) if f.is_finite() => {
                    crate::codec::norm_number(&serde_json::Number::from_f64(f).ok_or(ParseError)?)
                }
                _ => Value::String(s.clone()),
            },
            Yaml::String(s) => Value::String(s.clone()),
            Yaml::Array(a) => Value::Array(a.iter().map(conv).collect::<Result<_, _>>()?),
            Yaml::Hash(h) => {
                let mut m = Obj::new();
                for (k, v) in h {
                    let key = match k {
                        Yaml::String(s) => s.clone(),
                        Yaml::Integer(i) => i.to_string(),
                        Yaml::Real(s) => s.clone(),
                        Yaml::Boolean(b) => b.to_string(),
                        Yaml::Null => "null".into(),
                        _ => return Err(ParseError),
                    };
                    m.insert(key, conv(v)?);
                }
                Value::Object(m)
            }
            Yaml::BadValue => return Err(ParseError),
        })
    }
    let docs = YamlLoader::load_from_str(text).map_err(|_| ParseError)?;
    match docs.len() {
        0 => Ok(Value::Null),
        1 => Ok(js_order(conv(&docs[0])?)),
        _ => Err(ParseError),
    }
}

fn to_ys(v: &Value) -> yaml_splice::Value {
    match v {
        Value::Null => yaml_splice::Value::Null,
        Value::Bool(b) => yaml_splice::Value::Bool(*b),
        Value::Number(n) => match n.as_i64() {
            Some(i) => yaml_splice::Value::Int(i),
            None => yaml_splice::Value::Float(n.as_f64().unwrap_or(0.0)),
        },
        Value::String(s) => yaml_splice::Value::Str(s.clone()),
        Value::Array(a) => yaml_splice::Value::Seq(a.iter().map(to_ys).collect()),
        Value::Object(o) => {
            let mut m = Mapping::new();
            for (k, v) in o {
                m.insert(k.clone(), to_ys(v));
            }
            yaml_splice::Value::Map(m)
        }
    }
}

fn yaml_fresh(v: &Value) -> String {
    let ys = to_ys(v);
    render_value(&ys, EmitOptions::default())
        .or_else(|_| render_value(&ys, EmitOptions::line_width_0()))
        .unwrap_or_else(|_| format!("{v}\n"))
}

pub fn patch_yaml(inner_hint: Option<&str>, obj: &Obj) -> String {
    let fresh = || {
        if obj.is_empty() {
            String::new()
        } else {
            yaml_fresh(&Value::Object(obj.clone()))
        }
    };
    let Some(hint) = inner_hint.filter(|h| !h.is_empty()) else {
        return fresh();
    };
    let Ok(Value::Object(cur)) = parse_yaml(hint) else {
        return yaml_fresh(&Value::Object(obj.clone()));
    };
    let mut edits = Vec::new();
    for k in cur.keys() {
        if !obj.contains_key(k) {
            edits.push(FieldEdit::Remove { key: k.clone() });
        }
    }
    for (k, v) in obj {
        if cur.get(k) != Some(v) {
            edits.push(FieldEdit::Set {
                key: k.clone(),
                value: to_ys(v),
            });
        }
    }
    match edit_yaml_with(
        hint.as_bytes(),
        &edits,
        &EditOptions::default().case_sensitive(true),
    ) {
        Ok(o) => {
            let out = String::from_utf8(o.bytes).unwrap_or_default();
            if out.ends_with('\n') || out.is_empty() {
                out
            } else {
                out + "\n"
            }
        }
        Err(_) => yaml_fresh(&Value::Object(obj.clone())),
    }
}

// ---------- notes ----------

pub struct NoteSplit {
    pub fm: Option<Obj>,
    pub fm_len: usize,
    pub inner: String,
    pub body: String,
}

static FM_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)^---[ \t]*\r?\n(?:(.*?)\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)").unwrap()
});

pub fn split_note(text: &str) -> NoteSplit {
    let plain = || NoteSplit {
        fm: None,
        fm_len: 0,
        inner: String::new(),
        body: text.to_string(),
    };
    let Some(m) = FM_RE.captures(text) else {
        return plain();
    };
    let whole = m.get(0).unwrap();
    let inner = m.get(1).map_or("", |x| x.as_str()).to_string();
    let rest = text[whole.end()..].to_string();
    if inner.trim().is_empty() {
        return NoteSplit {
            fm: Some(Obj::new()),
            fm_len: whole.end(),
            inner,
            body: rest,
        };
    }
    match parse_yaml(&inner) {
        Ok(Value::Null) => NoteSplit {
            fm: Some(Obj::new()),
            fm_len: whole.end(),
            inner,
            body: rest,
        },
        Ok(Value::Object(o)) => NoteSplit {
            fm: Some(o),
            fm_len: whole.end(),
            inner,
            body: rest,
        },
        _ => plain(),
    }
}

pub fn note_fm_block(doc: &Doc, current_block: &str) -> String {
    let (fm_map, fm_order) = (
        doc.get_or_insert_map("fm"),
        doc.get_or_insert_array("fmOrder"),
    );
    let txn = doc.transact();
    let obj = map_to_object(&txn, &fm_map);
    let order = array_strings(&txn, &fm_order);
    drop(txn);
    let hint = if current_block.is_empty() {
        None
    } else {
        Some(split_note(current_block))
    };
    if let Some(h) = &hint
        && h.fm.as_ref() == Some(&obj)
    {
        return current_block.to_string();
    }
    if obj.is_empty() {
        return String::new();
    }
    let hint_fm = hint.as_ref().and_then(|h| h.fm.clone()).map(Value::Object);
    let ordered = order_like(&Value::Object(obj), hint_fm.as_ref(), &order);
    let Value::Object(ordered) = ordered else {
        unreachable!()
    };
    let inner_hint = hint
        .as_ref()
        .filter(|h| h.fm.is_some())
        .map(|h| h.inner.as_str());
    format!("---\n{}---\n", patch_yaml(inner_hint, &ordered))
}

fn apply_note(doc: &Doc, text: &str, origin: &str) -> bool {
    let s = split_note(text);
    let fm_obj = s.fm.clone().unwrap_or_default();
    let keys: Vec<String> = fm_obj.keys().cloned().collect();
    let (fm_map, fm_order, body) = (
        doc.get_or_insert_map("fm"),
        doc.get_or_insert_array("fmOrder"),
        doc.get_or_insert_text("body"),
    );
    let mut txn = doc.transact_mut_with(origin);
    sync_object_into_map(&mut txn, &fm_map, &fm_obj);
    sync_order(&mut txn, &fm_order, &keys);
    apply_text_diff(&mut txn, &body, &s.body);
    true
}

fn render_note(doc: &Doc, hint: Option<&str>) -> String {
    let cur = hint.map_or(String::new(), |h| h[..split_note(h).fm_len].to_string());
    let body_ref = doc.get_or_insert_text("body");
    let body = body_ref.get_string(&doc.transact());
    note_fm_block(doc, &cur) + &body
}

// ---------- canvas ----------

fn apply_canvas(doc: &Doc, raw: &str, origin: &str) -> bool {
    let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(raw).map(js_order) else {
        return false;
    };
    let mut rest = obj.clone();
    let nodes = rest.remove("nodes");
    let edges = rest.remove("edges");
    let (nodes_map, edges_map, meta_map) = (
        doc.get_or_insert_map("nodes"),
        doc.get_or_insert_map("edges"),
        doc.get_or_insert_map("meta"),
    );
    let mut txn = doc.transact_mut_with(origin);
    for (map, list) in [(nodes_map, nodes), (edges_map, edges)] {
        let mut ids = std::collections::HashSet::new();
        if let Some(Value::Array(items)) = list {
            for item in items {
                let Value::Object(o) = &item else { continue };
                let Some(Value::String(id)) = o.get("id") else {
                    continue;
                };
                ids.insert(id.clone());
                let m = match map.get(&txn, id) {
                    Some(Out::YMap(m)) => m,
                    _ => map.insert(&mut txn, id.as_str(), MapPrelim::default()),
                };
                sync_object_into_map(&mut txn, &m, o);
            }
        }
        let have: Vec<String> = map.keys(&txn).map(|k| k.to_string()).collect();
        for k in have {
            if !ids.contains(&k) {
                map.remove(&mut txn, &k);
            }
        }
    }
    sync_object_into_map(&mut txn, &meta_map, &rest);
    true
}

fn render_canvas(doc: &Doc, hint: Option<&str>) -> String {
    let h: Value = hint
        .and_then(|t| serde_json::from_str::<Value>(t).ok())
        .map(js_order)
        .filter(is_obj)
        .unwrap_or(Value::Object(Obj::new()));
    let (nodes_map, edges_map, meta_map) = (
        doc.get_or_insert_map("nodes"),
        doc.get_or_insert_map("edges"),
        doc.get_or_insert_map("meta"),
    );
    let txn = doc.transact();
    let list = |name: &str| -> Vec<Value> {
        let map = if name == "nodes" {
            &nodes_map
        } else {
            &edges_map
        };
        let hint_arr: Vec<Value> = match h.get(name) {
            Some(Value::Array(a)) => a.clone(),
            _ => Vec::new(),
        };
        let hint_ids: Vec<Option<String>> = hint_arr
            .iter()
            .map(|x| x.get("id").and_then(|i| i.as_str()).map(String::from))
            .collect();
        let ids: Vec<String> = map.keys(&txn).map(|k| k.to_string()).collect();
        let mut ordered: Vec<String> = hint_ids
            .iter()
            .flatten()
            .filter(|i| ids.contains(i))
            .cloned()
            .collect();
        let mut rest: Vec<String> = ids
            .iter()
            .filter(|i| !hint_ids.contains(&Some((*i).clone())))
            .cloned()
            .collect();
        rest.sort_by(|a, b| cmp_utf16(a, b));
        ordered.extend(rest);
        ordered
            .into_iter()
            .map(|id| {
                let hn = hint_arr
                    .iter()
                    .find(|x| x.get("id").and_then(|i| i.as_str()) == Some(id.as_str()));
                let obj = match map.get(&txn, &id) {
                    Some(Out::YMap(m)) => map_to_object(&txn, &m),
                    _ => Obj::new(),
                };
                order_like(&Value::Object(obj), hn, &[])
            })
            .collect()
    };
    let meta = order_like(
        &Value::Object(map_to_object(&txn, &meta_map)),
        Some(&h),
        &[],
    );
    let line = |items: Vec<Value>| -> String {
        if items.is_empty() {
            String::new()
        } else {
            let body: Vec<String> = items
                .iter()
                .map(|n| format!("\t\t{}", serde_json::to_string(n).unwrap()))
                .collect();
            format!("\n{}\n\t", body.join(",\n"))
        }
    };
    let mut parts = vec![
        format!("\t\"nodes\":[{}]", line(list("nodes"))),
        format!("\t\"edges\":[{}]", line(list("edges"))),
    ];
    if let Value::Object(m) = meta {
        for (k, v) in m {
            parts.push(format!(
                "\t{}:{}",
                serde_json::to_string(&k).unwrap(),
                serde_json::to_string(&v).unwrap()
            ));
        }
    }
    format!("{{\n{}\n}}", parts.join(",\n"))
}

// ---------- json / yaml data ----------

fn parse_data(format: Format, raw: &str) -> Result<Value, ParseError> {
    match format {
        Format::Json => {
            if raw.trim().is_empty() {
                Ok(Value::Object(Obj::new()))
            } else {
                serde_json::from_str::<Value>(raw)
                    .map(js_order)
                    .map_err(|_| ParseError)
            }
        }
        _ => match parse_yaml(raw)? {
            Value::Null => Ok(Value::Object(Obj::new())),
            v => Ok(v),
        },
    }
}

fn apply_data(doc: &Doc, format: Format, raw: &str, origin: &str) -> bool {
    let Ok(v) = parse_data(format, raw) else {
        return false;
    };
    let keys: Vec<String> = v
        .as_object()
        .map(|o| o.keys().cloned().collect())
        .unwrap_or_default();
    let (root, root_order) = (
        doc.get_or_insert_map("root"),
        doc.get_or_insert_array("rootOrder"),
    );
    let mut txn = doc.transact_mut_with(origin);
    set_root(&mut txn, &root, &v);
    sync_order(&mut txn, &root_order, &keys);
    true
}

fn indent_of(hint: Option<&str>) -> Vec<u8> {
    static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[\[{]\r?\n([ \t]+)\S").unwrap());
    match hint {
        None | Some("") => b"  ".to_vec(),
        Some(h) => match RE.captures(h) {
            Some(m) => m[1].as_bytes().iter().take(10).copied().collect(),
            None if h.contains('\n') => b"  ".to_vec(),
            None => Vec::new(),
        },
    }
}

struct JsFormatter<'a>(serde_json::ser::PrettyFormatter<'a>);

impl serde_json::ser::Formatter for JsFormatter<'_> {
    fn begin_array<W: ?Sized + std::io::Write>(&mut self, w: &mut W) -> std::io::Result<()> {
        self.0.begin_array(w)
    }
    fn end_array<W: ?Sized + std::io::Write>(&mut self, w: &mut W) -> std::io::Result<()> {
        self.0.end_array(w)
    }
    fn begin_array_value<W: ?Sized + std::io::Write>(
        &mut self,
        w: &mut W,
        first: bool,
    ) -> std::io::Result<()> {
        self.0.begin_array_value(w, first)
    }
    fn end_array_value<W: ?Sized + std::io::Write>(&mut self, w: &mut W) -> std::io::Result<()> {
        self.0.end_array_value(w)
    }
    fn begin_object<W: ?Sized + std::io::Write>(&mut self, w: &mut W) -> std::io::Result<()> {
        self.0.begin_object(w)
    }
    fn end_object<W: ?Sized + std::io::Write>(&mut self, w: &mut W) -> std::io::Result<()> {
        self.0.end_object(w)
    }
    fn begin_object_key<W: ?Sized + std::io::Write>(
        &mut self,
        w: &mut W,
        first: bool,
    ) -> std::io::Result<()> {
        self.0.begin_object_key(w, first)
    }
    fn begin_object_value<W: ?Sized + std::io::Write>(&mut self, w: &mut W) -> std::io::Result<()> {
        self.0.begin_object_value(w)
    }
    fn end_object_value<W: ?Sized + std::io::Write>(&mut self, w: &mut W) -> std::io::Result<()> {
        self.0.end_object_value(w)
    }
    fn write_f64<W: ?Sized + std::io::Write>(&mut self, w: &mut W, v: f64) -> std::io::Result<()> {
        w.write_all(js_float(v).as_bytes())
    }
}

pub fn js_float(f: f64) -> String {
    yaml_splice::value::js_float_to_string(f)
}

pub fn json_stringify(v: &Value, indent: &[u8]) -> String {
    if indent.is_empty() {
        return serde_json::to_string(v).unwrap();
    }
    let mut buf = Vec::new();
    let fmt = JsFormatter(serde_json::ser::PrettyFormatter::with_indent(indent));
    let mut ser = serde_json::Serializer::with_formatter(&mut buf, fmt);
    serde::Serialize::serialize(v, &mut ser).unwrap();
    String::from_utf8(buf).unwrap()
}

fn render_data(doc: &Doc, format: Format, hint: Option<&str>) -> String {
    let hv = hint.and_then(|h| parse_data_hint(format, h));
    let (root, root_order) = (
        doc.get_or_insert_map("root"),
        doc.get_or_insert_array("rootOrder"),
    );
    let txn = doc.transact();
    let order = array_strings(&txn, &root_order);
    let v = get_root(&txn, &root, hv.as_ref(), &order);
    drop(txn);
    if format == Format::Json {
        let out = json_stringify(&v, &indent_of(hint));
        return if hint.is_some_and(|h| h.ends_with('\n')) {
            out + "\n"
        } else {
            out
        };
    }
    if let (Value::Object(o), Some(Value::Object(_))) = (&v, &hv) {
        return patch_yaml(hint, o);
    }
    yaml_fresh(&v)
}

fn parse_data_hint(format: Format, hint: &str) -> Option<Value> {
    match format {
        Format::Json => serde_json::from_str::<Value>(hint).ok().map(js_order),
        _ => parse_yaml(hint).ok(),
    }
}

// ---------- dispatch ----------

pub fn apply_file(doc: &Doc, format: Format, raw: &str, origin: &str) -> bool {
    match format {
        Format::Md => apply_note(doc, raw, origin),
        Format::Canvas => apply_canvas(doc, raw, origin),
        Format::Json | Format::Yaml => apply_data(doc, format, raw, origin),
        Format::Text => {
            let body = doc.get_or_insert_text("body");
            let mut txn = doc.transact_mut_with(origin);
            apply_text_diff(&mut txn, &body, raw);
            true
        }
    }
}

pub fn render_file(doc: &Doc, format: Format, hint: Option<&str>) -> String {
    match format {
        Format::Md => render_note(doc, hint),
        Format::Canvas => render_canvas(doc, hint),
        Format::Json | Format::Yaml => render_data(doc, format, hint),
        Format::Text => {
            let body = doc.get_or_insert_text("body");
            body.get_string(&doc.transact())
        }
    }
}

fn merge_values(remote: Value, local: Value) -> Value {
    match (remote, local) {
        (Value::Object(mut r), Value::Object(l)) => {
            for (k, v) in l {
                let merged = match r.shift_remove(&k) {
                    Some(old) => merge_values(old, v),
                    None => v,
                };
                r.insert(k, merged);
            }
            Value::Object(r)
        }
        (_, l) => l,
    }
}

/// Merges the objects of two files that never shared history. Keys from both stay.
/// For a key in both, `local` wins. None when the format has no keys or a text does not parse.
pub fn merge_data(format: Format, remote: &str, local: &str) -> Option<String> {
    if !matches!(format, Format::Json | Format::Yaml) {
        return None;
    }
    let (r, l) = (
        parse_data(format, remote).ok()?,
        parse_data(format, local).ok()?,
    );
    if !r.is_object() || !l.is_object() {
        return None;
    }
    let v = merge_values(r, l);
    if format == Format::Json {
        let out = json_stringify(&v, &indent_of(Some(local)));
        return Some(if local.ends_with('\n') {
            out + "\n"
        } else {
            out
        });
    }
    Some(yaml_fresh(&v))
}

/// Keys that stay on the device: they are never read into the shared document
/// and never written to disk from it.
pub fn device_local_keys(path: &str) -> &'static [&'static str] {
    match path {
        ".obsidian/app.json" => &["mobileToolbarCommands"],
        _ => &[],
    }
}

fn json_object(raw: &str) -> Option<Obj> {
    match serde_json::from_str::<Value>(raw).ok()? {
        Value::Object(o) => Some(o),
        _ => None,
    }
}

fn strip_local_keys(path: &str, raw: &str) -> Option<String> {
    let keys = device_local_keys(path);
    let mut o = json_object(raw)?;
    if !keys.iter().any(|k| o.contains_key(*k)) {
        return None;
    }
    for k in keys {
        o.shift_remove(*k);
    }
    let out = json_stringify(&Value::Object(o), &indent_of(Some(raw)));
    Some(if raw.ends_with('\n') { out + "\n" } else { out })
}

fn keep_local_keys(path: &str, rendered: String, disk: Option<&str>) -> String {
    let keys = device_local_keys(path);
    if keys.is_empty() {
        return rendered;
    }
    let Some(mut o) = json_object(&rendered) else {
        return rendered;
    };
    let mine = disk.and_then(json_object).unwrap_or_default();
    let mut changed = false;
    for k in keys {
        match (mine.get(*k), o.get(*k)) {
            (Some(v), Some(w)) if v == w => {}
            (Some(v), _) => {
                o.insert((*k).to_string(), v.clone());
                changed = true;
            }
            (None, Some(_)) => {
                o.shift_remove(*k);
                changed = true;
            }
            (None, None) => {}
        }
    }
    if !changed {
        return rendered;
    }
    let out = json_stringify(&Value::Object(o), &indent_of(disk.or(Some(&rendered))));
    if disk.or(Some(&rendered)).is_some_and(|h| h.ends_with('\n')) {
        out + "\n"
    } else {
        out
    }
}

/// `apply_file` for the file at `path`, without the device-local keys.
pub fn apply_file_at(doc: &Doc, path: &str, format: Format, raw: &str, origin: &str) -> bool {
    match strip_local_keys(path, raw) {
        Some(stripped) => apply_file(doc, format, &stripped, origin),
        None => apply_file(doc, format, raw, origin),
    }
}

/// `render_file` for the file at `path`, with the device-local keys of `hint`.
pub fn render_file_at(doc: &Doc, path: &str, format: Format, hint: Option<&str>) -> String {
    keep_local_keys(path, render_file(doc, format, hint), hint)
}

pub fn content_equal(format: Format, a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    match format {
        Format::Md => {
            let (x, y) = (split_note(a), split_note(b));
            x.body == y.body && x.fm.unwrap_or_default() == y.fm.unwrap_or_default()
        }
        Format::Canvas | Format::Json => match (
            serde_json::from_str::<Value>(a),
            serde_json::from_str::<Value>(b),
        ) {
            (Ok(x), Ok(y)) => js_order(x) == js_order(y),
            _ => false,
        },
        Format::Yaml => match (parse_yaml(a), parse_yaml(b)) {
            (Ok(x), Ok(y)) => nn(x) == nn(y),
            _ => false,
        },
        Format::Text => false,
    }
}

fn nn(v: Value) -> Value {
    if v.is_null() {
        Value::Object(Obj::new())
    } else {
        v
    }
}

#[cfg(test)]
mod same_value_tests {
    use super::*;
    use crate::codec::{LOCAL, new_doc};
    use yrs::updates::decoder::Decode;
    use yrs::{StateVector, Update};

    fn sv(doc: &Doc) -> StateVector {
        doc.transact().state_vector()
    }

    #[test]
    fn json_equal_ignores_key_order_but_not_array_order() {
        let a: Value = serde_json::from_str(r#"{"a":1,"b":{"c":[1,2]}}"#).unwrap();
        let b: Value = serde_json::from_str(r#"{"b":{"c":[1,2]},"a":1}"#).unwrap();
        let c: Value = serde_json::from_str(r#"{"a":1,"b":{"c":[2,1]}}"#).unwrap();
        assert!(json_equal(&a, &b));
        assert!(!json_equal(&a, &c));
    }

    #[test]
    fn same_value_writes_nothing() {
        let doc = new_doc();
        apply_file(&doc, Format::Json, "{\"x\": \"y\", \"n\": {\"a\": [1]}}", LOCAL);
        let before = sv(&doc);
        apply_file(&doc, Format::Json, "{\"n\": {\"a\": [1]}, \"x\": \"y\"}", LOCAL);
        assert_eq!(before, sv(&doc));
    }

    #[test]
    fn concurrent_same_value_is_noop() {
        let a = new_doc();
        let b = new_doc();
        apply_file(&a, Format::Json, "{\"x\": \"y\"}", LOCAL);
        apply_file(&b, Format::Json, "{\"x\": \"y\"}", LOCAL);
        let ua = a.transact().encode_state_as_update_v1(&StateVector::default());
        let ub = b.transact().encode_state_as_update_v1(&StateVector::default());
        a.transact_mut().apply_update(Update::decode_v1(&ub).unwrap()).unwrap();
        b.transact_mut().apply_update(Update::decode_v1(&ua).unwrap()).unwrap();
        assert_eq!(sv(&a), sv(&b));
        let ra = render_file(&a, Format::Json, None);
        assert_eq!(ra, render_file(&b, Format::Json, None));
        assert_eq!(serde_json::from_str::<Value>(&ra).unwrap(), serde_json::json!({"x": "y"}));
    }
}

#[cfg(test)]
mod device_local_tests {
    use super::*;
    use crate::codec::LOCAL;

    #[test]
    fn app_json_keeps_the_toolbar_on_the_device() {
        let p = ".obsidian/app.json";
        let doc = crate::codec::new_doc();
        assert!(apply_file_at(
            &doc,
            p,
            Format::Json,
            "{\n  \"a\": 1,\n  \"mobileToolbarCommands\": [\"x\"]\n}\n",
            LOCAL
        ));
        assert!(!render_file(&doc, Format::Json, None).contains("mobileToolbarCommands"));
        let disk = "{\n  \"a\": 0,\n  \"mobileToolbarCommands\": [\"mine\"]\n}\n";
        let out = render_file_at(&doc, p, Format::Json, Some(disk));
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["a"], 1);
        assert_eq!(v["mobileToolbarCommands"], serde_json::json!(["mine"]));
        assert!(!render_file_at(&doc, p, Format::Json, Some("{\"a\": 1}\n")).contains("mobile"));
    }

    #[test]
    fn merge_data_keeps_the_keys_of_both_and_local_wins() {
        let m = merge_data(
            Format::Json,
            "{\"a\": 1, \"n\": {\"x\": 1}}",
            "{\"b\": 2, \"n\": {\"y\": 2}, \"a\": 9}",
        )
        .unwrap();
        let v: Value = serde_json::from_str(&m).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"a": 9, "n": {"x": 1, "y": 2}, "b": 2})
        );
    }
}

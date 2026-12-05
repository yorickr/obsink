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

fn is_obj(val: &Value) -> bool {
    val.is_object()
}

// ---------- map <-> object ----------

pub fn json_equal(first: &Value, second: &Value) -> bool {
    first == second
}

pub fn sync_object_into_map(txn: &mut TransactionMut, map: &MapRef, obj: &Obj) {
    let existing: Vec<String> = map.keys(txn).map(|key| key.to_string()).collect();
    for key in existing {
        if !obj.contains_key(&key) {
            map.remove(txn, &key);
        }
    }
    for (key, val) in obj {
        let cur = map.get(txn, key);
        if let Value::Object(fields) = val {
            if let Some(Out::YMap(inner)) = cur {
                sync_object_into_map(txn, &inner, fields);
            } else {
                let inner = map.insert(txn, key.as_str(), MapPrelim::default());
                sync_object_into_map(txn, &inner, fields);
            }
        } else {
            let same = matches!(&cur, Some(Out::Any(any)) if json_equal(&any_to_json(any), val));
            if !same {
                map.insert(txn, key.as_str(), json_to_any(val));
            }
        }
    }
}

pub fn order_like(value: &Value, hint: Option<&Value>, top_order: &[String]) -> Value {
    let Value::Object(obj) = value else {
        return value.clone();
    };
    let empty = Obj::new();
    let hint_value = match hint {
        Some(Value::Object(hint_value)) => hint_value,
        _ => &empty,
    };
    let mut out = Obj::new();
    for key in hint_value.keys() {
        if let Some(val) = obj.get(key) {
            out.insert(key.clone(), order_like(val, hint_value.get(key), &[]));
        }
    }
    for key in top_order {
        if let Some(val) = obj.get(key)
            && !out.contains_key(key)
        {
            out.insert(key.clone(), order_like(val, None, &[]));
        }
    }
    let mut rest: Vec<&String> = obj.keys().filter(|key| !out.contains_key(*key)).collect();
    rest.sort_by(|first, second| cmp_utf16(first, second));
    for key in rest {
        out.insert(key.clone(), order_like(&obj[key], None, &[]));
    }
    js_order(Value::Object(out))
}

fn array_strings<T: ReadTxn>(txn: &T, arr: &ArrayRef) -> Vec<String> {
    arr.iter(txn)
        .filter_map(|other| match other {
            Out::Any(yrs::Any::String(text)) => Some(text.to_string()),
            _ => None,
        })
        .collect()
}

fn sync_order(txn: &mut TransactionMut, arr: &ArrayRef, keys: &[String]) {
    let mut have = std::collections::HashSet::new();
    let len = arr.len(txn);
    for i in (0..len).rev() {
        let key = match arr.get(txn, i) {
            Some(Out::Any(yrs::Any::String(text))) => text.to_string(),
            _ => String::new(),
        };
        if !keys.contains(&key) || have.contains(&key) {
            arr.remove_range(txn, i, 1);
        } else {
            have.insert(key);
        }
    }
    for key in keys {
        if !have.contains(key) {
            arr.push_back(txn, yrs::Any::String(key.as_str().into()));
        }
    }
}

fn set_root(txn: &mut TransactionMut, map: &MapRef, val: &Value) {
    match val {
        Value::Object(fields) => {
            map.remove(txn, "$set");
            map.remove(txn, "$root");
            sync_object_into_map(txn, map, fields);
        }
        Value::Array(items) if items.iter().all(|x| x.is_string()) => {
            let others: Vec<String> = map
                .keys(txn)
                .filter(|key| *key != "$set")
                .map(|key| key.to_string())
                .collect();
            for key in others {
                map.remove(txn, &key);
            }
            let set = match map.get(txn, "$set") {
                Some(Out::YMap(msg)) => msg,
                _ => map.insert(txn, "$set", MapPrelim::default()),
            };
            let want: Vec<&str> = items.iter().filter_map(|x| x.as_str()).collect();
            let have: Vec<String> = set.keys(txn).map(|key| key.to_string()).collect();
            for key in have {
                if !want.contains(&key.as_str()) {
                    set.remove(txn, &key);
                }
            }
            for key in want {
                if set.get(txn, key).is_none() {
                    set.insert(txn, key, yrs::Any::Bool(true));
                }
            }
        }
        _ => {
            let others: Vec<String> = map
                .keys(txn)
                .filter(|key| *key != "$root")
                .map(|key| key.to_string())
                .collect();
            for key in others {
                map.remove(txn, &key);
            }
            let same = matches!(map.get(txn, "$root"), Some(Out::Any(items)) if any_to_json(&items) == *val);
            if !same {
                map.insert(txn, "$root", json_to_any(val));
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
        let keys: Vec<String> = set.keys(txn).map(|key| key.to_string()).collect();
        let hint_keys: Vec<String> = match hint {
            Some(Value::Array(any)) => any
                .iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect(),
            _ => Vec::new(),
        };
        let mut out: Vec<String> = hint_keys.iter().filter(|key| keys.contains(key)).cloned().collect();
        let mut rest: Vec<String> = keys.into_iter().filter(|key| !hint_keys.contains(key)).collect();
        rest.sort_by(|any, second| cmp_utf16(any, second));
        out.extend(rest);
        return Value::Array(out.into_iter().map(Value::String).collect());
    }
    if let Some(Out::Any(any)) = map.get(txn, "$root") {
        return any_to_json(&any);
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
            Yaml::Boolean(bytes) => Value::Bool(*bytes),
            Yaml::Integer(i) => Value::from(*i),
            Yaml::Real(text) => match text.parse::<f64>() {
                Ok(file) if file.is_finite() => {
                    crate::codec::norm_number(&serde_json::Number::from_f64(file).ok_or(ParseError)?)
                }
                _ => Value::String(text.clone()),
            },
            Yaml::String(text) => Value::String(text.clone()),
            Yaml::Array(first) => Value::Array(first.iter().map(conv).collect::<Result<_, _>>()?),
            Yaml::Hash(hash) => {
                let mut out = Obj::new();
                for (kid, val) in hash {
                    let key = match kid {
                        Yaml::String(text) => text.clone(),
                        Yaml::Integer(i) => i.to_string(),
                        Yaml::Real(text) => text.clone(),
                        Yaml::Boolean(bytes) => bytes.to_string(),
                        Yaml::Null => "null".into(),
                        _ => return Err(ParseError),
                    };
                    out.insert(key, conv(val)?);
                }
                Value::Object(out)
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

fn to_ys(val: &Value) -> yaml_splice::Value {
    match val {
        Value::Null => yaml_splice::Value::Null,
        Value::Bool(bytes) => yaml_splice::Value::Bool(*bytes),
        Value::Number(n) => match n.as_i64() {
            Some(i) => yaml_splice::Value::Int(i),
            None => yaml_splice::Value::Float(n.as_f64().unwrap_or(0.0)),
        },
        Value::String(text) => yaml_splice::Value::Str(text.clone()),
        Value::Array(first) => yaml_splice::Value::Seq(first.iter().map(to_ys).collect()),
        Value::Object(other) => {
            let mut mapping = Mapping::new();
            for (key, val) in other {
                mapping.insert(key.clone(), to_ys(val));
            }
            yaml_splice::Value::Map(mapping)
        }
    }
}

fn yaml_fresh(val: &Value) -> String {
    let ydocs = to_ys(val);
    render_value(&ydocs, EmitOptions::default())
        .or_else(|_| render_value(&ydocs, EmitOptions::line_width_0()))
        .unwrap_or_else(|_| format!("{val}\n"))
}

pub fn patch_yaml(inner_hint: Option<&str>, obj: &Obj) -> String {
    let fresh = || {
        if obj.is_empty() {
            String::new()
        } else {
            yaml_fresh(&Value::Object(obj.clone()))
        }
    };
    let Some(hint) = inner_hint.filter(|hash| !hash.is_empty()) else {
        return fresh();
    };
    let Ok(Value::Object(cur)) = parse_yaml(hint) else {
        return yaml_fresh(&Value::Object(obj.clone()));
    };
    let mut edits = Vec::new();
    for kid in cur.keys() {
        if !obj.contains_key(kid) {
            edits.push(FieldEdit::Remove { key: kid.clone() });
        }
    }
    for (kid, val) in obj {
        if cur.get(kid) != Some(val) {
            edits.push(FieldEdit::Set {
                key: kid.clone(),
                value: to_ys(val),
            });
        }
    }
    match edit_yaml_with(
        hint.as_bytes(),
        &edits,
        &EditOptions::default().case_sensitive(true),
    ) {
        Ok(fields) => {
            let out = String::from_utf8(fields.bytes).unwrap_or_default();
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
    pub front_matter: Option<Obj>,
    pub fm_len: usize,
    pub inner: String,
    pub body: String,
}

static FM_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)^---[ \t]*\r?\n(?:(.*?)\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)").unwrap()
});

pub fn split_note(text: &str) -> NoteSplit {
    let plain = || NoteSplit {
        front_matter: None,
        fm_len: 0,
        inner: String::new(),
        body: text.to_string(),
    };
    let Some(caps) = FM_RE.captures(text) else {
        return plain();
    };
    let whole = caps.get(0).unwrap();
    let inner = caps.get(1).map_or("", |x| x.as_str()).to_string();
    let rest = text[whole.end()..].to_string();
    if inner.trim().is_empty() {
        return NoteSplit {
            front_matter: Some(Obj::new()),
            fm_len: whole.end(),
            inner,
            body: rest,
        };
    }
    match parse_yaml(&inner) {
        Ok(Value::Null) => NoteSplit {
            front_matter: Some(Obj::new()),
            fm_len: whole.end(),
            inner,
            body: rest,
        },
        Ok(Value::Object(other)) => NoteSplit {
            front_matter: Some(other),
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
    if let Some(hint_split) = &hint
        && hint_split.front_matter.as_ref() == Some(&obj)
    {
        return current_block.to_string();
    }
    if obj.is_empty() {
        return String::new();
    }
    let hint_fm = hint.as_ref().and_then(|hint_split| hint_split.front_matter.clone()).map(Value::Object);
    let ordered = order_like(&Value::Object(obj), hint_fm.as_ref(), &order);
    let Value::Object(ordered) = ordered else {
        unreachable!()
    };
    let inner_hint = hint
        .as_ref()
        .filter(|hint_split| hint_split.front_matter.is_some())
        .map(|hint_split| hint_split.inner.as_str());
    format!("---\n{}---\n", patch_yaml(inner_hint, &ordered))
}

fn apply_note(doc: &Doc, text: &str, origin: &str) -> bool {
    let split = split_note(text);
    let fm_obj = split.front_matter.clone().unwrap_or_default();
    let keys: Vec<String> = fm_obj.keys().cloned().collect();
    let (fm_map, fm_order, body) = (
        doc.get_or_insert_map("fm"),
        doc.get_or_insert_array("fmOrder"),
        doc.get_or_insert_text("body"),
    );
    let mut txn = doc.transact_mut_with(origin);
    sync_object_into_map(&mut txn, &fm_map, &fm_obj);
    sync_order(&mut txn, &fm_order, &keys);
    apply_text_diff(&mut txn, &body, &split.body);
    true
}

fn render_note(doc: &Doc, hint: Option<&str>) -> String {
    let cur = hint.map_or(String::new(), |block| block[..split_note(block).fm_len].to_string());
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
                let Value::Object(fields) = &item else { continue };
                let Some(Value::String(id)) = fields.get("id") else {
                    continue;
                };
                ids.insert(id.clone());
                let inner = match map.get(&txn, id) {
                    Some(Out::YMap(inner)) => inner,
                    _ => map.insert(&mut txn, id.as_str(), MapPrelim::default()),
                };
                sync_object_into_map(&mut txn, &inner, fields);
            }
        }
        let have: Vec<String> = map.keys(&txn).map(|key| key.to_string()).collect();
        for key in have {
            if !ids.contains(&key) {
                map.remove(&mut txn, &key);
            }
        }
    }
    sync_object_into_map(&mut txn, &meta_map, &rest);
    true
}

fn hint_id(item: &Value) -> Option<&str> {
    item.get("id").and_then(|id| id.as_str())
}

/// Lists the canvas items of `map`, ordered like the hint, then the rest by UTF-16 order.
fn canvas_list(
    txn: &yrs::Transaction,
    map: &MapRef,
    hint_arr: &[Value],
) -> Vec<Value> {
    let hint_ids: Vec<Option<String>> = hint_arr
        .iter()
        .map(|item| hint_id(item).map(String::from))
        .collect();
    let ids: Vec<String> = map.keys(txn).map(|key| key.to_string()).collect();
    let mut ordered: Vec<String> = hint_ids
        .iter()
        .flatten()
        .filter(|id| ids.contains(id))
        .cloned()
        .collect();
    let mut rest: Vec<String> = ids
        .iter()
        .filter(|id| !hint_ids.contains(&Some((*id).clone())))
        .cloned()
        .collect();
    rest.sort_by(|first, second| cmp_utf16(first, second));
    ordered.extend(rest);
    ordered
        .into_iter()
        .map(|id| {
            let hinted = hint_arr
                .iter()
                .find(|item| hint_id(item) == Some(id.as_str()));
            let obj = match map.get(txn, &id) {
                Some(Out::YMap(inner)) => map_to_object(txn, &inner),
                _ => Obj::new(),
            };
            order_like(&Value::Object(obj), hinted, &[])
        })
        .collect()
}

fn canvas_lines(items: &[Value]) -> String {
    if items.is_empty() {
        return String::new();
    }
    let body: Vec<String> = items
        .iter()
        .map(|item| format!("\t\t{}", serde_json::to_string(item).unwrap()))
        .collect();
    format!("\n{}\n\t", body.join(",\n"))
}

fn render_canvas(doc: &Doc, hint: Option<&str>) -> String {
    let hint_value: Value = hint
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .map(js_order)
        .filter(is_obj)
        .unwrap_or(Value::Object(Obj::new()));
    let (nodes_map, edges_map, meta_map) = (
        doc.get_or_insert_map("nodes"),
        doc.get_or_insert_map("edges"),
        doc.get_or_insert_map("meta"),
    );
    let txn = doc.transact();
    let hint_items = |name: &str| -> Vec<Value> {
        match hint_value.get(name) {
            Some(Value::Array(items)) => items.clone(),
            _ => Vec::new(),
        }
    };
    let nodes = canvas_list(&txn, &nodes_map, &hint_items("nodes"));
    let edges = canvas_list(&txn, &edges_map, &hint_items("edges"));
    let meta = order_like(
        &Value::Object(map_to_object(&txn, &meta_map)),
        Some(&hint_value),
        &[],
    );
    let mut parts = vec![
        format!("\t\"nodes\":[{}]", canvas_lines(&nodes)),
        format!("\t\"edges\":[{}]", canvas_lines(&edges)),
    ];
    if let Value::Object(fields) = meta {
        for (key, val) in fields {
            parts.push(format!(
                "\t{}:{}",
                serde_json::to_string(&key).unwrap(),
                serde_json::to_string(&val).unwrap()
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
            val => Ok(val),
        },
    }
}

fn apply_data(doc: &Doc, format: Format, raw: &str, origin: &str) -> bool {
    let Ok(val) = parse_data(format, raw) else {
        return false;
    };
    let keys: Vec<String> = val
        .as_object()
        .map(|other| other.keys().cloned().collect())
        .unwrap_or_default();
    let (root, root_order) = (
        doc.get_or_insert_map("root"),
        doc.get_or_insert_array("rootOrder"),
    );
    let mut txn = doc.transact_mut_with(origin);
    set_root(&mut txn, &root, &val);
    sync_order(&mut txn, &root_order, &keys);
    true
}

fn indent_of(hint: Option<&str>) -> Vec<u8> {
    static INDENT_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[\[{]\r?\n([ \t]+)\S").unwrap());
    match hint {
        None | Some("") => b"  ".to_vec(),
        Some(hint_text) => match INDENT_RE.captures(hint_text) {
            Some(caps) => caps[1].as_bytes().iter().take(10).copied().collect(),
            None if hint_text.contains('\n') => b"  ".to_vec(),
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
    fn write_f64<W: ?Sized + std::io::Write>(&mut self, w: &mut W, val: f64) -> std::io::Result<()> {
        w.write_all(js_float(val).as_bytes())
    }
}

pub fn js_float(file: f64) -> String {
    yaml_splice::value::js_float_to_string(file)
}

pub fn json_stringify(value: &Value, indent: &[u8]) -> String {
    if indent.is_empty() {
        return serde_json::to_string(value).unwrap();
    }
    let mut buf = Vec::new();
    let fmt = JsFormatter(serde_json::ser::PrettyFormatter::with_indent(indent));
    let mut ser = serde_json::Serializer::with_formatter(&mut buf, fmt);
    serde::Serialize::serialize(value, &mut ser).unwrap();
    String::from_utf8(buf).unwrap()
}

fn render_data(doc: &Doc, format: Format, hint: Option<&str>) -> String {
    let hash_value = hint.and_then(|text| parse_data_hint(format, text));
    let (root, root_order) = (
        doc.get_or_insert_map("root"),
        doc.get_or_insert_array("rootOrder"),
    );
    let txn = doc.transact();
    let order = array_strings(&txn, &root_order);
    let val = get_root(&txn, &root, hash_value.as_ref(), &order);
    drop(txn);
    if format == Format::Json {
        let out = json_stringify(&val, &indent_of(hint));
        return if hint.is_some_and(|text| text.ends_with('\n')) {
            out + "\n"
        } else {
            out
        };
    }
    if let (Value::Object(fields), Some(Value::Object(_))) = (&val, &hash_value) {
        return patch_yaml(hint, fields);
    }
    yaml_fresh(&val)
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
        (Value::Object(mut res), Value::Object(line)) => {
            for (key, val) in line {
                let merged = match res.shift_remove(&key) {
                    Some(old) => merge_values(old, val),
                    None => val,
                };
                res.insert(key, merged);
            }
            Value::Object(res)
        }
        (_, line) => line,
    }
}

/// Merges the objects of two files that never shared history. Keys from both stay.
/// For a key in both, `local` wins. None when the format has no keys or a text does not parse.
pub fn merge_data(format: Format, remote: &str, local: &str) -> Option<String> {
    if !matches!(format, Format::Json | Format::Yaml) {
        return None;
    }
    let (remote_value, line) = (
        parse_data(format, remote).ok()?,
        parse_data(format, local).ok()?,
    );
    if !remote_value.is_object() || !line.is_object() {
        return None;
    }
    let val = merge_values(remote_value, line);
    if format == Format::Json {
        let out = json_stringify(&val, &indent_of(Some(local)));
        return Some(if local.ends_with('\n') {
            out + "\n"
        } else {
            out
        });
    }
    Some(yaml_fresh(&val))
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
        Value::Object(fields) => Some(fields),
        _ => None,
    }
}

fn strip_local_keys(path: &str, raw: &str) -> Option<String> {
    let keys = device_local_keys(path);
    let mut fields = json_object(raw)?;
    if !keys.iter().any(|key| fields.contains_key(*key)) {
        return None;
    }
    for key in keys {
        fields.shift_remove(*key);
    }
    let out = json_stringify(&Value::Object(fields), &indent_of(Some(raw)));
    Some(if raw.ends_with('\n') { out + "\n" } else { out })
}

fn keep_local_keys(path: &str, rendered: String, disk: Option<&str>) -> String {
    let keys = device_local_keys(path);
    if keys.is_empty() {
        return rendered;
    }
    let Some(mut fields) = json_object(&rendered) else {
        return rendered;
    };
    let mine = disk.and_then(json_object).unwrap_or_default();
    let mut changed = false;
    for key in keys {
        match (mine.get(*key), fields.get(*key)) {
            (Some(val), Some(w)) if val == w => {}
            (Some(val), _) => {
                fields.insert((*key).to_string(), val.clone());
                changed = true;
            }
            (None, Some(_)) => {
                fields.shift_remove(*key);
                changed = true;
            }
            (None, None) => {}
        }
    }
    if !changed {
        return rendered;
    }
    let out = json_stringify(&Value::Object(fields), &indent_of(disk.or(Some(&rendered))));
    if disk.or(Some(&rendered)).is_some_and(|text| text.ends_with('\n')) {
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

pub fn content_equal(format: Format, first: &str, second: &str) -> bool {
    if first == second {
        return true;
    }
    match format {
        Format::Md => {
            let (left, right) = (split_note(first), split_note(second));
            left.body == right.body && left.front_matter.unwrap_or_default() == right.front_matter.unwrap_or_default()
        }
        Format::Canvas | Format::Json => match (
            serde_json::from_str::<Value>(first),
            serde_json::from_str::<Value>(second),
        ) {
            (Ok(left), Ok(right)) => js_order(left) == js_order(right),
            _ => false,
        },
        Format::Yaml => match (parse_yaml(first), parse_yaml(second)) {
            (Ok(left), Ok(right)) => non_null(left) == non_null(right),
            _ => false,
        },
        Format::Text => false,
    }
}

fn non_null(val: Value) -> Value {
    if val.is_null() {
        Value::Object(Obj::new())
    } else {
        val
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

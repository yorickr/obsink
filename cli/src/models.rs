use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;
use yaml_splice::render::{EmitOptions, render_value};
use yaml_splice::{EditOptions, FieldEdit, Mapping, edit_yaml_with};
use yrs::{Array, ArrayRef, Doc, GetString, Map, MapPrelim, MapRef, Out, ReadTxn, Transact, TransactionMut};

use crate::codec::{Obj, any_to_json, apply_text_diff, cmp_utf16, js_order, json_to_any, map_to_object};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Md,
    Canvas,
    Json,
    Yaml,
    Text,
}

fn is_obj(value: &Value) -> bool {
    value.is_object()
}

// ---------- map <-> object ----------

pub fn json_equal(left_value: &Value, right_value: &Value) -> bool {
    left_value == right_value
}

pub fn sync_object_into_map(transaction: &mut TransactionMut, map: &MapRef, obj: &Obj) {
    let existing: Vec<String> = map.keys(transaction).map(|field_key| field_key.to_string()).collect();
    for field_key in existing {
        if !obj.contains_key(&field_key) {
            map.remove(transaction, &field_key);
        }
    }
    for (field_key, value) in obj {
        let cur = map.get(transaction, field_key);
        if let Value::Object(fields) = value {
            if let Some(Out::YMap(inner)) = cur {
                sync_object_into_map(transaction, &inner, fields);
            } else {
                let inner = map.insert(transaction, field_key.as_str(), MapPrelim::default());
                sync_object_into_map(transaction, &inner, fields);
            }
        } else {
            let same = matches!(&cur, Some(Out::Any(any)) if json_equal(&any_to_json(any), value));
            if !same {
                map.insert(transaction, field_key.as_str(), json_to_any(value));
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
    for field_key in hint_value.keys() {
        if let Some(field_value) = obj.get(field_key) {
            out.insert(
                field_key.clone(),
                order_like(field_value, hint_value.get(field_key), &[]),
            );
        }
    }
    for field_key in top_order {
        if let Some(field_value) = obj.get(field_key)
            && !out.contains_key(field_key)
        {
            out.insert(field_key.clone(), order_like(field_value, None, &[]));
        }
    }
    let mut rest: Vec<&String> = obj.keys().filter(|field_key| !out.contains_key(*field_key)).collect();
    rest.sort_by(|left_key, right_key| cmp_utf16(left_key, right_key));
    for field_key in rest {
        out.insert(field_key.clone(), order_like(&obj[field_key], None, &[]));
    }
    js_order(Value::Object(out))
}

fn array_strings<T: ReadTxn>(transaction: &T, arr: &ArrayRef) -> Vec<String> {
    arr.iter(transaction)
        .filter_map(|item| match item {
            Out::Any(yrs::Any::String(string_item)) => Some(string_item.to_string()),
            _ => None,
        })
        .collect()
}

fn sync_order(transaction: &mut TransactionMut, arr: &ArrayRef, keys: &[String]) {
    let mut have = std::collections::HashSet::new();
    let len = arr.len(transaction);
    for i in (0..len).rev() {
        let field_key = match arr.get(transaction, i) {
            Some(Out::Any(yrs::Any::String(string_item))) => string_item.to_string(),
            _ => String::new(),
        };
        if !keys.contains(&field_key) || have.contains(&field_key) {
            arr.remove_range(transaction, i, 1);
        } else {
            have.insert(field_key);
        }
    }
    for field_key in keys {
        if !have.contains(field_key) {
            arr.push_back(transaction, yrs::Any::String(field_key.as_str().into()));
        }
    }
}

fn set_root(transaction: &mut TransactionMut, map: &MapRef, value: &Value) {
    match value {
        Value::Object(fields) => {
            map.remove(transaction, "$set");
            map.remove(transaction, "$root");
            sync_object_into_map(transaction, map, fields);
        }
        Value::Array(items) if items.iter().all(|x| x.is_string()) => {
            let others: Vec<String> = map
                .keys(transaction)
                .filter(|field_key| *field_key != "$set")
                .map(|field_key| field_key.to_string())
                .collect();
            for field_key in others {
                map.remove(transaction, &field_key);
            }
            let set = match map.get(transaction, "$set") {
                Some(Out::YMap(message)) => message,
                _ => map.insert(transaction, "$set", MapPrelim::default()),
            };
            let want: Vec<&str> = items.iter().filter_map(|x| x.as_str()).collect();
            let have: Vec<String> = set.keys(transaction).map(|field_key| field_key.to_string()).collect();
            for field_key in have {
                if !want.contains(&field_key.as_str()) {
                    set.remove(transaction, &field_key);
                }
            }
            for field_key in want {
                if set.get(transaction, field_key).is_none() {
                    set.insert(transaction, field_key, yrs::Any::Bool(true));
                }
            }
        }
        _ => {
            let others: Vec<String> = map
                .keys(transaction)
                .filter(|field_key| *field_key != "$root")
                .map(|field_key| field_key.to_string())
                .collect();
            for field_key in others {
                map.remove(transaction, &field_key);
            }
            let same = matches!(map.get(transaction, "$root"), Some(Out::Any(items)) if any_to_json(&items) == *value);
            if !same {
                map.insert(transaction, "$root", json_to_any(value));
            }
        }
    }
}

fn get_root<T: ReadTxn>(transaction: &T, map: &MapRef, hint: Option<&Value>, top_order: &[String]) -> Value {
    if let Some(Out::YMap(set)) = map.get(transaction, "$set") {
        let keys: Vec<String> = set.keys(transaction).map(|field_key| field_key.to_string()).collect();
        let hint_keys: Vec<String> = match hint {
            Some(Value::Array(left_key)) => left_key.iter().filter_map(|x| x.as_str().map(String::from)).collect(),
            _ => Vec::new(),
        };
        let mut out: Vec<String> = hint_keys
            .iter()
            .filter(|field_key| keys.contains(field_key))
            .cloned()
            .collect();
        let mut rest: Vec<String> = keys
            .into_iter()
            .filter(|field_key| !hint_keys.contains(field_key))
            .collect();
        rest.sort_by(|left_key, right_key| cmp_utf16(left_key, right_key));
        out.extend(rest);
        return Value::Array(out.into_iter().map(Value::String).collect());
    }
    if let Some(Out::Any(left_key)) = map.get(transaction, "$root") {
        return any_to_json(&left_key);
    }
    order_like(&Value::Object(map_to_object(transaction, map)), hint, top_order)
}

// ---------- YAML ----------

#[derive(Debug, Clone, Copy)]
pub struct ParseError;

pub fn parse_yaml(yaml_text: &str) -> Result<Value, ParseError> {
    use yaml_rust2::{Yaml, YamlLoader};
    fn conv(y: &Yaml) -> Result<Value, ParseError> {
        Ok(match y {
            Yaml::Null | Yaml::Alias(_) => Value::Null,
            Yaml::Boolean(flag) => Value::Bool(*flag),
            Yaml::Integer(i) => Value::from(*i),
            Yaml::Real(yaml_text) => match yaml_text.parse::<f64>() {
                Ok(file) if file.is_finite() => {
                    crate::codec::norm_number(&serde_json::Number::from_f64(file).ok_or(ParseError)?)
                }
                _ => Value::String(yaml_text.clone()),
            },
            Yaml::String(yaml_text) => Value::String(yaml_text.clone()),
            Yaml::Array(items) => Value::Array(items.iter().map(conv).collect::<Result<_, _>>()?),
            Yaml::Hash(mapping) => {
                let mut out = Obj::new();
                for (kid, value) in mapping {
                    let field_key = match kid {
                        Yaml::String(yaml_text) => yaml_text.clone(),
                        Yaml::Integer(i) => i.to_string(),
                        Yaml::Real(yaml_text) => yaml_text.clone(),
                        Yaml::Boolean(flag) => flag.to_string(),
                        Yaml::Null => "null".into(),
                        _ => return Err(ParseError),
                    };
                    out.insert(field_key, conv(value)?);
                }
                Value::Object(out)
            }
            Yaml::BadValue => return Err(ParseError),
        })
    }
    let docs = YamlLoader::load_from_str(yaml_text).map_err(|_| ParseError)?;
    match docs.len() {
        0 => Ok(Value::Null),
        1 => Ok(js_order(conv(&docs[0])?)),
        _ => Err(ParseError),
    }
}

fn to_ys(value: &Value) -> yaml_splice::Value {
    match value {
        Value::Null => yaml_splice::Value::Null,
        Value::Bool(flag) => yaml_splice::Value::Bool(*flag),
        Value::Number(n) => match n.as_i64() {
            Some(i) => yaml_splice::Value::Int(i),
            None => yaml_splice::Value::Float(n.as_f64().unwrap_or(0.0)),
        },
        Value::String(string_value) => yaml_splice::Value::Str(string_value.clone()),
        Value::Array(items) => yaml_splice::Value::Seq(items.iter().map(to_ys).collect()),
        Value::Object(fields) => {
            let mut mapping = Mapping::new();
            for (field_key, value) in fields {
                mapping.insert(field_key.clone(), to_ys(value));
            }
            yaml_splice::Value::Map(mapping)
        }
    }
}

fn yaml_fresh(value: &Value) -> String {
    let ydocs = to_ys(value);
    render_value(&ydocs, EmitOptions::default())
        .or_else(|_| render_value(&ydocs, EmitOptions::line_width_0()))
        .unwrap_or_else(|_| format!("{value}\n"))
}

pub fn patch_yaml(inner_hint: Option<&str>, obj: &Obj) -> String {
    let fresh = || {
        if obj.is_empty() {
            String::new()
        } else {
            yaml_fresh(&Value::Object(obj.clone()))
        }
    };
    let Some(hint) = inner_hint.filter(|hint_text| !hint_text.is_empty()) else {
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
    for (kid, field_value) in obj {
        if cur.get(kid) != Some(field_value) {
            edits.push(FieldEdit::Set {
                key: kid.clone(),
                value: to_ys(field_value),
            });
        }
    }
    match edit_yaml_with(hint.as_bytes(), &edits, &EditOptions::default().case_sensitive(true)) {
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

static FM_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)^---[ \t]*\r?\n(?:(.*?)\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)").unwrap());

pub fn split_note(note_text: &str) -> NoteSplit {
    let plain = || NoteSplit {
        front_matter: None,
        fm_len: 0,
        inner: String::new(),
        body: note_text.to_string(),
    };
    let Some(caps) = FM_RE.captures(note_text) else {
        return plain();
    };
    let whole = caps.get(0).unwrap();
    let inner = caps.get(1).map_or("", |x| x.as_str()).to_string();
    let rest = note_text[whole.end()..].to_string();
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
        Ok(Value::Object(parsed_front_matter)) => NoteSplit {
            front_matter: Some(parsed_front_matter),
            fm_len: whole.end(),
            inner,
            body: rest,
        },
        _ => plain(),
    }
}

pub fn note_fm_block(doc: &Doc, current_block: &str) -> String {
    let (fm_map, fm_order) = (doc.get_or_insert_map("fm"), doc.get_or_insert_array("fmOrder"));
    let transaction = doc.transact();
    let obj = map_to_object(&transaction, &fm_map);
    let order = array_strings(&transaction, &fm_order);
    drop(transaction);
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
    let hint_fm = hint
        .as_ref()
        .and_then(|hint_split| hint_split.front_matter.clone())
        .map(Value::Object);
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

fn apply_note(doc: &Doc, note_text: &str, origin: &str) -> bool {
    let split = split_note(note_text);
    if split.front_matter.is_none() && FM_RE.is_match(note_text) {
        return false;
    }
    let fm_obj = split.front_matter.clone().unwrap_or_default();
    let keys: Vec<String> = fm_obj.keys().cloned().collect();
    let (fm_map, fm_order, body) = (
        doc.get_or_insert_map("fm"),
        doc.get_or_insert_array("fmOrder"),
        doc.get_or_insert_text("body"),
    );
    let mut transaction = doc.transact_mut_with(origin);
    sync_object_into_map(&mut transaction, &fm_map, &fm_obj);
    sync_order(&mut transaction, &fm_order, &keys);
    apply_text_diff(&mut transaction, &body, &split.body);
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
    let mut transaction = doc.transact_mut_with(origin);
    for (map, list) in [(nodes_map, nodes), (edges_map, edges)] {
        let mut ids = std::collections::HashSet::new();
        if let Some(Value::Array(items)) = list {
            for item in items {
                let Value::Object(fields) = &item else { continue };
                let Some(Value::String(id)) = fields.get("id") else {
                    continue;
                };
                ids.insert(id.clone());
                let inner = match map.get(&transaction, id) {
                    Some(Out::YMap(inner)) => inner,
                    _ => map.insert(&mut transaction, id.as_str(), MapPrelim::default()),
                };
                sync_object_into_map(&mut transaction, &inner, fields);
            }
        }
        let have: Vec<String> = map.keys(&transaction).map(|field_key| field_key.to_string()).collect();
        for field_key in have {
            if !ids.contains(&field_key) {
                map.remove(&mut transaction, &field_key);
            }
        }
    }
    sync_object_into_map(&mut transaction, &meta_map, &rest);
    true
}

fn hint_id(item: &Value) -> Option<&str> {
    item.get("id").and_then(|id| id.as_str())
}

/// Lists the canvas items of `map`, ordered like the hint, then the rest by UTF-16 order.
fn canvas_list(transaction: &yrs::Transaction, map: &MapRef, hint_arr: &[Value]) -> Vec<Value> {
    let hint_ids: Vec<Option<String>> = hint_arr.iter().map(|item| hint_id(item).map(String::from)).collect();
    let ids: Vec<String> = map.keys(transaction).map(|field_key| field_key.to_string()).collect();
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
    rest.sort_by(|left_id, right_id| cmp_utf16(left_id, right_id));
    ordered.extend(rest);
    ordered
        .into_iter()
        .map(|id| {
            let hinted = hint_arr.iter().find(|item| hint_id(item) == Some(id.as_str()));
            let obj = match map.get(transaction, &id) {
                Some(Out::YMap(inner)) => map_to_object(transaction, &inner),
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
    let transaction = doc.transact();
    let hint_items = |name: &str| -> Vec<Value> {
        match hint_value.get(name) {
            Some(Value::Array(items)) => items.clone(),
            _ => Vec::new(),
        }
    };
    let nodes = canvas_list(&transaction, &nodes_map, &hint_items("nodes"));
    let edges = canvas_list(&transaction, &edges_map, &hint_items("edges"));
    let meta = order_like(
        &Value::Object(map_to_object(&transaction, &meta_map)),
        Some(&hint_value),
        &[],
    );
    let mut parts = vec![
        format!("\t\"nodes\":[{}]", canvas_lines(&nodes)),
        format!("\t\"edges\":[{}]", canvas_lines(&edges)),
    ];
    if let Value::Object(fields) = meta {
        for (field_key, value) in fields {
            parts.push(format!(
                "\t{}:{}",
                serde_json::to_string(&field_key).unwrap(),
                serde_json::to_string(&value).unwrap()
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
                serde_json::from_str::<Value>(raw).map(js_order).map_err(|_| ParseError)
            }
        }
        _ => match parse_yaml(raw)? {
            Value::Null => Ok(Value::Object(Obj::new())),
            value => Ok(value),
        },
    }
}

fn apply_data(doc: &Doc, format: Format, raw: &str, origin: &str) -> bool {
    let Ok(value) = parse_data(format, raw) else {
        return false;
    };
    let keys: Vec<String> = value
        .as_object()
        .map(|object| object.keys().cloned().collect())
        .unwrap_or_default();
    let (root, root_order) = (doc.get_or_insert_map("root"), doc.get_or_insert_array("rootOrder"));
    let mut transaction = doc.transact_mut_with(origin);
    set_root(&mut transaction, &root, &value);
    sync_order(&mut transaction, &root_order, &keys);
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
    fn begin_array_value<W: ?Sized + std::io::Write>(&mut self, w: &mut W, is_first: bool) -> std::io::Result<()> {
        self.0.begin_array_value(w, is_first)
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
    fn begin_object_key<W: ?Sized + std::io::Write>(&mut self, w: &mut W, is_first: bool) -> std::io::Result<()> {
        self.0.begin_object_key(w, is_first)
    }
    fn begin_object_value<W: ?Sized + std::io::Write>(&mut self, w: &mut W) -> std::io::Result<()> {
        self.0.begin_object_value(w)
    }
    fn end_object_value<W: ?Sized + std::io::Write>(&mut self, w: &mut W) -> std::io::Result<()> {
        self.0.end_object_value(w)
    }
    fn write_f64<W: ?Sized + std::io::Write>(&mut self, w: &mut W, value: f64) -> std::io::Result<()> {
        w.write_all(js_float(value).as_bytes())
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
    let hash_value = hint.and_then(|hint_text| parse_data_hint(format, hint_text));
    let (root, root_order) = (doc.get_or_insert_map("root"), doc.get_or_insert_array("rootOrder"));
    let transaction = doc.transact();
    let order = array_strings(&transaction, &root_order);
    let value = get_root(&transaction, &root, hash_value.as_ref(), &order);
    drop(transaction);
    if format == Format::Json {
        let out = json_stringify(&value, &indent_of(hint));
        return if hint.is_some_and(|hint_text| hint_text.ends_with('\n')) {
            out + "\n"
        } else {
            out
        };
    }
    if let (Value::Object(fields), Some(Value::Object(_))) = (&value, &hash_value) {
        return patch_yaml(hint, fields);
    }
    yaml_fresh(&value)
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
            let mut transaction = doc.transact_mut_with(origin);
            apply_text_diff(&mut transaction, &body, raw);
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
        (Value::Object(mut remote_fields), Value::Object(local_fields)) => {
            for (field_key, value) in local_fields {
                let merged = match remote_fields.shift_remove(&field_key) {
                    Some(old) => merge_values(old, value),
                    None => value,
                };
                remote_fields.insert(field_key, merged);
            }
            Value::Object(remote_fields)
        }
        (_, local_fields) => local_fields,
    }
}

/// The sorted union of two JSON arrays of plugin IDs. None when one side is not an array.
pub fn merge_id_lists(remote: &str, local: &str) -> Option<String> {
    let mut ids: Vec<Value> = serde_json::from_str(remote).ok()?;
    ids.extend(serde_json::from_str::<Vec<Value>>(local).ok()?);
    ids.sort_by_cached_key(|id| id.as_str().map_or_else(|| id.to_string(), str::to_string));
    ids.dedup();
    serde_json::to_string_pretty(&ids).ok()
}

/// Merges the objects of two files that never shared history. Keys from both stay.
/// For a key in both, `local` wins. None when the format has no keys or a text does not parse.
pub fn merge_data(format: Format, remote: &str, local: &str) -> Option<String> {
    if !matches!(format, Format::Json | Format::Yaml) {
        return None;
    }
    let (remote_value, line) = (parse_data(format, remote).ok()?, parse_data(format, local).ok()?);
    if !remote_value.is_object() || !line.is_object() {
        return None;
    }
    let value = merge_values(remote_value, line);
    if format == Format::Json {
        let out = json_stringify(&value, &indent_of(Some(local)));
        return Some(if local.ends_with('\n') { out + "\n" } else { out });
    }
    Some(yaml_fresh(&value))
}

fn apply_disk_edit(base: &Obj, disk: &Obj, remote: &mut Obj) {
    for (field_key, disk_value) in disk {
        let old = base.get(field_key);
        if old == Some(disk_value) {
            continue;
        }
        match (old, disk_value, remote.get_mut(field_key)) {
            (Some(Value::Object(old)), Value::Object(disk_fields), Some(Value::Object(remote_fields))) => {
                apply_disk_edit(old, disk_fields, remote_fields);
            }
            _ => {
                remote.insert(field_key.clone(), disk_value.clone());
            }
        }
    }
    for field_key in base.keys() {
        if !disk.contains_key(field_key) {
            remote.shift_remove(field_key);
        }
    }
}

/// The keys that the disk edit changed since the last synced text, applied on top of the doc text.
/// Keys that only the doc changed stay. None when the format has no keys or a text does not parse.
pub fn merge_data_edit(format: Format, base: &str, disk: &str, remote: &str) -> Option<String> {
    if !matches!(format, Format::Json | Format::Yaml) {
        return None;
    }
    let (base_value, disk_value, mut remote_value) = (
        parse_data(format, base).ok()?,
        parse_data(format, disk).ok()?,
        parse_data(format, remote).ok()?,
    );
    let (Value::Object(base_fields), Value::Object(disk_fields), Value::Object(remote_fields)) =
        (&base_value, &disk_value, &mut remote_value)
    else {
        return None;
    };
    apply_disk_edit(base_fields, disk_fields, remote_fields);
    if format == Format::Json {
        let out = json_stringify(&remote_value, &indent_of(Some(disk)));
        return Some(if disk.ends_with('\n') { out + "\n" } else { out });
    }
    Some(patch_yaml(Some(disk), remote_fields))
}

pub fn content_equal(format: Format, left_text: &str, right_text: &str) -> bool {
    if left_text == right_text {
        return true;
    }
    match format {
        Format::Md => {
            let (left, right) = (split_note(left_text), split_note(right_text));
            left.body == right.body && left.front_matter.unwrap_or_default() == right.front_matter.unwrap_or_default()
        }
        Format::Canvas | Format::Json => match (
            serde_json::from_str::<Value>(left_text),
            serde_json::from_str::<Value>(right_text),
        ) {
            (Ok(left), Ok(right)) => js_order(left) == js_order(right),
            _ => false,
        },
        Format::Yaml => match (parse_yaml(left_text), parse_yaml(right_text)) {
            (Ok(left), Ok(right)) => non_null(left) == non_null(right),
            _ => false,
        },
        Format::Text => false,
    }
}

fn non_null(value: Value) -> Value {
    if value.is_null() {
        Value::Object(Obj::new())
    } else {
        value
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
        assert_eq!(
            serde_json::from_str::<Value>(&ra).unwrap(),
            serde_json::json!({"x": "y"})
        );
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
        assert_eq!(v, serde_json::json!({"a": 9, "n": {"x": 1, "y": 2}, "b": 2}));
    }

    #[test]
    fn merge_data_edit_keeps_remote_key_changes_on_a_stale_disk_edit() {
        let base = "{\n  \"a\": 1\n}\n";
        let m = merge_data_edit(
            Format::Json,
            base,
            "{\n  \"a\": 1,\n  \"c\": 3\n}\n",
            "{\"a\": 5, \"b\": 2}",
        )
        .unwrap();
        let v: Value = serde_json::from_str(&m).unwrap();
        assert_eq!(v, serde_json::json!({"a": 5, "b": 2, "c": 3}));
    }

    #[test]
    fn merge_data_edit_keeps_yaml_comments() {
        let base = "a: 1\n";
        let m = merge_data_edit(Format::Yaml, base, "# note\na: 1\nc: 3\n", "a: 5\n").unwrap();
        assert!(m.contains("# note"));
        assert!(m.contains("a: 5") && m.contains("c: 3"));
    }

    #[test]
    fn merge_data_edit_applies_a_disk_edit_with_no_remote_change() {
        let base = "{\"a\": 1, \"b\": 2}";
        let m = merge_data_edit(Format::Json, base, "{\"a\": 1, \"c\": 3}", base).unwrap();
        let v: Value = serde_json::from_str(&m).unwrap();
        assert_eq!(v, serde_json::json!({"a": 1, "c": 3}));
    }
}

#[cfg(test)]
mod app_json_syncs_the_toolbar {
    use super::*;
    use crate::codec::LOCAL;

    #[test]
    fn app_json_syncs_the_toolbar() {
        let doc = crate::codec::new_doc();
        assert!(apply_file(
            &doc,
            Format::Json,
            "{\n  \"a\": 1,\n  \"mobileToolbarCommands\": [\"x\"]\n}\n",
            LOCAL
        ));
        let v: Value = serde_json::from_str(&render_file(&doc, Format::Json, None)).unwrap();
        assert_eq!(v["mobileToolbarCommands"], serde_json::json!(["x"]));
    }
}

#[cfg(test)]
mod invalid_frontmatter_tests {
    use super::*;
    use crate::codec::LOCAL;

    #[test]
    fn invalid_frontmatter_is_not_applied_and_keeps_the_keys() {
        let doc = crate::codec::new_doc();
        assert!(apply_file(
            &doc,
            Format::Md,
            "---\nstatus: draft\ntags: [a]\n---\nbody\n",
            LOCAL
        ));
        assert!(!apply_file(
            &doc,
            Format::Md,
            "---\nstatus: draft\ntags: [x\n---\nbody\n",
            LOCAL
        ));
        let fm = doc.get_or_insert_map("fm");
        let obj = map_to_object(&doc.transact(), &fm);
        assert_eq!(obj.get("status").and_then(|v| v.as_str()), Some("draft"));
        assert_eq!(obj.len(), 2);
    }

    #[test]
    fn valid_frontmatter_applies_after_an_invalid_one() {
        let doc = crate::codec::new_doc();
        assert!(apply_file(&doc, Format::Md, "---\nstatus: draft\n---\nbody\n", LOCAL));
        assert!(!apply_file(
            &doc,
            Format::Md,
            "---\nstatus: draft\ntags: [x\n---\nbody\n",
            LOCAL
        ));
        assert!(apply_file(&doc, Format::Md, "---\nstatus: done\n---\nbody\n", LOCAL));
        let fm = doc.get_or_insert_map("fm");
        let obj = map_to_object(&doc.transact(), &fm);
        assert_eq!(obj.get("status").and_then(|v| v.as_str()), Some("done"));
    }
}

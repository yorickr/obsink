//! Merge of two edits of one file. All functions here are pure.

use obsink_protocol::ids::sha256_hex;
use serde_json::Value;
use similar::{Algorithm, DiffTag, capture_diff_slices};

use crate::codec::{Obj, js_order};
use crate::models::{Format, content_equal, indent_of, json_stringify, parse_data, patch_yaml, yaml_fresh};

struct Hunk<'a> {
    start: usize,
    end: usize,
    lines: Vec<&'a str>,
    ours: bool,
}

fn split_lines(text: &str) -> Vec<&str> {
    text.lines().collect()
}

/// The changed ranges of `base` that turn it into `side`.
fn hunks<'a>(base: &[&str], side: &[&'a str], ours: bool) -> Vec<Hunk<'a>> {
    capture_diff_slices(Algorithm::Myers, base, side)
        .iter()
        .filter(|operation| operation.tag() != DiffTag::Equal)
        .map(|operation| Hunk {
            start: operation.old_range().start,
            end: operation.old_range().end,
            lines: side[operation.new_range()].to_vec(),
            ours,
        })
        .collect()
}

/// An insertion at the start of a cluster that also starts there. Two insertions at one point conflict.
fn is_same_point_insert(hunk: &Hunk, start: usize) -> bool {
    hunk.start == hunk.end && hunk.start == start
}

/// Merges two line edits of the same base text. Where they overlap, `ours` stays.
pub fn merge_keeping_ours(base: &str, ours: &str, theirs: &str) -> String {
    if ours == theirs || theirs == base {
        return ours.to_string();
    }
    if ours == base {
        return theirs.to_string();
    }
    let base_lines = split_lines(base);
    let mut all = hunks(&base_lines, &split_lines(ours), true);
    all.extend(hunks(&base_lines, &split_lines(theirs), false));
    all.sort_by_key(|hunk| (hunk.start, hunk.end));
    let mut out: Vec<&str> = Vec::new();
    let mut pos = 0;
    let mut first = 0;
    while first < all.len() {
        let (start, mut end) = (all[first].start, all[first].end);
        let mut last = first + 1;
        while last < all.len() && (all[last].start < end || is_same_point_insert(&all[last], start)) {
            end = end.max(all[last].end);
            last += 1;
        }
        let cluster = &all[first..last];
        let take_ours = cluster.iter().any(|hunk| hunk.ours);
        out.extend_from_slice(&base_lines[pos..start]);
        let mut at = start;
        for hunk in cluster.iter().filter(|hunk| hunk.ours == take_ours) {
            out.extend_from_slice(&base_lines[at..hunk.start]);
            out.extend_from_slice(&hunk.lines);
            at = hunk.end;
        }
        out.extend_from_slice(&base_lines[at..end]);
        pos = end;
        first = last;
    }
    out.extend_from_slice(&base_lines[pos..]);
    let trailing = if ours == base { theirs } else { ours }.ends_with('\n');
    let mut body = out.join("\n");
    if trailing && !out.is_empty() {
        body.push('\n');
    }
    body
}

fn merge_values(remote: Value, local: Value) -> Value {
    match (remote, local) {
        (Value::Object(mut remote_fields), Value::Object(local_fields)) => {
            for (field_key, value) in local_fields {
                // A key of both keeps its place, as in the plugin.
                match remote_fields.get_mut(&field_key) {
                    Some(old) => *old = merge_values(old.take(), value),
                    None => {
                        remote_fields.insert(field_key, value);
                    }
                }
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
    // Integer keys come first, as in the plugin.
    let value = js_order(merge_values(remote_value, line));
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
    let remote_value = js_order(remote_value);
    if format == Format::Json {
        let out = json_stringify(&remote_value, &indent_of(Some(disk)));
        return Some(if disk.ends_with('\n') { out + "\n" } else { out });
    }
    Some(patch_yaml(Some(disk), remote_value.as_object()?))
}

/// True when the disk text is not the one that the device last wrote or read. `saved` holds the hashes of
/// that text: the one the reconcile started with and the current one.
pub fn is_disk_edit(disk: &str, saved: &[Option<&str>]) -> bool {
    let content_hash = sha256_hex(disk.as_bytes());
    saved.iter().any(|hash| *hash != Some(content_hash.as_str()))
}

/// The text to put into the doc for a disk edit: the disk text, plus what the doc got since `base`, the text
/// that the file and the doc last agreed on. None (skip) when the disk has no edit.
pub fn merge_disk_edit(
    format: Format,
    base: Option<&str>,
    saved: &[Option<&str>],
    disk: &str,
    remote: &str,
) -> Option<String> {
    if !is_disk_edit(disk, saved) {
        return None;
    }
    let base = base.filter(|base| saved.first().copied().flatten() == Some(sha256_hex(base.as_bytes()).as_str()));
    let Some(base) = base.filter(|base| !content_equal(format, remote, base)) else {
        return Some(disk.to_string());
    };
    if matches!(format, Format::Json | Format::Yaml) {
        return Some(merge_data_edit(format, base, disk, remote).unwrap_or_else(|| disk.to_string()));
    }
    Some(merge_keeping_ours(base, disk, remote))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_both_edits_and_ours_on_overlap() {
        let base = "one\ntwo\nthree\n";
        assert_eq!(
            merge_keeping_ours(base, "one\ntwo\nthree L\n", "one R\ntwo\nthree\n"),
            "one R\ntwo\nthree L\n"
        );
        assert_eq!(
            merge_keeping_ours(base, "one L\ntwo\nthree\n", "one R\ntwo\nthree R\n"),
            "one L\ntwo\nthree R\n"
        );
    }

    #[test]
    fn two_insertions_at_one_point_keep_ours() {
        assert_eq!(merge_keeping_ours("", "a\n", "b\n"), "a\n");
    }

    #[test]
    fn keeps_both_edits_between_repeated_blank_lines() {
        let base = "a\n\nb\n\nc\n\nd\n";
        assert_eq!(
            merge_keeping_ours(base, "a\n\nb L\n\nc\n\nd\n", "a\n\nb\n\nc\n\nd R\n"),
            "a\n\nb L\n\nc\n\nd R\n"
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

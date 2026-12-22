use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use obsink::attachment::{
    AttachmentChange, AttachmentChangeInput, RenameChange, RenameChangeInput, attachment_change, rename_change,
};
use obsink::codec::{LOCAL, REMOTE, apply_update, encode_diff, encode_full, new_doc, sv_bytes};
use obsink::crypto::{Codec, Kind, derive_master_key};
use obsink::merge::{merge_changed_during_write, merge_data, merge_disk_edit, merge_id_lists};
use obsink::models::{Format, apply_file, content_equal, render_file};
use obsink::remote_delete::{RemoteDelete, RemoteDeleteInput, remote_delete};
use obsink_protocol::http::KdfParams;
use obsink_protocol::ids::sha256_hex;
use obsink_protocol::testkit::{jstr as s, load_vector, vector_path};
use serde_json::Value;
use yrs::Doc;

fn load() -> Value {
    load_vector("models.json")
}

fn fmt(s: &str) -> Format {
    match s {
        "md" => Format::Md,
        "canvas" => Format::Canvas,
        "json" => Format::Json,
        "yaml" => Format::Yaml,
        _ => Format::Text,
    }
}

fn doc_from(b64: &str) -> Doc {
    let d = new_doc();
    apply_update(&d, &B64.decode(b64).unwrap(), REMOTE).unwrap();
    d
}

fn comment_lines(t: &str) -> Vec<String> {
    t.lines()
        .filter(|l| l.trim_start().starts_with('#'))
        .map(|l| l.trim().to_string())
        .collect()
}

fn check(case: &Value, what: &str, got: &str, expected: &str, format: Format) {
    let name = s(case, "name");
    if got == expected {
        return;
    }
    let style_only = case["styleOnly"].as_bool().unwrap_or(false);
    assert!(
        style_only && content_equal(format, got, expected),
        "{name} {what}\n got:      {got:?}\n expected: {expected:?}"
    );
    for c in comment_lines(expected) {
        assert!(got.contains(&c), "{name} {what}: comment {c:?} lost in {got:?}");
    }
}

#[test]
fn ts_updates_decode_and_render() {
    for c in load()["cases"].as_array().unwrap() {
        let f = fmt(s(c, "format"));
        let base = doc_from(s(c, "update_base"));
        check(c, "render base", &render_file(&base, f, None), s(c, "rendered_base"), f);
        apply_update(&base, &B64.decode(s(c, "update_edit")).unwrap(), REMOTE).unwrap();
        check(
            c,
            "render edit with hint",
            &render_file(&base, f, Some(s(c, "base"))),
            s(c, "rendered_edit_hint"),
            f,
        );
        check(
            c,
            "render edit no hint",
            &render_file(&base, f, None),
            s(c, "rendered_edit_nohint"),
            f,
        );
        let full = doc_from(s(c, "update_full"));
        check(
            c,
            "render full",
            &render_file(&full, f, None),
            s(c, "rendered_edit_nohint"),
            f,
        );
    }
}

#[test]
fn rust_apply_matches_ts_render() {
    for c in load()["cases"].as_array().unwrap() {
        let f = fmt(s(c, "format"));
        let d = new_doc();
        apply_file(&d, f, s(c, "base"), LOCAL);
        check(
            c,
            "rust apply base",
            &render_file(&d, f, None),
            s(c, "rendered_base"),
            f,
        );
        apply_file(&d, f, s(c, "edited"), LOCAL);
        check(
            c,
            "rust apply edited, hint",
            &render_file(&d, f, Some(s(c, "base"))),
            s(c, "rendered_edit_hint"),
            f,
        );
    }
}

#[test]
fn rust_edit_on_ts_state_keeps_content() {
    for c in load()["cases"].as_array().unwrap() {
        let f = fmt(s(c, "format"));
        let d = doc_from(s(c, "update_base"));
        apply_file(&d, f, s(c, "edited"), LOCAL);
        let out = render_file(&d, f, Some(s(c, "base")));
        if s(c, "name") == "json-set" {
            let mut got: Vec<String> = serde_json::from_str(&out).unwrap();
            let mut want: Vec<String> = serde_json::from_str(s(c, "edited")).unwrap();
            got.sort();
            want.sort();
            assert_eq!(got, want);
            continue;
        }
        assert!(
            content_equal(f, &out, s(c, "edited")) || f == Format::Text && out == s(c, "edited"),
            "{}: {out:?}",
            s(c, "name")
        );
    }
}

#[test]
fn sealed_snapshots_open_and_apply() {
    let v = load();
    let crypto = load_vector("crypto.json");
    let master: [u8; 32] = hex::decode(s(&crypto, "master_key_hex")).unwrap().try_into().unwrap();
    let codec = Codec::new(&master);
    let _ = (derive_master_key, KdfParams::INTERACTIVE);
    for c in v["cases"].as_array().unwrap() {
        let f = fmt(s(c, "format"));
        let sealed = hex::decode(s(c, "sealed_snapshot_hex")).unwrap();
        let plain = codec.open(Kind::Snapshot, s(&v, "doc_id"), &sealed).unwrap();
        assert_eq!(B64.encode(&plain), s(c, "update_full"), "{}", s(c, "name"));
        let d = new_doc();
        apply_update(&d, &plain, REMOTE).unwrap();
        check(
            c,
            "snapshot render",
            &render_file(&d, f, None),
            s(c, "rendered_edit_nohint"),
            f,
        );
    }
}

#[test]
fn write_rust_vectors() {
    if std::env::var("OBSINK_WRITE_VECTORS").is_err() {
        return;
    }
    let v = load();
    let mut out = Vec::new();
    for c in v["cases"].as_array().unwrap() {
        let f = fmt(s(c, "format"));
        let d = new_doc();
        apply_file(&d, f, s(c, "base"), LOCAL);
        let update_base = encode_full(&d);
        let sv = sv_bytes(&d);
        apply_file(&d, f, s(c, "edited"), LOCAL);
        out.push(serde_json::json!({
            "name": s(c, "name"),
            "update_base": B64.encode(update_base),
            "update_edit": B64.encode(encode_diff(&d, &sv)),
            "rendered_base": render_file(&doc_from(&B64.encode(encode_full(&d))), f, None),
        }));
    }
    std::fs::write(
        vector_path("rust-models.json"),
        serde_json::to_string_pretty(&serde_json::json!({ "cases": out })).unwrap() + "\n",
    )
    .unwrap();
}

#[test]
fn settings_files_parse_like_the_plugin() {
    for case in load_vector("settings.json")["cases"].as_array().unwrap() {
        let name = s(case, "name");
        let parsed = obsink::settings::parse(s(case, "input"));
        assert_eq!(parsed.is_ok(), case["valid"].as_bool().unwrap(), "{name}");
        if let Ok(settings) = parsed {
            if let Some(limit) = case["values"]["largeFileLimitMiB"].as_u64() {
                assert_eq!(u64::from(settings.large_file_limit_mib), limit, "{name}");
            }
            if let Some(allowlist) = case["values"].get("allowlist") {
                assert_eq!(serde_json::json!(settings.allowlist), *allowlist, "{name}");
            }
            if let Some(rule) = case["values"].get("massDelete") {
                assert_eq!(serde_json::json!(settings.mass_delete), *rule, "{name}");
            }
        }
    }
}

#[test]
fn merge_decisions_match_the_plugin() {
    let vectors = load_vector("merge.json");
    let cases = |kind: &str| vectors[kind].as_array().unwrap().clone();
    let mut wrong = Vec::new();
    let mut check = |case: &Value, got: Option<String>| {
        let same = match (got.as_deref(), case["expected"].as_str()) {
            // A styleOnly case may differ in layout, but keeps the content and every comment.
            (Some(got), Some(expected)) if case["styleOnly"].as_bool() == Some(true) => {
                let comments = expected.lines().filter_map(|line| line.find('#').map(|at| &line[at..]));
                content_equal(fmt(s(case, "format")), got, expected) && comments.into_iter().all(|c| got.contains(c))
            }
            (got, expected) => got == expected,
        };
        if !same {
            wrong.push(format!(
                "{}: got {got:?}, expected {}",
                s(case, "name"),
                case["expected"]
            ));
        }
    };
    for case in cases("diskEdit") {
        let saved = case["saved"].as_str().map(|text| sha256_hex(text.as_bytes()));
        let got = merge_disk_edit(
            fmt(s(&case, "format")),
            case["base"].as_str(),
            &[saved.as_deref()],
            s(&case, "disk"),
            s(&case, "remote"),
        );
        check(&case, got);
    }
    for case in cases("duringWrite") {
        let got = merge_changed_during_write(
            fmt(s(&case, "format")),
            s(&case, "read"),
            s(&case, "disk"),
            s(&case, "remote"),
        );
        check(&case, Some(got));
    }
    for case in cases("data") {
        check(
            &case,
            merge_data(fmt(s(&case, "format")), s(&case, "remote"), s(&case, "local")),
        );
    }
    for case in cases("idLists") {
        check(&case, merge_id_lists(s(&case, "remote"), s(&case, "local")));
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn remote_delete_vectors() {
    for case in load_vector("remote-delete.json").as_array().unwrap() {
        let flag = |key: &str| case[key].as_bool().unwrap();
        let got = remote_delete(RemoteDeleteInput {
            newer: flag("newer"),
            synced: flag("synced"),
            pending: flag("pending"),
            known: flag("known"),
            unsent: flag("unsent"),
        });
        let expected = match s(case, "expected") {
            "remove" => RemoteDelete::Remove,
            "keep" => RemoteDelete::Keep,
            _ => RemoteDelete::Ignore,
        };
        assert_eq!(got, expected, "{}", s(case, "name"));
    }
}

#[test]
fn attachment_vectors() {
    for case in load_vector("attachment.json")["changes"].as_array().unwrap() {
        let flag = |key: &str| case[key].as_bool().unwrap();
        let got = attachment_change(AttachmentChangeInput {
            file: flag("file"),
            synced: flag("synced"),
            remote: flag("remote"),
            edited: flag("edited"),
            same: case["same"].as_bool(),
        });
        let expected = match s(case, "expected") {
            "upload" => AttachmentChange::Upload,
            "download" => AttachmentChange::Download,
            "adopt" => AttachmentChange::Adopt,
            "aside" => AttachmentChange::Aside,
            "delete" => AttachmentChange::Delete,
            "wait" => AttachmentChange::Wait,
            other => panic!("unknown outcome {other}"),
        };
        assert_eq!(got, expected, "{}", s(case, "name"));
    }
}

#[test]
fn rename_vectors() {
    for case in load_vector("attachment.json")["renames"].as_array().unwrap() {
        let flag = |key: &str| case[key].as_bool().unwrap();
        let got = rename_change(RenameChangeInput {
            target: flag("target"),
            same: flag("same"),
            synced: flag("synced"),
            merges: flag("merges"),
        });
        let expected = match s(case, "expected") {
            "move" => RenameChange::Move,
            "replace" => RenameChange::Replace,
            "stepAside" => RenameChange::StepAside,
            "merge" => RenameChange::Merge,
            "aside" => RenameChange::Aside,
            other => panic!("unknown outcome {other}"),
        };
        assert_eq!(got, expected, "{}", s(case, "name"));
    }
}

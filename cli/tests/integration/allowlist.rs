use super::common::*;

const NOTE: &str = "private/a.md";
const NARROW: &str = r#"{"allowlist": [".obsidian/**", "**/*.canvas"]}"#;

/// Two devices that hold the same note. A then narrows its allowlist. B does not have that setting yet.
fn narrowed_on_a() -> (Server, Dev, Dev) {
    let (s, a, b) = pair();
    a.write(NOTE, "one\n");
    a.write("keep.canvas", "{}");
    a.once();
    b.once();
    a.write(".obsidian/obsink-settings.json", NARROW);
    (s, a, b)
}

#[test]
fn a_remote_edit_of_an_excluded_file_does_not_reach_the_disk() {
    let (_s, a, b) = narrowed_on_a();
    b.write(NOTE, "two\n");
    b.once();
    a.once();
    assert_eq!(a.read(NOTE).as_deref(), Some("one\n"));
}

#[test]
fn a_remote_delete_of_an_excluded_file_keeps_the_file() {
    let (_s, a, b) = narrowed_on_a();
    std::fs::remove_file(b.path(NOTE)).unwrap();
    b.once();
    a.once();
    assert_eq!(a.read(NOTE).as_deref(), Some("one\n"));
}

const WITH_ZIP: &str = r#"{"allowlist": [".obsidian/**", "**/*.md", "**/*.zip"]}"#;

fn add_zip(a: &Dev) {
    a.write(".obsidian/obsink-settings.json", WITH_ZIP);
    a.write("x.zip", "zip");
    a.once();
}

#[test]
fn a_new_device_gets_the_files_that_the_synced_allowlist_permits() {
    let (_s, a, b) = pair();
    add_zip(&a);
    b.once();
    assert!(b.exists(".obsidian/obsink-settings.json"));
    assert_eq!(b.read("x.zip").as_deref(), Some("zip"));
}

#[test]
fn an_existing_device_gets_a_file_after_its_pattern_is_added() {
    let (_s, a, b) = pair();
    a.write(".obsidian/obsink-settings.json", NARROW);
    a.once();
    b.once();
    add_zip(&a);
    b.once();
    assert_eq!(b.read("x.zip").as_deref(), Some("zip"));
}

#[test]
fn an_edit_made_while_excluded_survives_the_next_local_edit() {
    let (_s, a, b) = narrowed_on_a();
    b.write(NOTE, "one\ntwo\n");
    b.once();
    a.once();
    a.write(
        ".obsidian/obsink-settings.json",
        r#"{"allowlist": [".obsidian/**", "**/*.canvas", "**/*.md"]}"#,
    );
    a.once();
    assert_eq!(a.read(NOTE).as_deref(), Some("one\ntwo\n"));
}

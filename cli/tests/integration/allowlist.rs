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

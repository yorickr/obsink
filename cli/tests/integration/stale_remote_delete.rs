use super::common::*;

#[cfg(unix)]
fn set_writable(dir: &std::path::Path, on: bool) {
    use std::os::unix::fs::PermissionsExt;
    let mode = if on { 0o755 } else { 0o555 };
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(mode)).unwrap();
}

#[cfg(unix)]
#[test]
fn remote_delete_after_a_held_remote_edit_stays_deleted() {
    let (_s, a, b) = pair();
    for i in 0..10 {
        a.write(&format!("keep/k{i}.md"), format!("keep {i}\n"));
    }
    a.write("d/n.md", "one\ntwo\n");
    a.once();
    b.once();
    a.write("d/n.md", "one REMOTE\ntwo\n");
    a.once();
    set_writable(&b.path("d"), false);
    b.once_status(&[]);
    std::fs::remove_file(a.path("d/n.md")).unwrap();
    a.once();
    b.once_status(&[]);
    set_writable(&b.path("d"), true);
    b.once();
    a.once();
    b.once();
    assert_eq!(a.read("d/n.md"), None);
    assert_eq!(b.read("d/n.md"), None);
}

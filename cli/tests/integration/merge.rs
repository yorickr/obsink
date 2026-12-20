use obsink::linediff::merge3;

#[test]
fn edits_on_adjacent_lines_both_survive() {
    let base = "one\ntwo\nthree\n";
    let merged = merge3(base, "one L\ntwo\nthree\n", "one\ntwo R\nthree\n");
    assert_eq!(merged, "one L\ntwo R\nthree\n");
}

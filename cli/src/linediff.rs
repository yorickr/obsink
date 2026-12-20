//! Line merge of two edits of one text.

use similar::{Algorithm, DiffTag, capture_diff_slices};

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
pub fn merge3(base: &str, ours: &str, theirs: &str) -> String {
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

#[cfg(test)]
mod tests {
    use super::merge3;

    #[test]
    fn keeps_both_edits_and_ours_on_overlap() {
        let base = "one\ntwo\nthree\n";
        assert_eq!(
            merge3(base, "one\ntwo\nthree L\n", "one R\ntwo\nthree\n"),
            "one R\ntwo\nthree L\n"
        );
        assert_eq!(
            merge3(base, "one L\ntwo\nthree\n", "one R\ntwo\nthree R\n"),
            "one L\ntwo\nthree R\n"
        );
    }

    #[test]
    fn two_insertions_at_one_point_keep_ours() {
        assert_eq!(merge3("", "a\n", "b\n"), "a\n");
    }

    #[test]
    fn keeps_both_edits_between_repeated_blank_lines() {
        let base = "a\n\nb\n\nc\n\nd\n";
        assert_eq!(
            merge3(base, "a\n\nb L\n\nc\n\nd\n", "a\n\nb\n\nc\n\nd R\n"),
            "a\n\nb L\n\nc\n\nd R\n"
        );
    }
}

//! Line merge of two edits of one text.

const MAX_CELLS: usize = 4_000_000;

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
    let prefix = base.iter().zip(side).take_while(|(left, right)| left == right).count();
    let suffix = base[prefix..]
        .iter()
        .rev()
        .zip(side[prefix..].iter().rev())
        .take_while(|(left, right)| left == right)
        .count();
    let left = &base[prefix..base.len() - suffix];
    let right = &side[prefix..side.len() - suffix];
    let width = right.len() + 1;
    // shortcut: a very large changed block counts as one hunk; use a linear-space diff if that loses edits.
    let mut common = Vec::new();
    if left.len().saturating_mul(right.len()) <= MAX_CELLS {
        let mut length = vec![0u32; (left.len() + 1) * width];
        for i in (0..left.len()).rev() {
            for j in (0..right.len()).rev() {
                length[i * width + j] = if left[i] == right[j] {
                    length[(i + 1) * width + j + 1] + 1
                } else {
                    length[(i + 1) * width + j].max(length[i * width + j + 1])
                };
            }
        }
        let (mut i, mut j) = (0, 0);
        while i < left.len() && j < right.len() {
            if left[i] == right[j] {
                common.push((i, j));
                i += 1;
                j += 1;
            } else if length[(i + 1) * width + j] >= length[i * width + j + 1] {
                i += 1;
            } else {
                j += 1;
            }
        }
    }
    common.push((left.len(), right.len()));
    let (mut i, mut j) = (0, 0);
    let mut out = Vec::new();
    for (next_i, next_j) in common {
        if next_i > i || next_j > j {
            out.push(Hunk {
                start: prefix + i,
                end: prefix + next_i,
                lines: right[j..next_j].to_vec(),
                ours,
            });
        }
        (i, j) = (next_i + 1, next_j + 1);
    }
    out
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
        while last < all.len() && all[last].start <= end {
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
        assert_eq!(merge3(base, "one\ntwo\nthree L\n", "one R\ntwo\nthree\n"), "one R\ntwo\nthree L\n");
        assert_eq!(merge3(base, "one L\ntwo\nthree\n", "one R\ntwo\nthree R\n"), "one L\ntwo\nthree R\n");
    }
}

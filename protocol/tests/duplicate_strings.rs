use proc_macro2::{Delimiter, TokenStream, TokenTree};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

const THRESHOLD: usize = 3;
const MIN_LENGTH: usize = 10;
const IGNORED: &str = "application/json";

fn count_strings(tokens: TokenStream, counts: &mut BTreeMap<String, usize>) {
    let mut after_hash = false;

    for token in tokens {
        let is_hash = matches!(&token, TokenTree::Punct(punct) if matches!(punct.as_char(), '#' | '!'));

        match token {
            TokenTree::Group(group) if after_hash && group.delimiter() == Delimiter::Bracket => {}
            TokenTree::Group(group) => count_strings(group.stream(), counts),
            TokenTree::Literal(literal) => {
                if let syn::Lit::Str(string) = syn::Lit::new(literal) {
                    let value = string.value().trim().to_owned();
                    let is_word = value.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');

                    if value.len() >= MIN_LENGTH && !is_word && value != IGNORED {
                        *counts.entry(value).or_default() += 1;
                    }
                }
            }
            _ => {}
        }

        after_hash = is_hash;
    }
}

fn check_dir(dir: &Path, found: &mut Vec<String>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();

        if path.is_dir() {
            check_dir(&path, found);
        } else if path.extension().is_some_and(|extension| extension == "rs") {
            let mut counts = BTreeMap::new();
            let source = fs::read_to_string(&path).unwrap();

            count_strings(source.parse().unwrap(), &mut counts);

            for (value, count) in counts.into_iter().filter(|(_, count)| *count >= THRESHOLD) {
                found.push(format!("{}: {count}x {value:?}", path.display()));
            }
        }
    }
}

#[test]
fn no_duplicate_strings() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let mut found = Vec::new();

    for source_dir in ["protocol/src", "server/src", "cli/src"] {
        check_dir(&root.join(source_dir), &mut found);
    }

    found.sort();
    assert!(found.is_empty(), "define a constant for:\n{}", found.join("\n"));
}

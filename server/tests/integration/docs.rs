use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

fn rs_files(dir: &Path, out: &mut Vec<std::path::PathBuf>) {
    for e in fs::read_dir(dir).unwrap() {
        let p = e.unwrap().path();
        if p.is_dir() {
            rs_files(&p, out);
        } else if p.extension().is_some_and(|x| x == "rs") {
            out.push(p);
        }
    }
}

fn env_name(s: &str) -> Option<&str> {
    let end = s
        .find(|c: char| !(c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_'))
        .unwrap_or(s.len());
    (s.starts_with("OBSINK_") && end > "OBSINK_".len()).then(|| &s[..end])
}

#[test]
fn server_settings_match_configuration_doc() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut files = Vec::new();
    rs_files(&root.join("src"), &mut files);
    let mut code = BTreeSet::new();
    for f in files {
        for part in fs::read_to_string(f).unwrap().split("\"OBSINK_").skip(1) {
            if let Some(n) = env_name(&format!("OBSINK_{part}")) {
                if part[n.len() - "OBSINK_".len()..].starts_with('"') {
                    code.insert(n.to_string());
                }
            }
        }
    }

    let doc = fs::read_to_string(root.join("../docs/reference/configuration.md")).unwrap();
    let mut docs = BTreeSet::new();
    let mut in_server = false;
    for line in doc.lines() {
        if line.starts_with("## ") {
            in_server = line == "## Server";
        } else if in_server && line.starts_with('|') {
            if let Some(rest) = line.split('`').nth(1) {
                if env_name(rest).is_some() {
                    docs.insert(rest.to_string());
                }
            }
        }
    }

    let missing_in_docs: Vec<_> = code.difference(&docs).collect();
    let missing_in_code: Vec<_> = docs.difference(&code).collect();
    assert!(
        missing_in_docs.is_empty() && missing_in_code.is_empty(),
        "in code, not in docs/reference/configuration.md: {missing_in_docs:?}\nin docs, not in code: {missing_in_code:?}"
    );
}

use unicode_normalization::UnicodeNormalization;

#[derive(Debug, PartialEq, Eq)]
pub struct InvalidPath;

pub fn normalize_path(p: &str) -> Result<String, InvalidPath> {
    let mut s: String = p.replace('\\', "/").nfc().collect();
    let mut collapsed = String::with_capacity(s.len());
    let mut prev_slash = false;
    for c in s.chars() {
        if c == '/' {
            if prev_slash {
                continue;
            }
            prev_slash = true;
        } else {
            prev_slash = false;
        }
        collapsed.push(c);
    }
    s = collapsed;
    while let Some(rest) = s.strip_prefix("./") {
        s = rest.to_string();
    }
    let s = s.trim_start_matches('/').trim_end_matches('/').to_string();
    if s.is_empty() || s.split('/').any(|x| x.is_empty() || x == ".." || x == ".") {
        return Err(InvalidPath);
    }
    Ok(s)
}

pub fn fold_path(p: &str) -> String {
    match normalize_path(p) {
        Ok(n) => n.to_lowercase().nfc().collect(),
        Err(_) => p.to_lowercase().nfc().collect(),
    }
}

pub fn ext_of(p: &str) -> String {
    let base = base_of(p);
    match base.rfind('.') {
        Some(i) if i > 0 => base[i + 1..].to_lowercase(),
        _ => String::new(),
    }
}

pub fn dir_of(p: &str) -> &str {
    p.rfind('/').map_or("", |i| &p[..i])
}

pub fn base_of(p: &str) -> &str {
    &p[p.rfind('/').map_or(0, |i| i + 1)..]
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn vectors() -> Value {
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../protocol/vectors/paths.json"
        );
        serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
    }

    #[test]
    fn normalize_vectors() {
        for v in vectors()["normalize"].as_array().unwrap() {
            assert_eq!(
                normalize_path(v["in"].as_str().unwrap()).unwrap(),
                v["out"].as_str().unwrap()
            );
        }
    }

    #[test]
    fn invalid_vectors() {
        for v in vectors()["invalid"].as_array().unwrap() {
            assert!(normalize_path(v.as_str().unwrap()).is_err(), "{v}");
        }
    }

    #[test]
    fn fold_vectors() {
        for v in vectors()["fold"].as_array().unwrap() {
            assert_eq!(
                fold_path(v["in"].as_str().unwrap()),
                v["out"].as_str().unwrap()
            );
        }
    }

    #[test]
    fn helpers() {
        assert_eq!(ext_of("a/b.MD"), "md");
        assert_eq!(ext_of("a/.hidden"), "");
        assert_eq!(dir_of("a/b/c.md"), "a/b");
        assert_eq!(base_of("a/b/c.md"), "c.md");
    }
}

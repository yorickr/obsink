use unicode_normalization::UnicodeNormalization;

#[derive(Debug, PartialEq, Eq)]
pub struct InvalidPath;

pub fn normalize_path(path: &str) -> Result<String, InvalidPath> {
    let mut clean_path: String = path.replace('\\', "/").nfc().collect();
    let mut collapsed = String::with_capacity(clean_path.len());
    let mut prev_slash = false;
    for chr in clean_path.chars() {
        if chr == '/' {
            if prev_slash {
                continue;
            }
            prev_slash = true;
        } else {
            prev_slash = false;
        }
        collapsed.push(chr);
    }
    clean_path = collapsed;
    while let Some(rest) = clean_path.strip_prefix("./") {
        clean_path = rest.to_string();
    }
    let clean_path = clean_path.trim_start_matches('/').trim_end_matches('/').to_string();
    if clean_path.is_empty() || clean_path.split('/').any(|x| x.is_empty() || x == ".." || x == ".") {
        return Err(InvalidPath);
    }
    Ok(clean_path)
}

pub fn fold_path(path: &str) -> String {
    match normalize_path(path) {
        Ok(normal) => normal.to_lowercase().nfc().collect(),
        Err(_) => path.to_lowercase().nfc().collect(),
    }
}

pub fn ext_of(path: &str) -> String {
    let base = base_of(path);
    match base.rfind('.') {
        Some(i) if i > 0 => base[i + 1..].to_lowercase(),
        _ => String::new(),
    }
}

pub fn dir_of(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..i])
}

pub fn base_of(path: &str) -> &str {
    &path[path.rfind('/').map_or(0, |i| i + 1)..]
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

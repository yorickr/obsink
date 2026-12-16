use unicode_normalization::UnicodeNormalization;

#[derive(Debug, PartialEq, Eq)]
pub struct InvalidPath;

#[derive(Debug, PartialEq, Eq)]
pub struct InvalidPattern(pub String);

impl std::fmt::Display for InvalidPattern {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "invalid pattern {:?}", self.0)
    }
}

impl std::error::Error for InvalidPattern {}

/// The compiled path patterns of the paths that sync.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Allowlist {
    patterns: Vec<Vec<String>>,
}

impl Allowlist {
    /// True when one pattern matches the whole path.
    pub fn matches(&self, path: &str) -> bool {
        if normalize_path(path).is_err() {
            return false;
        }
        let folded = fold_path(path);
        let segments: Vec<&str> = folded.split('/').collect();
        self.patterns.iter().any(|pattern| match_segments(pattern, &segments))
    }

    /// True when a pattern segment that starts with `.` matches this name.
    pub fn names_hidden(&self, name: &str) -> bool {
        let folded = fold_path(name);
        self.patterns
            .iter()
            .flatten()
            .any(|segment| segment.starts_with('.') && segment_matches(segment, &folded))
    }
}

pub fn compile_allowlist(patterns: &[String]) -> Result<Allowlist, InvalidPattern> {
    let compile = |pattern: &String| {
        if pattern.split('/').any(|segment| matches!(segment, "" | "." | "..")) {
            return Err(InvalidPattern(pattern.clone()));
        }
        let folded: String = pattern.to_lowercase().nfc().collect();
        Ok(folded.split('/').map(str::to_string).collect())
    };
    Ok(Allowlist {
        patterns: patterns.iter().map(compile).collect::<Result<_, _>>()?,
    })
}

fn match_segments(pattern: &[String], path: &[&str]) -> bool {
    let Some((first, rest)) = pattern.split_first() else {
        return path.is_empty();
    };
    if first == "**" {
        return match_segments(rest, path)
            || path
                .split_first()
                .is_some_and(|(name, below)| !name.starts_with('.') && match_segments(pattern, below));
    }
    path.split_first()
        .is_some_and(|(name, below)| segment_matches(first, name) && match_segments(rest, below))
}

/// `*` is any run of characters, `?` is one. A wildcard does not match a name that starts with `.`.
fn segment_matches(pattern: &str, name: &str) -> bool {
    if name.starts_with('.') && !pattern.starts_with('.') {
        return false;
    }
    let pattern: Vec<char> = pattern.chars().collect();
    let name: Vec<char> = name.chars().collect();
    let (mut at, mut next) = (0, 0);
    let mut star = None;
    while next < name.len() {
        match pattern.get(at) {
            Some('*') => {
                star = Some((at, next));
                at += 1;
            }
            Some(&chr) if chr == '?' || chr == name[next] => {
                at += 1;
                next += 1;
            }
            _ => {
                let Some((star_at, from)) = star else {
                    return false;
                };
                star = Some((star_at, from + 1));
                at = star_at + 1;
                next = from + 1;
            }
        }
    }
    pattern[at..].iter().all(|&chr| chr == '*')
}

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
        let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../protocol/vectors/paths.json");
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
            assert_eq!(fold_path(v["in"].as_str().unwrap()), v["out"].as_str().unwrap());
        }
    }

    fn strings(value: &Value) -> Vec<String> {
        serde_json::from_value(value.clone()).unwrap()
    }

    #[test]
    fn allowlist_vectors() {
        for v in vectors()["allowlist"].as_array().unwrap() {
            let allow = compile_allowlist(&strings(&v["patterns"])).unwrap();
            assert_eq!(
                allow.matches(v["path"].as_str().unwrap()),
                v["match"].as_bool().unwrap(),
                "{v}"
            );
        }
        for pattern in strings(&vectors()["invalid_allowlist"]) {
            assert!(
                compile_allowlist(std::slice::from_ref(&pattern)).is_err(),
                "{pattern:?}"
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

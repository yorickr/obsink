use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use ignore::gitignore::{Gitignore, GitignoreBuilder};
use sha2::{Digest, Sha256};

use crate::classify::is_editor_temp;
use crate::paths::normalize_path;

pub const IGNORE_FILE: &str = ".obsinkignore";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stat {
    pub mtime_ms: i64,
    pub size: u64,
}

pub struct Root {
    pub path: PathBuf,
    ignore: Gitignore,
}

#[derive(Debug)]
pub struct PathError(pub String);

impl std::fmt::Display for PathError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for PathError {}

const WIN_RESERVED: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Names that Windows cannot hold. Checked on every OS for names that come from the server, so a vault that
/// reaches a Windows device stays valid. Only enforced for writes on Windows.
pub fn os_name_problem(name: &str, windows: bool) -> Option<&'static str> {
    if name.contains('\0') {
        return Some("NUL in name");
    }
    if !windows {
        return None;
    }
    if name.ends_with('.') || name.ends_with(' ') {
        return Some("trailing dot or space");
    }
    if name
        .chars()
        .any(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') || (c as u32) < 32)
    {
        return Some("invalid character");
    }
    let stem = name.split('.').next().unwrap_or("").to_uppercase();
    if WIN_RESERVED.contains(&stem.as_str()) {
        return Some("reserved name");
    }
    None
}

impl Root {
    pub fn open(path: &Path) -> std::io::Result<Root> {
        let path = std::fs::canonicalize(path)?;
        let mut b = GitignoreBuilder::new(&path);
        let f = path.join(IGNORE_FILE);
        if f.is_file() {
            let _ = b.add(&f);
        }
        let ignore = b.build().unwrap_or_else(|_| Gitignore::empty());
        Ok(Root { path, ignore })
    }

    pub fn reload_ignore(&mut self) {
        let mut b = GitignoreBuilder::new(&self.path);
        let f = self.path.join(IGNORE_FILE);
        if f.is_file() {
            let _ = b.add(&f);
        }
        self.ignore = b.build().unwrap_or_else(|_| Gitignore::empty());
    }

    pub fn is_ignored(&self, rel: &str, is_dir: bool) -> bool {
        if rel == IGNORE_FILE {
            return true;
        }
        let name = rel.rsplit('/').next().unwrap_or(rel);
        if is_editor_temp(name) {
            return true;
        }
        self.ignore
            .matched_path_or_any_parents(rel, is_dir)
            .is_ignore()
    }

    /// Resolves a relative path from the server or from a watch event. Rejects anything that leaves the root.
    pub fn resolve(&self, rel: &str) -> Result<PathBuf, PathError> {
        let n = normalize_path(rel).map_err(|_| PathError(format!("invalid path {rel:?}")))?;
        if Path::new(&n).is_absolute() {
            return Err(PathError("absolute path".into()));
        }
        let mut cur = self.path.clone();
        for comp in Path::new(&n).components() {
            match comp {
                Component::Normal(c) => {
                    let name = c.to_string_lossy();
                    if let Some(why) = os_name_problem(&name, cfg!(windows)) {
                        return Err(PathError(format!("name not allowed on this OS: {why}")));
                    }
                    cur.push(c);
                    if let Ok(m) = std::fs::symlink_metadata(&cur)
                        && m.file_type().is_symlink()
                    {
                        return Err(PathError("path goes through a symlink".into()));
                    }
                }
                _ => return Err(PathError("bad path component".into())),
            }
        }
        Ok(cur)
    }

    /// Relative path with `/` separators for an absolute path inside the root.
    pub fn rel(&self, abs: &Path) -> Option<String> {
        let r = abs.strip_prefix(&self.path).ok()?;
        let s: Vec<String> = r
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect();
        if s.is_empty() {
            None
        } else {
            normalize_path(&s.join("/")).ok()
        }
    }

    pub fn stat(&self, rel: &str) -> Option<Stat> {
        let p = self.resolve(rel).ok()?;
        let m = std::fs::symlink_metadata(&p).ok()?;
        if !m.is_file() {
            return None;
        }
        Some(stat_of(&m))
    }

    pub fn read(&self, rel: &str) -> std::io::Result<Vec<u8>> {
        let p = self
            .resolve(rel)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
        std::fs::read(p)
    }

    pub fn read_string(&self, rel: &str) -> std::io::Result<String> {
        let b = self.read(rel)?;
        Ok(String::from_utf8_lossy(&b).into_owned())
    }

    /// All files under the root that are not ignored. Symlinks are skipped.
    pub fn list(&self) -> Vec<String> {
        let mut out = Vec::new();
        self.walk(&self.path, &mut out);
        out.sort();
        out
    }

    fn walk(&self, dir: &Path, out: &mut Vec<String>) {
        let Ok(rd) = std::fs::read_dir(dir) else {
            return;
        };
        for e in rd.flatten() {
            let Ok(ft) = e.file_type() else { continue };
            let path = e.path();
            let Some(rel) = self.rel(&path) else { continue };
            if ft.is_symlink() {
                tracing::debug!(path = %rel, "skipping symlink");
                continue;
            }
            if ft.is_dir() {
                if rel == ".git" || rel == ".trash" || self.is_ignored(&rel, true) {
                    continue;
                }
                self.walk(&path, out);
            } else if ft.is_file() && !self.is_ignored(&rel, false) {
                out.push(rel);
            }
        }
    }

    /// Writes through a temp file in the same directory, then renames. Keeps the file mode.
    /// Returns the list of directories that this call created.
    pub fn write_atomic(&self, rel: &str, data: &[u8]) -> std::io::Result<Vec<String>> {
        let (target, dir, created) = self.prepare(rel)?;
        let mode = std::fs::metadata(&target).ok().map(|m| m.permissions());
        let tmp = tmp_name(&dir);
        let res = (|| {
            write_synced(&tmp, data)?;
            if let Some(p) = mode {
                std::fs::set_permissions(&tmp, p)?;
            }
            std::fs::rename(&tmp, &target)
        })();
        if res.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        res?;
        Ok(created)
    }

    /// Writes a file from a reader-less path: the caller already has a finished temp file path.
    pub fn install_file(&self, rel: &str, tmp: &Path) -> std::io::Result<Vec<String>> {
        let (target, _, created) = self.prepare(rel)?;
        std::fs::rename(tmp, &target)?;
        Ok(created)
    }

    pub fn tmp_in(&self, rel: &str) -> std::io::Result<PathBuf> {
        let (_, dir, _) = self.prepare(rel)?;
        Ok(tmp_name(&dir))
    }

    /// Resolves `rel` and creates its parent directory. Returns the target, the parent
    /// and the directories that this call created.
    fn prepare(&self, rel: &str) -> std::io::Result<(PathBuf, PathBuf, Vec<String>)> {
        let target = self
            .resolve(rel)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
        let dir = target
            .parent()
            .ok_or_else(|| std::io::Error::other("no parent"))?
            .to_path_buf();
        let created = self.mkdirs(&dir)?;
        Ok((target, dir, created))
    }

    fn mkdirs(&self, dir: &Path) -> std::io::Result<Vec<String>> {
        let mut created = Vec::new();
        let mut missing = Vec::new();
        let mut cur = dir.to_path_buf();
        while !cur.exists() && cur != self.path {
            missing.push(cur.clone());
            if !cur.pop() {
                break;
            }
        }
        std::fs::create_dir_all(dir)?;
        for d in missing.iter().rev() {
            if let Some(r) = self.rel(d) {
                created.push(r);
            }
        }
        Ok(created)
    }

    pub fn remove_file(&self, rel: &str) -> std::io::Result<()> {
        let p = self
            .resolve(rel)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
        match std::fs::remove_file(p) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }

    pub fn rename(&self, from: &str, to: &str) -> std::io::Result<Vec<String>> {
        let a = self
            .resolve(from)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
        let b = self
            .resolve(to)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
        let dir = b
            .parent()
            .ok_or_else(|| std::io::Error::other("no parent"))?
            .to_path_buf();
        let created = self.mkdirs(&dir)?;
        std::fs::rename(a, b)?;
        Ok(created)
    }

    /// Removes empty directories above a file, from the nearest parent upward, while `ours` accepts them. Stops at the first non-empty directory. Never removes the root.
    pub fn prune_dirs(&self, rel_file: &str, ours: &dyn Fn(&str) -> bool) -> Vec<String> {
        let mut removed = Vec::new();
        let mut cur = rel_file.to_string();
        while let Some(i) = cur.rfind('/') {
            cur.truncate(i);
            if !ours(&cur) {
                break;
            }
            let Ok(p) = self.resolve(&cur) else { break };
            if p == self.path || std::fs::remove_dir(&p).is_err() {
                break;
            }
            removed.push(cur.clone());
        }
        removed
    }
}

fn tmp_name(dir: &Path) -> PathBuf {
    dir.join(format!(".obsink-{:08x}.tmp", rand::random::<u32>()))
}

/// Creates the file, writes `data`, then calls `sync_all`.
pub fn write_synced(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let mut f = std::fs::File::create(path)?;
    f.write_all(data)?;
    f.sync_all()
}

pub fn stat_of(m: &std::fs::Metadata) -> Stat {
    let mtime_ms = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as i64);
    Stat {
        mtime_ms,
        size: m.len(),
    }
}

pub fn sha256_file(path: &Path) -> std::io::Result<String> {
    use std::io::Read;
    let mut f = std::fs::File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex::encode(h.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_rejects_escapes() {
        let d = tempfile::tempdir().unwrap();
        let r = Root::open(d.path()).unwrap();
        assert!(r.resolve("a/b.md").is_ok());
        assert!(r.resolve("../x").is_err());
        assert!(r.resolve("a/../../x").is_err());
        assert!(
            r.resolve("/etc/passwd")
                .is_ok_and(|p| p.starts_with(&r.path))
        );
    }

    #[cfg(unix)]
    #[test]
    fn resolve_rejects_symlink_escape() {
        let d = tempfile::tempdir().unwrap();
        let out = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(out.path(), d.path().join("link")).unwrap();
        let r = Root::open(d.path()).unwrap();
        assert!(r.resolve("link/x.md").is_err());
        assert!(r.list().is_empty());
    }

    #[test]
    fn windows_names() {
        assert!(os_name_problem("CON.md", true).is_some());
        assert!(os_name_problem("a.", true).is_some());
        assert!(os_name_problem("a:b", true).is_some());
        assert!(os_name_problem("ok.md", true).is_none());
        assert!(os_name_problem("CON.md", false).is_none());
    }

    #[test]
    fn write_synced_writes_content() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("f.bin");
        write_synced(&p, b"hello").unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"hello");
    }

    #[test]
    fn atomic_write_keeps_mode_and_prunes() {
        let d = tempfile::tempdir().unwrap();
        let r = Root::open(d.path()).unwrap();
        let created = r.write_atomic("x/y/a.md", b"one").unwrap();
        assert_eq!(created, ["x", "x/y"]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(
                r.resolve("x/y/a.md").unwrap(),
                std::fs::Permissions::from_mode(0o640),
            )
            .unwrap();
            r.write_atomic("x/y/a.md", b"two").unwrap();
            assert_eq!(
                std::fs::metadata(r.resolve("x/y/a.md").unwrap())
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o640
            );
        }
        assert_eq!(r.read_string("x/y/a.md").unwrap(), "two");
        r.remove_file("x/y/a.md").unwrap();
        let removed = r.prune_dirs("x/y/a.md", &|_| true);
        assert_eq!(removed, ["x/y", "x"]);
        assert!(r.path.exists());
    }

    #[test]
    fn ignore_rules() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join(".obsinkignore"), "private/\n*.log\n").unwrap();
        std::fs::create_dir(d.path().join("private")).unwrap();
        std::fs::write(d.path().join("private/s.md"), "x").unwrap();
        std::fs::write(d.path().join("a.md"), "x").unwrap();
        std::fs::write(d.path().join("b.log"), "x").unwrap();
        std::fs::write(d.path().join("c.swp"), "x").unwrap();
        let r = Root::open(d.path()).unwrap();
        assert_eq!(r.list(), ["a.md"]);
    }
}

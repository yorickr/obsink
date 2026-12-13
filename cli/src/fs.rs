use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::UNIX_EPOCH;

use ignore::gitignore::{Gitignore, GitignoreBuilder};
use sha2::{Digest, Sha256};

use crate::classify::{Rules, hidden_skipped};
use crate::paths::normalize_path;

pub const IGNORE_FILE: &str = ".obsinkignore";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stat {
    pub mtime_ms: i64,
    pub size: u64,
}

/// The rules that the engine and the watcher read.
pub type SharedRules = Arc<RwLock<Rules>>;

pub struct Root {
    pub path: PathBuf,
    pub rules: SharedRules,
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
        .any(|chr| matches!(chr, '<' | '>' | ':' | '"' | '|' | '?' | '*') || (chr as u32) < 32)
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
        let mut builder = GitignoreBuilder::new(&path);
        let file = path.join(IGNORE_FILE);
        if file.is_file() {
            let _ = builder.add(&file);
        }
        let ignore = builder.build().unwrap_or_else(|_| Gitignore::empty());
        Ok(Root {
            path,
            rules: SharedRules::default(),
            ignore,
        })
    }

    pub fn reload_ignore(&mut self) {
        let mut builder = GitignoreBuilder::new(&self.path);
        let file = self.path.join(IGNORE_FILE);
        if file.is_file() {
            let _ = builder.add(&file);
        }
        self.ignore = builder.build().unwrap_or_else(|_| Gitignore::empty());
    }

    pub fn is_ignored(&self, rel: &str, is_dir: bool) -> bool {
        if rel == IGNORE_FILE {
            return true;
        }
        self.ignore
            .matched_path_or_any_parents(rel, is_dir)
            .is_ignore()
    }

    /// True for a hidden folder that no walk or watch goes into.
    pub fn skips_dir(&self, rel: &str) -> bool {
        hidden_skipped(rel, &self.rules.read().unwrap_or_else(std::sync::PoisonError::into_inner))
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
                Component::Normal(client) => {
                    let name = client.to_string_lossy();
                    if let Some(why) = os_name_problem(&name, cfg!(windows)) {
                        return Err(PathError(format!("name not allowed on this OS: {why}")));
                    }
                    cur.push(client);
                    if let Ok(meta) = std::fs::symlink_metadata(&cur)
                        && meta.file_type().is_symlink()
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
        let relative = abs.strip_prefix(&self.path).ok()?;
        let parts: Vec<String> = relative
            .components()
            .map(|part| part.as_os_str().to_string_lossy().into_owned())
            .collect();
        if parts.is_empty() {
            None
        } else {
            normalize_path(&parts.join("/")).ok()
        }
    }

    /// Returns None when there is no regular file at `rel`. A read error is returned.
    pub fn stat(&self, rel: &str) -> std::io::Result<Option<Stat>> {
        let Ok(path) = self.resolve(rel) else {
            return Ok(None);
        };
        match std::fs::symlink_metadata(&path) {
            Ok(meta) => Ok(meta.is_file().then(|| stat_of(&meta))),
            Err(error) if is_absent(&error) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// True when the file is surely not there. A read error is not "gone".
    pub fn is_gone(&self, rel: &str) -> bool {
        matches!(self.stat(rel), Ok(None))
    }

    pub fn read(&self, rel: &str) -> std::io::Result<Vec<u8>> {
        let path = self
            .resolve(rel)
            .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
        std::fs::read(path)
    }

    /// Returns None only when there is no file at `rel`.
    pub fn read_if_present(&self, rel: &str) -> std::io::Result<Option<Vec<u8>>> {
        match self.read(rel) {
            Ok(found) => Ok(Some(found)),
            Err(error) if is_absent(&error) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// All files under the root that are not ignored. Symlinks are skipped.
    pub fn list(&self) -> std::io::Result<Vec<String>> {
        let mut out = Vec::new();
        self.walk(&self.path, &mut out)?;
        out.sort();
        Ok(out)
    }

    fn walk(&self, dir: &Path, out: &mut Vec<String>) -> std::io::Result<()> {
        let fail = |error: std::io::Error| std::io::Error::new(error.kind(), format!("{}: {error}", dir.display()));
        let reader = match std::fs::read_dir(dir) {
            Ok(reader) => reader,
            Err(error) if is_absent(&error) => return Ok(()),
            Err(error) => return Err(fail(error)),
        };
        for dir_entry in reader {
            let dir_entry = dir_entry.map_err(fail)?;
            let entry_type = match dir_entry.file_type() {
                Ok(found) => found,
                Err(error) if is_absent(&error) => continue,
                Err(error) => return Err(fail(error)),
            };
            let path = dir_entry.path();
            let Some(rel) = self.rel(&path) else { continue };
            if entry_type.is_symlink() {
                tracing::debug!(path = %rel, "skipping symlink");
                continue;
            }
            if entry_type.is_dir() {
                if self.skips_dir(&rel) || self.is_ignored(&rel, true) {
                    continue;
                }
                self.walk(&path, out)?;
            } else if entry_type.is_file() && !self.is_ignored(&rel, false) {
                out.push(rel);
            }
        }
        Ok(())
    }

    /// Writes through a temp file in the same directory, then renames. Keeps the file mode.
    /// Returns the list of directories that this call created.
    pub fn write_atomic(&self, rel: &str, data: &[u8]) -> std::io::Result<Vec<String>> {
        let (target, dir, created) = self.prepare(rel)?;
        let mode = std::fs::metadata(&target).ok().map(|meta| meta.permissions());
        let tmp = tmp_name(&dir);
        let written = (|| {
            write_synced(&tmp, data)?;
            if let Some(path) = mode {
                std::fs::set_permissions(&tmp, path)?;
            }
            std::fs::rename(&tmp, &target)
        })();
        if written.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        written?;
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
            .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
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
        for data in missing.iter().rev() {
            if let Some(relative) = self.rel(data) {
                created.push(relative);
            }
        }
        Ok(created)
    }

    pub fn remove_file(&self, rel: &str) -> std::io::Result<()> {
        let path = self
            .resolve(rel)
            .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
        match std::fs::remove_file(path) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        }
    }

    pub fn rename(&self, from: &str, to: &str) -> std::io::Result<Vec<String>> {
        let source = self
            .resolve(from)
            .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
        let target = self
            .resolve(to)
            .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
        let dir = target
            .parent()
            .ok_or_else(|| std::io::Error::other("no parent"))?
            .to_path_buf();
        let created = self.mkdirs(&dir)?;
        std::fs::rename(source, target)?;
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
            let Ok(abs) = self.resolve(&cur) else { break };
            if abs == self.path || std::fs::remove_dir(&abs).is_err() {
                break;
            }
            removed.push(cur.clone());
        }
        removed
    }
}

fn is_absent(error: &std::io::Error) -> bool {
    matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory)
}

fn tmp_name(dir: &Path) -> PathBuf {
    dir.join(format!(".obsink-{:08x}.tmp", rand::random::<u32>()))
}

/// Creates the file, writes `data`, then calls `sync_all`.
pub fn write_synced(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let mut file = std::fs::File::create(path)?;
    file.write_all(data)?;
    file.sync_all()
}

pub fn stat_of(meta: &std::fs::Metadata) -> Stat {
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |dir| dir.as_millis() as i64);
    Stat {
        mtime_ms,
        size: meta.len(),
    }
}

pub fn sha256_file(path: &Path) -> std::io::Result<String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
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
        assert!(r.list().unwrap().is_empty());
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
        assert_eq!(r.read("x/y/a.md").unwrap(), b"two");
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
        let r = Root::open(d.path()).unwrap();
        assert_eq!(r.list().unwrap(), ["a.md"]);
    }
}

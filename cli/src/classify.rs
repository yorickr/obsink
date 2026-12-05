use crate::models::Format;
use crate::paths::{ext_of, normalize_path};
use obsink_protocol::ids::FileType;

pub const PLUGIN_ID: &str = "obsink";
pub const MAX_DOC_BYTES: u64 = 50 * 1024 * 1024;
pub const PLUGIN_FILE_MAX: u64 = 50 * 1024 * 1024;
const PLUGIN_SKIP_DIRS: [&str; 4] = ["node_modules", ".git", "cache", "index"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Classified {
    pub ftype: FileType,
    pub format: Option<Format>,
}

const PER_DEVICE: [&str; 6] = [
    ".obsidian/workspace.json",
    ".obsidian/workspace-mobile.json",
    ".obsidian/workspaces.json",
    ".obsidian/cache",
    ".obsidian/community-plugins.json",
    ".obsidian/graph.json",
];

pub fn is_editor_temp(name: &str) -> bool {
    name == ".DS_Store"
        || name == "Thumbs.db"
        || name.ends_with(".tmp")
        || name.ends_with(".swp")
        || name.ends_with(".swo")
        || name.ends_with('~')
        || name.starts_with("~$")
        || name.starts_with(".#")
        || (name.starts_with('#') && name.ends_with('#'))
        || name == "4913"
}

pub fn classify(raw: &str) -> Option<Classified> {
    let path = normalize_path(raw).ok()?;
    let segs: Vec<&str> = path.split('/').collect();
    let name = *segs.last()?;
    if is_editor_temp(name) {
        return None;
    }
    if segs[0] == ".obsidian" {
        return classify_config(&path, &segs);
    }
    if segs.iter().any(|segment| segment.starts_with('.')) {
        return None;
    }
    Some(match ext_of(&path).as_str() {
        "md" => Classified {
            ftype: FileType::Note,
            format: Some(Format::Md),
        },
        "canvas" => Classified {
            ftype: FileType::Canvas,
            format: Some(Format::Canvas),
        },
        "base" | "yaml" | "yml" => Classified {
            ftype: FileType::Data,
            format: Some(Format::Yaml),
        },
        "json" => Classified {
            ftype: FileType::Data,
            format: Some(Format::Json),
        },
        _ => Classified {
            ftype: FileType::Blob,
            format: None,
        },
    })
}

fn classify_config(path: &str, segs: &[&str]) -> Option<Classified> {
    if PER_DEVICE.contains(&path) || path.starts_with(".obsidian/cache/") {
        return None;
    }
    let ext = ext_of(path);
    let config = |format| {
        Some(Classified {
            ftype: FileType::Config,
            format: Some(format),
        })
    };
    if segs.get(1) == Some(&"plugins") {
        let id = segs.get(2)?;
        if segs.len() < 4 || *id == PLUGIN_ID {
            return None;
        }
        if segs[3..segs.len() - 1]
            .iter()
            .any(|segment| PLUGIN_SKIP_DIRS.contains(segment))
        {
            return None;
        }
        return if segs[3..].join("/") == "data.json" {
            config(Format::Json)
        } else {
            Some(Classified {
                ftype: FileType::Blob,
                format: None,
            })
        };
    }
    if segs.len() == 2 && ext == "json" {
        return config(Format::Json);
    }
    if matches!(segs.get(1), Some(&"snippets") | Some(&"themes")) && ext == "css" {
        return config(Format::Text);
    }
    if segs.get(1) == Some(&"themes") && ext == "json" {
        return config(Format::Json);
    }
    None
}

/// Type for a local file of the given size. Big text-like files become blobs.
pub fn classify_sized(raw: &str, size: u64) -> Option<Classified> {
    let classified = classify(raw)?;
    if size > PLUGIN_FILE_MAX && raw.starts_with(".obsidian/plugins/") {
        return None;
    }
    if size > MAX_DOC_BYTES && matches!(classified.ftype, FileType::Note | FileType::Canvas | FileType::Data)
    {
        return Some(Classified {
            ftype: FileType::Blob,
            format: None,
        });
    }
    Some(classified)
}

pub fn format_for(path: &str, ftype: FileType) -> Option<Format> {
    match ftype {
        FileType::Blob => None,
        FileType::Note => Some(Format::Md),
        FileType::Canvas => Some(Format::Canvas),
        FileType::Data => Some(if matches!(ext_of(path).as_str(), "json") {
            Format::Json
        } else {
            Format::Yaml
        }),
        FileType::Config => Some(match ext_of(path).as_str() {
            "css" => Format::Text,
            _ => Format::Json,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_like_the_plugin() {
        assert_eq!(classify("Notes/a.md").unwrap().ftype, FileType::Note);
        assert_eq!(classify("a.canvas").unwrap().format, Some(Format::Canvas));
        assert_eq!(classify("x.base").unwrap().format, Some(Format::Yaml));
        assert_eq!(classify("x.JSON").unwrap().format, Some(Format::Json));
        assert_eq!(classify("img/p.png").unwrap().ftype, FileType::Blob);
        assert!(classify(".git/config").is_none());
        assert!(classify("a/.hidden/b.md").is_none());
        assert!(classify("a.md.tmp").is_none());
        assert!(classify(".DS_Store").is_none());
        assert!(classify("~$doc.docx").is_none());
        assert!(classify("a.md.swp").is_none());
    }

    #[test]
    fn obsidian_rules() {
        assert_eq!(
            classify(".obsidian/app.json").unwrap().ftype,
            FileType::Config
        );
        assert_eq!(
            classify(".obsidian/themes/t/theme.css").unwrap().format,
            Some(Format::Text)
        );
        assert_eq!(
            classify(".obsidian/snippets/a.css").unwrap().format,
            Some(Format::Text)
        );
        assert_eq!(
            classify(".obsidian/plugins/foo/data.json").unwrap().ftype,
            FileType::Config
        );
        for f in ["main.js", "manifest.json", "styles.css", "lib/x.wasm"] {
            let p = format!(".obsidian/plugins/foo/{f}");
            assert_eq!(classify(&p).unwrap().ftype, FileType::Blob, "{p}");
        }
        assert!(classify(".obsidian/plugins/foo/node_modules/a.js").is_none());
        assert!(classify(".obsidian/plugins/foo/cache/a.bin").is_none());
        assert!(classify(".obsidian/plugins/foo/.git/HEAD").is_none());
        assert!(classify(".obsidian/plugins/obsink/main.js").is_none());
        assert!(classify(".obsidian/plugins/obsink/data.json").is_none());
        assert!(classify(".obsidian/workspace.json").is_none());
        assert!(classify(".obsidian/workspace-mobile.json").is_none());
        assert!(classify(".obsidian/workspaces.json").is_none());
        assert!(classify(".obsidian/graph.json").is_none());
        assert!(classify(".obsidian/cache/x.json").is_none());
        assert!(classify(".obsidian/community-plugins.json").is_none());
        assert_eq!(
            classify(".obsidian/obsink-plugins.json").unwrap().ftype,
            FileType::Config
        );
    }

    #[test]
    fn big_files_are_blobs() {
        assert_eq!(
            classify_sized("a.md", MAX_DOC_BYTES + 1).unwrap().ftype,
            FileType::Blob
        );
        assert_eq!(classify_sized("a.md", 10).unwrap().ftype, FileType::Note);
        assert!(classify_sized(".obsidian/plugins/foo/big.bin", PLUGIN_FILE_MAX + 1).is_none());
    }
}

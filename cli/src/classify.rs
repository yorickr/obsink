use crate::models::Format;
use crate::paths::{ext_of, normalize_path};
use obsink_protocol::ids::FileType;
use obsink_protocol::settings::LARGE_FILE_LIMIT_MIB_DEFAULT;

pub const PLUGIN_ID: &str = "obsink";
pub const CONFIG_DIR: &str = ".obsidian";
pub const MIB: u64 = 1024 * 1024;
pub const PLUGIN_FILE_MAX: u64 = 50 * 1024 * 1024;
const PLUGIN_SKIP_DIRS: [&str; 4] = ["node_modules", ".git", "cache", "index"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Classified {
    pub ftype: FileType,
    pub format: Option<Format>,
}

/// Names in the config folder that stay on the device.
const PER_DEVICE: [&str; 2] = ["cache", "community-plugins.json"];

/// What the classification depends on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rules {
    pub config_dir: String,
    /// Note, canvas and data files above this size are blobs.
    pub large_file_bytes: u64,
}

impl Default for Rules {
    fn default() -> Self {
        Rules {
            config_dir: CONFIG_DIR.to_string(),
            large_file_bytes: u64::from(LARGE_FILE_LIMIT_MIB_DEFAULT) * MIB,
        }
    }
}

/// True for a type change that a local edit makes. The server accepts the same changes.
pub fn converts_to(from: FileType, to: FileType) -> bool {
    from != to
        && (from == FileType::Blob
            || to == FileType::Blob
            || (from == FileType::Data && to == FileType::Config))
}

/// The plugin IDs that run on all devices.
pub fn shared_plugins_path(config_dir: &str) -> String {
    format!("{config_dir}/obsink-plugins.json")
}

/// True for a path in a hidden folder, or a hidden file. The config folder at the top level is not hidden.
pub fn hidden_skipped(path: &str, rules: &Rules) -> bool {
    path.split('/')
        .enumerate()
        .any(|(i, segment)| segment.starts_with('.') && !(i == 0 && segment == rules.config_dir))
}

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

pub fn classify(raw: &str, rules: &Rules) -> Option<Classified> {
    let path = normalize_path(raw).ok()?;
    let segs: Vec<&str> = path.split('/').collect();
    let name = *segs.last()?;
    if is_editor_temp(name) || hidden_skipped(&path, rules) {
        return None;
    }
    if segs.len() > 1 && segs[0] == rules.config_dir {
        return classify_config(&path, &segs);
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
    if segs.get(1) == Some(&"cache") || segs.len() == 2 && PER_DEVICE.contains(&segs[1]) {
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
pub fn classify_sized(raw: &str, size: u64, rules: &Rules) -> Option<Classified> {
    let classified = classify(raw, rules)?;
    if size > PLUGIN_FILE_MAX && raw.starts_with(&format!("{}/plugins/", rules.config_dir)) {
        return None;
    }
    if size > rules.large_file_bytes && matches!(classified.ftype, FileType::Note | FileType::Canvas | FileType::Data)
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
        assert_eq!(classify("Notes/a.md", &Rules::default()).unwrap().ftype, FileType::Note);
        assert_eq!(classify("a.canvas", &Rules::default()).unwrap().format, Some(Format::Canvas));
        assert_eq!(classify("x.base", &Rules::default()).unwrap().format, Some(Format::Yaml));
        assert_eq!(classify("x.JSON", &Rules::default()).unwrap().format, Some(Format::Json));
        assert_eq!(classify("img/p.png", &Rules::default()).unwrap().ftype, FileType::Blob);
        assert!(classify(".git/config", &Rules::default()).is_none());
        assert!(classify("a/.hidden/b.md", &Rules::default()).is_none());
        assert!(classify("a.md.tmp", &Rules::default()).is_none());
        assert!(classify(".DS_Store", &Rules::default()).is_none());
        assert!(classify("~$doc.docx", &Rules::default()).is_none());
        assert!(classify("a.md.swp", &Rules::default()).is_none());
    }

    #[test]
    fn obsidian_rules() {
        assert_eq!(
            classify(".obsidian/app.json", &Rules::default()).unwrap().ftype,
            FileType::Config
        );
        assert_eq!(
            classify(".obsidian/themes/t/theme.css", &Rules::default()).unwrap().format,
            Some(Format::Text)
        );
        assert_eq!(
            classify(".obsidian/snippets/a.css", &Rules::default()).unwrap().format,
            Some(Format::Text)
        );
        assert_eq!(
            classify(".obsidian/plugins/foo/data.json", &Rules::default()).unwrap().ftype,
            FileType::Config
        );
        for f in ["main.js", "manifest.json", "styles.css", "lib/x.wasm"] {
            let p = format!(".obsidian/plugins/foo/{f}");
            assert_eq!(classify(&p, &Rules::default()).unwrap().ftype, FileType::Blob, "{p}");
        }
        assert!(classify(".obsidian/plugins/foo/node_modules/a.js", &Rules::default()).is_none());
        assert!(classify(".obsidian/plugins/foo/cache/a.bin", &Rules::default()).is_none());
        assert!(classify(".obsidian/plugins/foo/.git/HEAD", &Rules::default()).is_none());
        assert!(classify(".obsidian/plugins/obsink/main.js", &Rules::default()).is_none());
        assert!(classify(".obsidian/plugins/obsink/data.json", &Rules::default()).is_none());
        for n in ["workspace", "workspace-mobile", "workspaces", "graph"] {
            let p = format!(".obsidian/{n}.json");
            assert_eq!(classify(&p, &Rules::default()).unwrap().ftype, FileType::Config, "{p}");
        }
        assert!(classify(".obsidian/cache/x.json", &Rules::default()).is_none());
        assert!(classify(".obsidian/community-plugins.json", &Rules::default()).is_none());
        assert_eq!(
            classify(".obsidian/obsink-plugins.json", &Rules::default()).unwrap().ftype,
            FileType::Config
        );
    }

    #[test]
    fn big_files_are_blobs() {
        let rules = Rules {
            large_file_bytes: MIB,
            ..Rules::default()
        };
        let sized = |path, size| classify_sized(path, size, &rules).unwrap().ftype;
        assert_eq!(sized("a.md", MIB), FileType::Note);
        for path in ["a.md", "a.canvas", "a.json", "a.yaml"] {
            assert_eq!(sized(path, MIB + 1), FileType::Blob, "{path}");
        }
        assert_eq!(sized(".obsidian/hotkeys.json", MIB + 1), FileType::Config);
        assert!(classify_sized(".obsidian/plugins/foo/big.bin", PLUGIN_FILE_MAX + 1, &Rules::default()).is_none());
    }

    #[test]
    fn the_config_folder_can_have_another_name() {
        let rules = Rules {
            config_dir: "config".to_string(),
            ..Rules::default()
        };
        assert_eq!(classify("config/app.json", &rules).unwrap().ftype, FileType::Config);
        assert!(classify(".obsidian/app.json", &rules).is_none());
        assert!(classify(".trash/a.md", &rules).is_none());
        assert!(classify("a/.git/x", &rules).is_none());
        assert!(classify("config/community-plugins.json", &rules).is_none());
    }
}

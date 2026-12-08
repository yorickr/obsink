//! The settings file that syncs between the devices.

/// Name of the file in the config folder.
pub const SETTINGS_FILE: &str = "obsink-settings.json";
pub const LARGE_FILE_LIMIT_MIB_DEFAULT: u32 = 10;
pub const LARGE_FILE_LIMIT_MIB_MAX: u32 = 255;
/// The paths that sync when the file has no `allowlist` key. `.obsidian` is the config folder.
pub const DEFAULT_ALLOWLIST: [&str; 29] = [
    ".obsidian/**",
    "**/*.md",
    "**/*.canvas",
    "**/*.base",
    "**/*.json",
    "**/*.yaml",
    "**/*.yml",
    "**/*.css",
    "**/*.txt",
    "**/*.png",
    "**/*.jpg",
    "**/*.jpeg",
    "**/*.gif",
    "**/*.bmp",
    "**/*.svg",
    "**/*.webp",
    "**/*.avif",
    "**/*.mp3",
    "**/*.wav",
    "**/*.m4a",
    "**/*.ogg",
    "**/*.3gp",
    "**/*.flac",
    "**/*.mp4",
    "**/*.webm",
    "**/*.ogv",
    "**/*.mov",
    "**/*.mkv",
    "**/*.pdf",
];

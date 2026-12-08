use std::collections::HashMap;
use std::io::{BufRead, IsTerminal};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, anyhow};
use clap::{Args, Parser, Subcommand};
use tokio::sync::{mpsc, watch};

use crate::audit;
use crate::auth::{Auth, idp_login, server_login};
use crate::config::{Config, DEVICE_KEY, Pairing, REFRESH_TOKEN, VAULT_PIN, try_lock};
use crate::crypto::{Codec, derive_master_key, random_salt};
use crate::engine::{Action, BlobVer, Engine, EngineCfg, Fatal, FsEvent, PULL_BATCH, Resolve, blob_versions, fatal, list_versions};
use crate::keys;
use crate::fs::Root;
use crate::store::Store;
use crate::unknown::UnknownSeen;
use crate::transport::{Api, Conn, Event, b64d, b64e, run_connection};
use crate::{paths, watcher};
use obsink_protocol::auth::{new_signing_key, pubkey_b64};
use obsink_protocol::frames::{VersionInfo, AuditKind, AuditRow, ClientMsg, RowKind, ServerMsg};
use obsink_protocol::http::{KdfParams, LoginReq, VaultInfo};
use obsink_protocol::ids::FileType;
use obsink_protocol::limits::DEFAULT_COMPACT_AFTER;
use obsink_protocol::time::{fmt_utc, now_secs, parse_duration};

const ONE_SHOT_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Parser)]
#[command(
    name = "obsink",
    version,
    about = "Sync a folder with an Obsink server"
)]
pub struct Cli {
    /// Folder for config and state. Default: the OS config directory under obsink/
    #[arg(long, global = true)]
    pub config_dir: Option<PathBuf>,
    #[command(subcommand)]
    pub cmd: Cmd,
}

#[derive(Subcommand)]
pub enum Cmd {
    /// Pair this device with a server, with a pairing code and a new device key
    Pair {
        #[arg(long)]
        server: String,
        #[arg(long)]
        code: String,
        #[arg(long)]
        name: Option<String>,
    },
    /// Log in this device at the server's OpenID Connect identity provider
    Login {
        #[arg(long)]
        server: String,
        #[arg(long)]
        name: Option<String>,
    },
    /// Derive the master key from the passphrase and store it
    Unlock {
        #[arg(long)]
        passphrase_stdin: bool,
    },
    /// Sync a folder
    Sync(SyncArgs),
    /// Show the state of the synced folders
    Status {
        /// Show only the profile for this folder
        folder: Option<PathBuf>,
    },
    /// List the saved versions of a file (for an attachment: the older blobs, by revision)
    History { path: PathBuf },
    /// Show the shared audit log of the vault
    Log {
        /// Show only events newer than this, for example 30m, 2h or 7d
        #[arg(long)]
        since: Option<String>,
        /// Show only events of this device, by name or ID
        #[arg(long)]
        device: Option<String>,
        /// Show only events of this kind
        #[arg(long)]
        kind: Option<AuditKind>,
    },
    /// Restore a file to an earlier version
    Restore {
        path: PathBuf,
        /// Version to restore (the version or rev value from `history`). Default for a note: the newest. An attachment needs it
        #[arg(long, conflicts_with = "deleted")]
        version: Option<i64>,
        /// Restore a file that was deleted. The path is the old path of the file
        #[arg(long)]
        deleted: bool,
    },
    /// List and resolve path conflicts
    Conflicts {
        #[command(subcommand)]
        cmd: ConflictCmd,
    },
}

#[derive(Subcommand)]
pub enum ConflictCmd {
    /// List the pending conflicts of a synced folder
    List {
        /// The synced folder. Default: the current folder
        folder: Option<PathBuf>,
    },
    /// Show the difference between the two files of a conflict
    Diff { path: PathBuf },
    /// Keep the conflict copy under the original path and delete the other file
    KeepMine { path: PathBuf },
    /// Delete the conflict copy and keep the file at the original path
    KeepTheirs { path: PathBuf },
    /// Keep both files and stop asking
    KeepBoth { path: PathBuf },
}

#[derive(Args)]
pub struct SyncArgs {
    pub folder: PathBuf,
    /// Catch up in both directions, then exit
    #[arg(long)]
    pub once: bool,
    /// Do not ask for confirmation on the first sync of a non-empty folder
    #[arg(long)]
    pub yes: bool,
    /// Allow a sync step that deletes many files
    #[arg(long)]
    pub allow_mass_delete: bool,
    /// Parallel blob transfers
    #[arg(long, default_value_t = 4)]
    pub parallel: usize,
}

fn hostname() -> String {
    std::fs::read_to_string("/etc/hostname")
        .ok()
        .map(|hostname_text| hostname_text.trim().to_string())
        .filter(|hostname_text| !hostname_text.is_empty())
        .or_else(|| std::env::var("HOSTNAME").ok())
        .or_else(|| std::env::var("COMPUTERNAME").ok())
        .unwrap_or_else(|| "obsink-cli".to_string())
}

fn read_passphrase(from_stdin: bool, prompt: &str) -> Result<(String, bool)> {
    if let Ok(path) = std::env::var("OBSINK_PASSPHRASE") {
        return Ok((path, false));
    }
    if from_stdin {
        let mut line = String::new();
        std::io::stdin().lock().read_line(&mut line)?;
        return Ok((line.trim_end_matches(['\n', '\r']).to_string(), false));
    }
    if !std::io::stdin().is_terminal() {
        return fatal(
            1,
            "no terminal for the passphrase prompt. Use --passphrase-stdin or OBSINK_PASSPHRASE.",
        );
    }
    Ok((rpassword::prompt_password(prompt)?, true))
}

pub async fn pair(config: &Config, server: &str, code: &str, name: Option<String>) -> Result<()> {
    let name = name.unwrap_or_else(hostname);
    let server = server.trim_end_matches('/').to_string();
    let signing_key = new_signing_key();
    let pair_result = Api::new(&server, None)
        .pair(code, &name, &pubkey_b64(&signing_key))
        .await
        .map_err(|error| Fatal {
            code: 1,
            msg: format!("{error:#}"),
        })?;
    config.store_secret(DEVICE_KEY, &hex::encode(signing_key.to_bytes()))?;
    config.clear_secret(VAULT_PIN);
    config.save_pairing(&Pairing {
        server,
        device_id: pair_result.device_id,
        device_name: name.clone(),
        method: "device_key".into(),
        oidc: None,
    })?;
    eprintln!("Paired as {name:?}.");
    Ok(())
}

pub async fn login(config: &Config, server: &str, name: Option<String>) -> Result<()> {
    let name = name.unwrap_or_else(hostname);
    let server = server.trim_end_matches('/').to_string();
    let conf = Api::new(&server, None)
        .auth_config()
        .await
        .map_err(|error| Fatal {
            code: 4,
            msg: format!("server unreachable: {error:#}"),
        })?;
    let Some(oidc_conf) = conf.oidc else {
        return fatal(
            1,
            "this server has no OpenID Connect login. Use `obsink pair`.",
        );
    };
    let http = crate::auth::http_client();
    let (oidc, tokens) = idp_login(&http, &oidc_conf.issuer, &oidc_conf.client_id, &oidc_conf.scopes)
        .await
        .map_err(|error| Fatal {
            code: 1,
            msg: format!("{error:#}"),
        })?;
    let Some(refresh) = tokens.refresh_token else {
        return fatal(
            1,
            "the identity provider sent no refresh token. Allow the offline_access scope for this client.",
        );
    };
    let device_id = hex::encode(rand::random::<[u8; 16]>());
    let body = LoginReq::Oidc {
        access_token: tokens.access_token,
        device_id: device_id.clone(),
        name: name.clone(),
    };
    server_login(&http, &server, body).await?;
    config.store_secret(REFRESH_TOKEN, &refresh)?;
    config.clear_secret(VAULT_PIN);
    config.save_pairing(&Pairing {
        server,
        device_id,
        device_name: name.clone(),
        method: "oidc".into(),
        oidc: Some(oidc),
    })?;
    eprintln!("Logged in as {name:?}.");
    Ok(())
}

fn vault_pin(salt: &str, key_check: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(format!("{salt}\n{key_check}").as_bytes()))
}

/// Creates the vault on the server. Returns false when another device created it first.
async fn create_vault(config: &Config, api: &Api, from_stdin: bool, has_pin: bool) -> Result<bool> {
    if has_pin {
        return fatal(
            3,
            "the server has no vault, but this device used one before. Refusing to create a new vault.",
        );
    }
    let (pass, interactive) = read_passphrase(from_stdin, "New passphrase: ")?;
    if pass.is_empty() {
        return fatal(1, "empty passphrase");
    }
    if interactive {
        let again = rpassword::prompt_password("Repeat passphrase: ")?;
        if again != pass {
            return fatal(1, "passphrases do not match");
        }
    }
    let salt = random_salt();
    let kdf = KdfParams::INTERACTIVE;
    let master = derive_master_key(&pass, &salt, kdf)?;
    let check = Codec::new(&master).make_key_check();
    if !api.put_vault(&b64e(&salt), kdf, &check).await? {
        return Ok(false);
    }
    config.store_vault_pin(&vault_pin(&b64e(&salt), &check))?;
    config.store_master_key(&master)?;
    eprintln!("Vault created. Key stored.");
    Ok(true)
}

fn open_vault(
    cfg: &Config,
    vault: &VaultInfo,
    pin: Option<&String>,
    from_stdin: bool,
) -> Result<()> {
    let salt_b64 = vault
        .salt
        .as_deref()
        .ok_or_else(|| anyhow!("server sent no salt"))?;
    let now = vault_pin(salt_b64, vault.key_check.as_deref().unwrap_or(""));
    if let Some(path) = pin
        && *path != now
    {
        return fatal(
            3,
            "the vault on the server changed since this device first unlocked.",
        );
    }
    let salt = b64d(salt_b64)?;
    let kdf = vault
        .kdf
        .ok_or_else(|| anyhow!("server sent no kdf parameters"))?;
    kdf.validate(salt.len()).map_err(|meta| Fatal {
        code: 3,
        msg: meta.to_string(),
    })?;
    let (pass, _) = read_passphrase(from_stdin, "Passphrase: ")?;
    let master = derive_master_key(&pass, &salt, kdf)?;
    if !Codec::new(&master).verify_key_check(vault.key_check.as_deref().unwrap_or("")) {
        return fatal(3, "wrong passphrase");
    }
    cfg.store_vault_pin(&now)?;
    cfg.store_master_key(&master)?;
    eprintln!("Unlocked. Key stored.");
    Ok(())
}

pub async fn unlock(config: &Config, from_stdin: bool) -> Result<()> {
    let auth = Auth::load(config)?;
    let api = Api::new(&auth.pairing.server, Some(auth.clone()));
    let mut vault = api.get_vault().await.map_err(|error| Fatal {
        code: 4,
        msg: format!("server unreachable: {error:#}"),
    })?;
    let pin = config.vault_pin();
    if !vault.initialized {
        if create_vault(config, &api, from_stdin, pin.is_some()).await? {
            return Ok(());
        }
        vault = api.get_vault().await?;
    }
    open_vault(config, &vault, pin.as_ref(), from_stdin)
}

fn abs_folder(folder: &Path) -> Result<PathBuf> {
    std::fs::canonicalize(folder).map_err(|error| {
        Fatal {
            code: 1,
            msg: format!("cannot open folder {}: {error}", folder.display()),
        }
        .into()
    })
}

struct SyncOpts {
    once: bool,
    yes: bool,
    allow_mass_delete: bool,
    parallel: usize,
    action: Option<Action>,
}

impl SyncOpts {
    /// A one-shot sync that runs `action` without prompts.
    fn once_with(action: Action) -> SyncOpts {
        SyncOpts {
            once: true,
            yes: true,
            allow_mass_delete: false,
            parallel: 2,
            action: Some(action),
        }
    }
}

/// A value below 1, or one that is not a whole number, gives the default.
fn positive_or<T: std::str::FromStr + PartialOrd + From<u8>>(value: Option<String>, default: T) -> T {
    value
        .and_then(|value| value.parse::<T>().ok())
        .filter(|count| *count >= T::from(1))
        .unwrap_or(default)
}

fn engine_cfg(config: &Config, folder: &Path, opts: SyncOpts) -> Result<(EngineCfg, PathBuf)> {
    let auth = Auth::load(config)?;
    let pairing = auth.pairing.clone();
    let master_key = config.master_key()?;
    let dir = config.profile_dir(folder);
    std::fs::create_dir_all(&dir)?;
    std::fs::write(dir.join("folder.txt"), folder.to_string_lossy().as_bytes())?;
    let env_cfg = EngineCfg {
        root: folder.to_path_buf(),
        state_db: dir.join("state.db"),
        device_name: pairing.device_name,
        base_url: pairing.server,
        auth,
        codec: Codec::new(&master_key),
        once: opts.once,
        yes: opts.yes,
        allow_mass_delete: opts.allow_mass_delete,
        interactive: std::io::stdin().is_terminal(),
        max_parallel: opts.parallel,
        compact_after: positive_or(std::env::var("OBSINK_COMPACT_AFTER").ok(), DEFAULT_COMPACT_AFTER),
        pull_batch: positive_or(std::env::var("OBSINK_PULL_BATCH").ok(), PULL_BATCH),
        action: opts.action,
    };
    Ok((env_cfg, dir))
}

async fn shutdown_signal(sender: watch::Sender<bool>) {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate()).expect("signal");
        let mut int = signal(SignalKind::interrupt()).expect("signal");
        tokio::select! {
            _ = term.recv() => {}
            _ = int.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
    let _ = sender.send(true);
}

pub async fn sync(config: &Config, args: SyncArgs) -> Result<()> {
    let opts = SyncOpts {
        once: args.once,
        yes: args.yes,
        allow_mass_delete: args.allow_mass_delete,
        parallel: args.parallel,
        action: None,
    };
    run_sync(config, &args.folder, opts).await
}

async fn run_sync(config: &Config, folder: &Path, opts: SyncOpts) -> Result<()> {
    let folder = abs_folder(folder)?;
    let once = opts.once;
    let (env_cfg, dir) = engine_cfg(config, &folder, opts)?;
    let Some(_lock) = try_lock(&dir)? else {
        return fatal(1, "another obsink process syncs this folder");
    };
    let mut root = Root::open(&folder)?;
    let engine = Engine::new(env_cfg)?;
    root.rules = engine.shared_rules();
    let root = Arc::new(root);
    let (fs_tx, fs_rx) = mpsc::unbounded_channel::<FsEvent>();
    let _watch = if once {
        None
    } else {
        Some(watcher::start(root, fs_tx.clone())?)
    };
    let (sd_tx, sd_rx) = watch::channel(false);
    tokio::spawn(shutdown_signal(sd_tx));
    tracing::info!("syncing {}", folder.display());
    let run_result = engine.run(fs_rx, sd_rx).await;
    drop(fs_tx);
    run_result
}

fn print_profile(folder: &Path, dir: &Path) -> Result<()> {
    let db = dir.join("state.db");
    println!("folder:  {}", folder.display());
    if !db.exists() {
        println!("  no state yet");
        return Ok(());
    }
    let running = try_lock(dir)?.is_none();
    let store = Store::open(&db)?;
    let connection_state = store
        .meta_get(keys::CONN_STATE)?
        .unwrap_or_else(|| "unknown".into());
    println!(
        "  connection:  {}",
        if running {
            connection_state
        } else {
            "not running".to_string()
        }
    );
    let last = store.meta_int(keys::LAST_SYNC_MS)?;
    println!(
        "  last sync:   {}",
        if last > 0 {
            fmt_utc(last / 1000)
        } else {
            "never".to_string()
        }
    );
    let files = store.files()?.iter().filter(|file| !file.deleted).count();
    println!("  files:       {files}");
    println!(
        "  pending:     {}",
        store.count_pending()? + store.count_dirty_docs()?
    );
    let old: Vec<String> = store
        .old_copies()?
        .into_iter()
        .filter(|path| folder.join(path).exists())
        .collect();
    if !old.is_empty() {
        println!(
            "  old copies:  {} (kept, not uploaded, decide when run in a terminal)",
            old.len()
        );
        for path in old {
            println!("    {path}");
        }
    }
    Ok(())
}

pub async fn status(config: &Config, folder: Option<PathBuf>) -> Result<()> {
    let pairing = config.pairing()?;
    let mut profiles = config.profiles();
    if let Some(file) = folder {
        let abs = abs_folder(&file)?;
        profiles.retain(|(path, _)| *path == abs);
    }
    println!("server:  {}", pairing.server);
    println!("device:  {}", pairing.device_name);
    match &pairing.oidc {
        Some(oidc_conf) => println!("login:   oidc ({})", oidc_conf.issuer),
        None => println!("login:   {}", pairing.method),
    }
    match config.master_key() {
        Ok(master_key) => {
            use sha2::Digest;
            println!("key:     {}", &hex::encode(sha2::Sha256::digest(master_key))[..16]);
        }
        Err(_) => println!("key:     not unlocked"),
    }
    if profiles.is_empty() {
        println!("no synced folders");
        return Ok(());
    }
    for (folder, dir) in profiles {
        print_profile(&folder, &dir)?;
    }
    Ok(())
}

fn locate(config: &Config, path: &Path) -> Result<(PathBuf, PathBuf, String)> {
    let abs = if path.exists() {
        std::fs::canonicalize(path)?
    } else {
        let mut tail = Vec::new();
        let mut cur = path;
        while !cur.exists() {
            tail.push(cur.file_name().ok_or_else(|| anyhow!("bad path"))?);
            cur = match cur.parent() {
                Some(found) if !found.as_os_str().is_empty() => found,
                _ => Path::new("."),
            };
            if cur == Path::new(".") {
                break;
            }
        }
        let mut abs = std::fs::canonicalize(cur)?;
        for part in tail.iter().rev() {
            abs.push(part);
        }
        abs
    };
    let (folder, dir) = config.profile_for_path(&abs).ok_or_else(|| Fatal {
        code: 1,
        msg: "this path is not inside a synced folder".into(),
    })?;
    let rel = abs
        .strip_prefix(&folder)?
        .to_string_lossy()
        .replace('\\', "/");
    Ok((folder, dir, rel))
}

async fn open_session(config: &Config) -> Result<(Arc<Conn>, watch::Sender<bool>)> {
    let auth = Auth::load(config)?;
    let (sender, mut receiver) = mpsc::unbounded_channel();
    let (stop_tx, stop_rx) = watch::channel(false);
    tokio::spawn(run_connection(
        auth.pairing.server.clone(),
        auth,
        sender,
        stop_rx,
    ));
    let wait_result = tokio::time::timeout(ONE_SHOT_TIMEOUT, async {
        while let Some(event) = receiver.recv().await {
            match event {
                Event::Connected(connection, ..) => return Some(connection),
                Event::ConnectFailed(_) => return None,
                _ => {}
            }
        }
        None
    })
    .await;
    match wait_result {
        Ok(Some(connection)) => {
            tokio::spawn(async move { while receiver.recv().await.is_some() {} });
            Ok((connection, stop_tx))
        }
        _ => {
            let _ = stop_tx.send(true);
            fatal(4, "server unreachable")
        }
    }
}

pub async fn history(config: &Config, path: &Path) -> Result<()> {
    config.master_key()?;
    let (_, dir, rel) = locate(config, path)?;
    let n = paths::normalize_path(&rel).map_err(|_| anyhow!("bad path"))?;
    let store = Store::open(&dir.join("state.db"))?;
    let file_record = store
        .files()?
        .into_iter()
        .find(|candidate| !candidate.deleted && paths::fold_path(&candidate.path) == paths::fold_path(&n))
        .ok_or_else(|| Fatal {
            code: 1,
            msg: "file is not synced".into(),
        })?;
    drop(store);
    let (connection, stop) = open_session(config).await?;
    let codec = Codec::new(&config.master_key()?);
    let blobs = blob_versions(&connection, &codec, &file_record.file).await;
    let snapshots = list_versions(&connection, &file_record.file).await;
    let _ = stop.send(true);
    print_history(file_record.ftype, blobs?, snapshots?);
    Ok(())
}

/// Prints the blob versions and the snapshots of one file ID. A converted file has both.
fn print_history(ftype: FileType, blobs: Vec<BlobVer>, mut snapshots: Vec<VersionInfo>) {
    let is_blob = ftype == FileType::Blob;
    if blobs.is_empty() && snapshots.is_empty() {
        println!("{}", if is_blob { "no older versions" } else { "no saved versions yet" });
    }
    if is_blob || !blobs.is_empty() {
        println!("{:>8}  {:<24} {:>10}  device", "rev", "time", "size");
        for version in blobs {
            println!(
                "{:>8}  {:<24} {:>10}  {}",
                version.rev,
                fmt_utc(version.created),
                version.size,
                version.device.unwrap_or_default()
            );
        }
    }
    snapshots.sort_by_key(|version| version.upto);
    if !is_blob || !snapshots.is_empty() {
        println!("{:>8}  {:<24} {:>10}", "version", "time", "size");
        for version in snapshots {
            println!("{:>8}  {:<24} {:>10}", version.upto, fmt_utc(version.created), version.size);
        }
    }
}

pub async fn log(
    config: &Config,
    since: Option<String>,
    device: Option<String>,
    kind: Option<AuditKind>,
) -> Result<()> {
    let min_time = match since {
        Some(since_text) => {
            let secs = parse_duration(&since_text).ok_or_else(|| Fatal {
                code: 2,
                msg: format!("bad duration {since_text}. Use 30s, 15m, 2h or 7d."),
            })?;
            now_secs() - secs
        }
        None => 0,
    };
    let codec = Codec::new(&config.master_key()?);
    let (connection, stop) = open_session(config).await?;
    let reply = connection
        .request(|id| ClientMsg::AuditPull {
            id,
            after: 0,
            limit: 5000,
        })
        .await;
    if let Ok(ServerMsg::Audit { rows, .. }) = &reply {
        report_unknown_kinds(&connection, &codec, rows).await?;
    }
    let _ = stop.send(true);
    let (rows, devices) = match reply? {
        ServerMsg::Audit { rows, devices, .. } => (rows, devices),
        ServerMsg::Error { message, .. } => return fatal(1, message),
        other => return fatal(1, format!("unexpected reply: {other:?}")),
    };
    for audit_entry in audit::open_rows(&codec, rows, &devices) {
        if audit_entry.time < min_time
            || kind.as_ref().is_some_and(|kind_filter| *kind_filter != audit_entry.kind)
            || device
                .as_ref()
                .is_some_and(|device_filter| *device_filter != audit_entry.device && *device_filter != audit_entry.device_name)
        {
            continue;
        }
        println!("{}", audit::line(&audit_entry));
    }
    Ok(())
}

/// Writes one audit error row for each row that `log` skips.
async fn report_unknown_kinds(connection: &Conn, codec: &Codec, rows: &[AuditRow]) -> Result<()> {
    let mut unknown = UnknownSeen::default();
    for row in rows {
        let RowKind::Unknown(value) = &row.kind else {
            continue;
        };
        let Some(message) = unknown.note("audit kind", &row.id.to_string(), value) else {
            continue;
        };
        let fields = audit::Fields {
            message: Some(message),
            app: Some(format!("obsink-cli {}", env!("CARGO_PKG_VERSION"))),
            ..Default::default()
        };
        let payload = audit::seal(codec, fields);
        connection
            .request(|id| ClientMsg::AuditPut {
                id,
                kind: AuditKind::Error,
                payload,
            })
            .await?;
    }
    Ok(())
}

pub async fn restore(
    config: &Config,
    path: &Path,
    version: Option<i64>,
    deleted: bool,
) -> Result<()> {
    let (folder, _, rel) = locate(config, path)?;
    let action = if deleted {
        Action::RestoreDeleted { path: rel }
    } else {
        Action::Restore {
            path: rel,
            upto: version,
        }
    };
    run_sync(config, &folder, SyncOpts::once_with(action)).await
}

fn pending_conflicts(dir: &Path) -> Result<Vec<(crate::store::ConflictRow, Option<String>)>> {
    let db = dir.join("state.db");
    if !db.exists() {
        return Ok(Vec::new());
    }
    let store = Store::open(&db)?;
    let files = store.files()?;
    Ok(store
        .conflicts()?
        .into_iter()
        .map(|row| {
            let mine = files
                .iter()
                .find(|file_record| file_record.file == row.file && !file_record.deleted)
                .map(|file_record| file_record.path.clone());
            (row, mine)
        })
        .collect())
}

pub async fn conflicts_list(config: &Config, folder: Option<PathBuf>) -> Result<()> {
    let folder = folder.unwrap_or_else(|| PathBuf::from("."));
    let (_, dir, _) = locate(config, &folder)?;
    let list = pending_conflicts(&dir)?;
    if list.is_empty() {
        println!("no pending conflicts");
    }
    for (row, mine) in list {
        match mine {
            Some(copy) => println!("{}  (conflict copy: {copy})", row.orig_path),
            None => println!("{}  (conflict copy is gone)", row.orig_path),
        }
    }
    Ok(())
}

pub async fn conflicts_diff(config: &Config, path: &Path) -> Result<()> {
    let (folder, dir, rel) = locate(config, path)?;
    let path_key = paths::fold_path(&paths::normalize_path(&rel).map_err(|_| anyhow!("bad path"))?);
    let (row, mine) = pending_conflicts(&dir)?
        .into_iter()
        .find(|(row, mine)| {
            paths::fold_path(&row.orig_path) == path_key
                || mine.as_ref().is_some_and(|meta| paths::fold_path(meta) == path_key)
        })
        .ok_or_else(|| Fatal {
            code: 1,
            msg: "no pending conflict for this path".into(),
        })?;
    let mine = mine.ok_or_else(|| Fatal {
        code: 1,
        msg: "the conflict copy is gone".into(),
    })?;
    let theirs = std::fs::read(folder.join(&row.orig_path))?;
    let ours = std::fs::read(folder.join(&mine))?;
    let (Ok(theirs), Ok(ours)) = (
        String::from_utf8(theirs.clone()),
        String::from_utf8(ours.clone()),
    ) else {
        println!("--- {} (theirs, {} bytes)", row.orig_path, theirs.len());
        println!("+++ {mine} (mine, {} bytes)", ours.len());
        println!("binary files differ");
        return Ok(());
    };
    println!("--- {} (theirs)", row.orig_path);
    println!("+++ {mine} (mine)");
    print!("{}", line_diff(&theirs, &ours));
    Ok(())
}

/// Line diff as ` `, `-` and `+` lines. Each distinct line becomes one private-use character.
fn line_diff(local_text: &str, remote_text: &str) -> String {
    const BASE: u32 = 0xF0000;
    fn enc(diff_text: &str, ids: &mut HashMap<String, char>, lines: &mut Vec<String>) -> String {
        diff_text.split_inclusive('\n')
            .map(|line| {
                *ids.entry(line.to_string()).or_insert_with(|| {
                    lines.push(line.to_string());
                    char::from_u32(BASE + lines.len() as u32 - 1).unwrap_or('\u{FFFD}')
                })
            })
            .collect()
    }
    let mut ids = HashMap::new();
    let mut lines = Vec::new();
    let encoded_local = enc(local_text, &mut ids, &mut lines);
    let encoded_remote = enc(remote_text, &mut ids, &mut lines);
    let mut out = String::new();
    for chunk in dissimilar::diff(&encoded_local, &encoded_remote) {
        let (mark, encoded_chunk) = match chunk {
            dissimilar::Chunk::Equal(encoded_chunk) => (' ', encoded_chunk),
            dissimilar::Chunk::Delete(encoded_chunk) => ('-', encoded_chunk),
            dissimilar::Chunk::Insert(encoded_chunk) => ('+', encoded_chunk),
        };
        for chr in encoded_chunk.chars() {
            let line = &lines[(chr as u32 - BASE) as usize];
            out.push(mark);
            out.push_str(line);
            if !line.ends_with('\n') {
                out.push('\n');
            }
        }
    }
    out
}

pub async fn conflicts_resolve(config: &Config, path: &Path, resolve: Resolve) -> Result<()> {
    let (folder, _, rel) = locate(config, path)?;
    let action = Action::Conflict { path: rel, resolve };
    run_sync(config, &folder, SyncOpts::once_with(action)).await
}

async fn conflicts_dispatch(config: &Config, cmd: ConflictCmd) -> Result<()> {
    match cmd {
        ConflictCmd::List { folder } => conflicts_list(config, folder).await,
        ConflictCmd::Diff { path } => conflicts_diff(config, &path).await,
        ConflictCmd::KeepMine { path } => conflicts_resolve(config, &path, Resolve::KeepMine).await,
        ConflictCmd::KeepTheirs { path } => {
            conflicts_resolve(config, &path, Resolve::KeepTheirs).await
        }
        ConflictCmd::KeepBoth { path } => conflicts_resolve(config, &path, Resolve::KeepBoth).await,
    }
}

pub async fn dispatch(cli: Cli) -> Result<()> {
    let config = Config::new(cli.config_dir);
    match cli.cmd {
        Cmd::Pair { server, code, name } => pair(&config, &server, &code, name).await,
        Cmd::Login { server, name } => login(&config, &server, name).await,
        Cmd::Unlock { passphrase_stdin } => unlock(&config, passphrase_stdin).await,
        Cmd::Sync(args) => sync(&config, args).await,
        Cmd::Status { folder } => status(&config, folder).await,
        Cmd::History { path } => history(&config, &path).await,
        Cmd::Log {
            since,
            device,
            kind,
        } => log(&config, since, device, kind).await,
        Cmd::Restore {
            path,
            version,
            deleted,
        } => restore(&config, &path, version, deleted).await,
        Cmd::Conflicts { cmd } => conflicts_dispatch(&config, cmd).await,
    }
    .context("")
    .map_err(|error| match error.downcast::<Fatal>() {
        Ok(file) => file.into(),
        Err(error) => error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_invalid_limit_gives_the_default() {
        for bad in [None, Some("0"), Some("-1"), Some("1.5"), Some("x")] {
            assert_eq!(positive_or(bad.map(String::from), 24usize), 24);
            assert_eq!(positive_or(bad.map(String::from), 200i64), 200);
        }
        assert_eq!(positive_or(Some("1".to_string()), 24usize), 1);
    }
}

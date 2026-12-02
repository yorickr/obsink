use std::io::{BufRead, IsTerminal};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, anyhow};
use clap::{Args, Parser, Subcommand};
use tokio::sync::{mpsc, watch};

use crate::auth::{Auth, idp_login, new_device_key, pubkey_b64, server_login};
use crate::config::{Config, DEVICE_KEY, Pairing, REFRESH_TOKEN, try_lock};
use crate::crypto::{Codec, KdfParams, derive_master_key, random_salt};
use crate::engine::{Action, Engine, EngineCfg, Fatal, FsEvent, list_versions};
use crate::fs::Root;
use crate::store::Store;
use crate::transport::{Api, Conn, Event, b64d, b64e, run_connection};
use crate::{paths, watcher};

#[derive(Parser)]
#[command(
    name = "obsync",
    version,
    about = "Sync a folder with an Obsidian live sync server"
)]
pub struct Cli {
    /// Folder for config and state. Default: the OS config directory under obsync/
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
    /// List the saved versions of a file
    History { path: PathBuf },
    /// Restore a file to an earlier version
    Restore {
        path: PathBuf,
        /// Version to restore (the `upto` value from `history`). Default: the newest
        #[arg(long)]
        version: Option<i64>,
    },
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

pub fn fatal<T>(code: i32, msg: impl Into<String>) -> Result<T> {
    Err(Fatal {
        code,
        msg: msg.into(),
    }
    .into())
}

fn hostname() -> String {
    std::fs::read_to_string("/etc/hostname")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| std::env::var("HOSTNAME").ok())
        .or_else(|| std::env::var("COMPUTERNAME").ok())
        .unwrap_or_else(|| "obsync-cli".to_string())
}

fn read_passphrase(from_stdin: bool, prompt: &str) -> Result<(String, bool)> {
    if let Ok(p) = std::env::var("OBSYNC_PASSPHRASE") {
        return Ok((p, false));
    }
    if from_stdin {
        let mut line = String::new();
        std::io::stdin().lock().read_line(&mut line)?;
        return Ok((line.trim_end_matches(['\n', '\r']).to_string(), false));
    }
    if !std::io::stdin().is_terminal() {
        return fatal(
            1,
            "no terminal for the passphrase prompt. Use --passphrase-stdin or OBSYNC_PASSPHRASE.",
        );
    }
    Ok((rpassword::prompt_password(prompt)?, true))
}

pub async fn pair(cfg: &Config, server: &str, code: &str, name: Option<String>) -> Result<()> {
    let name = name.unwrap_or_else(hostname);
    let server = server.trim_end_matches('/').to_string();
    let key = new_device_key();
    let r = Api::new(&server, None)
        .pair(code, &name, &pubkey_b64(&key))
        .await
        .map_err(|e| Fatal {
            code: 1,
            msg: format!("{e:#}"),
        })?;
    cfg.store_secret(DEVICE_KEY, &hex::encode(key.to_bytes()))?;
    cfg.save_pairing(&Pairing {
        server,
        device_id: r.device_id,
        device_name: name.clone(),
        method: "device_key".into(),
        oidc: None,
    })?;
    eprintln!("Paired as {name:?}.");
    Ok(())
}

pub async fn login(cfg: &Config, server: &str, name: Option<String>) -> Result<()> {
    let name = name.unwrap_or_else(hostname);
    let server = server.trim_end_matches('/').to_string();
    let conf = Api::new(&server, None)
        .auth_config()
        .await
        .map_err(|e| Fatal {
            code: 4,
            msg: format!("server unreachable: {e:#}"),
        })?;
    let Some(o) = conf["oidc"].as_object() else {
        return fatal(
            1,
            "this server has no OpenID Connect login. Use `obsync pair`.",
        );
    };
    let get = |k: &str| o.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let http = crate::auth::http_client();
    let (oidc, tokens) = idp_login(&http, &get("issuer"), &get("client_id"), &get("scopes"))
        .await
        .map_err(|e| Fatal {
            code: 1,
            msg: format!("{e:#}"),
        })?;
    let Some(refresh) = tokens.refresh_token else {
        return fatal(
            1,
            "the identity provider sent no refresh token. Allow the offline_access scope for this client.",
        );
    };
    let device_id = hex::encode(rand::random::<[u8; 16]>());
    let body = serde_json::json!({"method": "oidc", "access_token": tokens.access_token, "device_id": device_id, "name": name});
    server_login(&http, &server, body).await?;
    cfg.store_secret(REFRESH_TOKEN, &refresh)?;
    cfg.save_pairing(&Pairing {
        server,
        device_id,
        device_name: name.clone(),
        method: "oidc".into(),
        oidc: Some(oidc),
    })?;
    eprintln!("Logged in as {name:?}.");
    Ok(())
}

pub async fn unlock(cfg: &Config, from_stdin: bool) -> Result<()> {
    let auth = Auth::load(cfg)?;
    let api = Api::new(&auth.pairing.server, Some(auth.clone()));
    let vault = api.get_vault().await.map_err(|e| Fatal {
        code: 4,
        msg: format!("server unreachable: {e:#}"),
    })?;
    let mut initialized = vault.initialized;
    let mut vault = vault;
    loop {
        if !initialized {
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
            if api.put_vault(&b64e(&salt), kdf, &check).await? {
                cfg.store_master_key(&master)?;
                eprintln!("Vault created. Key stored.");
                return Ok(());
            }
            vault = api.get_vault().await?;
            initialized = true;
            continue;
        }
        let (pass, _) = read_passphrase(from_stdin, "Passphrase: ")?;
        let salt = b64d(
            vault
                .salt
                .as_deref()
                .ok_or_else(|| anyhow!("server sent no salt"))?,
        )?;
        let kdf = vault
            .kdf
            .ok_or_else(|| anyhow!("server sent no kdf parameters"))?;
        let master = derive_master_key(&pass, &salt, kdf)?;
        if !Codec::new(&master).verify_key_check(vault.key_check.as_deref().unwrap_or("")) {
            return fatal(3, "wrong passphrase");
        }
        cfg.store_master_key(&master)?;
        eprintln!("Unlocked. Key stored.");
        return Ok(());
    }
}

fn abs_folder(folder: &Path) -> Result<PathBuf> {
    std::fs::canonicalize(folder).map_err(|e| {
        Fatal {
            code: 1,
            msg: format!("cannot open folder {}: {e}", folder.display()),
        }
        .into()
    })
}

fn engine_cfg(
    cfg: &Config,
    folder: &Path,
    once: bool,
    yes: bool,
    allow_mass_delete: bool,
    parallel: usize,
    action: Option<Action>,
) -> Result<(EngineCfg, PathBuf)> {
    let auth = Auth::load(cfg)?;
    let pairing = auth.pairing.clone();
    let key = cfg.master_key()?;
    let dir = cfg.profile_dir(folder);
    std::fs::create_dir_all(&dir)?;
    std::fs::write(dir.join("folder.txt"), folder.to_string_lossy().as_bytes())?;
    let ec = EngineCfg {
        root: folder.to_path_buf(),
        state_db: dir.join("state.db"),
        device_name: pairing.device_name,
        base_url: pairing.server,
        auth,
        codec: Codec::new(&key),
        once,
        yes,
        allow_mass_delete,
        interactive: std::io::stdin().is_terminal(),
        max_parallel: parallel,
        compact_after: std::env::var("OBSYNC_COMPACT_AFTER")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(200),
        action,
    };
    Ok((ec, dir))
}

async fn shutdown_signal(tx: watch::Sender<bool>) {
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
    let _ = tx.send(true);
}

pub async fn sync(cfg: &Config, a: SyncArgs) -> Result<()> {
    run_sync(
        cfg,
        &a.folder,
        a.once,
        a.yes,
        a.allow_mass_delete,
        a.parallel,
        None,
    )
    .await
}

async fn run_sync(
    cfg: &Config,
    folder: &Path,
    once: bool,
    yes: bool,
    allow_mass_delete: bool,
    parallel: usize,
    action: Option<Action>,
) -> Result<()> {
    let folder = abs_folder(folder)?;
    let (ec, dir) = engine_cfg(cfg, &folder, once, yes, allow_mass_delete, parallel, action)?;
    let Some(_lock) = try_lock(&dir)? else {
        return fatal(1, "another obsync process syncs this folder");
    };
    let root = Arc::new(Root::open(&folder)?);
    let engine = Engine::new(ec)?;
    let (fs_tx, fs_rx) = mpsc::unbounded_channel::<FsEvent>();
    let _watch = if once {
        None
    } else {
        Some(watcher::start(root, fs_tx.clone())?)
    };
    let (sd_tx, sd_rx) = watch::channel(false);
    tokio::spawn(shutdown_signal(sd_tx));
    tracing::info!("syncing {}", folder.display());
    let r = engine.run(fs_rx, sd_rx).await;
    drop(fs_tx);
    r
}

fn fmt_utc(secs: i64) -> String {
    let days = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400);
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z.rem_euclid(146097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!(
        "{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02} UTC",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

pub async fn status(cfg: &Config, folder: Option<PathBuf>) -> Result<()> {
    let pairing = cfg.pairing()?;
    let mut profiles = cfg.profiles();
    if let Some(f) = folder {
        let abs = abs_folder(&f)?;
        profiles.retain(|(p, _)| *p == abs);
    }
    println!("server:  {}", pairing.server);
    println!("device:  {}", pairing.device_name);
    match &pairing.oidc {
        Some(o) => println!("login:   oidc ({})", o.issuer),
        None => println!("login:   {}", pairing.method),
    }
    if profiles.is_empty() {
        println!("no synced folders");
        return Ok(());
    }
    for (folder, dir) in profiles {
        let db = dir.join("state.db");
        println!("folder:  {}", folder.display());
        if !db.exists() {
            println!("  no state yet");
            continue;
        }
        let running = try_lock(&dir)?.is_none();
        let s = Store::open(&db)?;
        let state = s
            .meta_get("conn_state")?
            .unwrap_or_else(|| "unknown".into());
        println!(
            "  connection:  {}",
            if running {
                state
            } else {
                "not running".to_string()
            }
        );
        let last = s.meta_int("last_sync_ms")?;
        println!(
            "  last sync:   {}",
            if last > 0 {
                fmt_utc(last / 1000)
            } else {
                "never".to_string()
            }
        );
        let files = s.files()?.iter().filter(|f| !f.deleted).count();
        println!("  files:       {files}");
        println!(
            "  pending:     {}",
            s.count_pending()? + s.count_dirty_docs()?
        );
    }
    Ok(())
}

fn locate(cfg: &Config, path: &Path) -> Result<(PathBuf, PathBuf, String)> {
    let abs = if path.exists() {
        std::fs::canonicalize(path)?
    } else {
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        std::fs::canonicalize(parent)?.join(path.file_name().ok_or_else(|| anyhow!("bad path"))?)
    };
    let (folder, dir) = cfg.profile_for_path(&abs).ok_or_else(|| Fatal {
        code: 1,
        msg: "this path is not inside a synced folder".into(),
    })?;
    let rel = abs
        .strip_prefix(&folder)?
        .to_string_lossy()
        .replace('\\', "/");
    Ok((folder, dir, rel))
}

async fn open_session(cfg: &Config) -> Result<(Arc<Conn>, watch::Sender<bool>)> {
    let auth = Auth::load(cfg)?;
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (stop_tx, stop_rx) = watch::channel(false);
    tokio::spawn(run_connection(
        auth.pairing.server.clone(),
        auth,
        tx,
        stop_rx,
    ));
    let res = tokio::time::timeout(Duration::from_secs(15), async {
        while let Some(ev) = rx.recv().await {
            match ev {
                Event::Connected(c, _) => return Some(c),
                Event::ConnectFailed(_) => return None,
                _ => {}
            }
        }
        None
    })
    .await;
    match res {
        Ok(Some(c)) => {
            tokio::spawn(async move { while rx.recv().await.is_some() {} });
            Ok((c, stop_tx))
        }
        _ => {
            let _ = stop_tx.send(true);
            fatal(4, "server unreachable")
        }
    }
}

pub async fn history(cfg: &Config, path: &Path) -> Result<()> {
    cfg.master_key()?;
    let (_, dir, rel) = locate(cfg, path)?;
    let n = paths::normalize_path(&rel).map_err(|_| anyhow!("bad path"))?;
    let store = Store::open(&dir.join("state.db"))?;
    let rec = store
        .files()?
        .into_iter()
        .find(|f| !f.deleted && paths::fold_path(&f.path) == paths::fold_path(&n))
        .ok_or_else(|| Fatal {
            code: 1,
            msg: "file is not synced".into(),
        })?;
    if rec.ftype == "blob" {
        return fatal(1, "attachments have no version history");
    }
    drop(store);
    let (conn, stop) = open_session(cfg).await?;
    let list = list_versions(&conn, &rec.file).await;
    let _ = stop.send(true);
    let mut list = list?;
    list.sort_by_key(|v| v.upto);
    if list.is_empty() {
        println!("no saved versions yet");
    }
    println!("{:>8}  {:<24} {:>10}", "version", "time", "size");
    for v in list {
        println!("{:>8}  {:<24} {:>10}", v.upto, fmt_utc(v.created), v.size);
    }
    Ok(())
}

pub async fn restore(cfg: &Config, path: &Path, version: Option<i64>) -> Result<()> {
    let (folder, _, rel) = locate(cfg, path)?;
    run_sync(
        cfg,
        &folder,
        true,
        true,
        false,
        2,
        Some(Action::Restore {
            path: rel,
            upto: version,
        }),
    )
    .await
}

pub async fn dispatch(cli: Cli) -> Result<()> {
    let cfg = Config::new(cli.config_dir);
    match cli.cmd {
        Cmd::Pair { server, code, name } => pair(&cfg, &server, &code, name).await,
        Cmd::Login { server, name } => login(&cfg, &server, name).await,
        Cmd::Unlock { passphrase_stdin } => unlock(&cfg, passphrase_stdin).await,
        Cmd::Sync(a) => sync(&cfg, a).await,
        Cmd::Status { folder } => status(&cfg, folder).await,
        Cmd::History { path } => history(&cfg, &path).await,
        Cmd::Restore { path, version } => restore(&cfg, &path, version).await,
    }
    .context("")
    .map_err(|e| match e.downcast::<Fatal>() {
        Ok(f) => f.into(),
        Err(e) => e,
    })
}

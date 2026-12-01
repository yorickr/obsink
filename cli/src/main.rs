use clap::Parser;
use obsink::commands::{Cli, dispatch};
use obsink::engine::Fatal;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .with_target(false)
        .init();
    let cli = Cli::parse();
    if let Err(e) = dispatch(cli).await {
        let code = match e.downcast_ref::<Fatal>() {
            Some(f) => f.code,
            None => 1,
        };
        let msg = match e.downcast_ref::<Fatal>() {
            Some(f) => f.msg.clone(),
            None => format!("{e:#}"),
        };
        eprintln!("error: {msg}");
        std::process::exit(code);
    }
}

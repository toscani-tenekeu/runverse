//! `runverse-server`: the API server (no arguments), `auth-cli <status|on|off|reset>` (the port of
//! api/src/auth-cli.ts) or `install <language ...>` (the port of api/src/install.ts).

use runverse::config::Config;
use runverse::piston::Piston;

fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().with_max_level(tracing::Level::INFO).with_target(false).init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let config = Config::from_env();
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build()?;
    match args.first().map(String::as_str) {
        None | Some("serve") => runtime.block_on(runverse::server::run(config)),
        Some("auth-cli") => {
            let code = runverse::auth_cli::run(&config, args.get(1).map(String::as_str))?;
            std::process::exit(code)
        }
        Some("install") => {
            let piston = Piston::new(config.piston_url.clone(), reqwest::Client::new());
            let code = runtime.block_on(runverse::install::run(&piston, &args[1..]))?;
            std::process::exit(code)
        }
        Some(other) => {
            eprintln!("Unknown command \"{other}\". Usage: runverse-server [serve | auth-cli <status|on|off|reset> | install <language ...>]");
            std::process::exit(2)
        }
    }
}

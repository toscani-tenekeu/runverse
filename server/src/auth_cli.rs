//! `./scripts/auth.sh on | off | reset | status` (port of `api/src/auth-cli.ts`), run as
//! `runverse-server auth-cli <command>` inside the API container.

use crate::auth::{Auth, credentials_banner};
use crate::config::Config;

/// Runs the command and returns the process exit code.
pub fn run(config: &Config, cmd: Option<&str>) -> anyhow::Result<i32> {
    let auth = Auth::new(&config.data_dir, config.auth_start_enabled);
    if !auth.file().exists() {
        println!("Runverse has not started yet. Start it with \"docker compose up -d\", then run this again.");
        return Ok(1);
    }
    let (enabled, username) = auth.status()?;
    match cmd {
        Some("status") => println!(
            "{}",
            if enabled {
                format!("Sign-in is ON. Username: {username}. Password forgotten? ./scripts/auth.sh reset")
            } else {
                "Sign-in is OFF: anyone who can reach the site can use the editor. Turn it on with ./scripts/auth.sh on".into()
            }
        ),
        Some("on") => match auth.switch_on()? {
            Some(c) => println!("{}", credentials_banner(&c.username, &c.password, "switched on")),
            None => println!("Sign-in is already ON (username: {username}). For a new password run ./scripts/auth.sh reset"),
        },
        Some("off") => {
            auth.switch_off()?;
            println!("{}", if enabled { "Sign-in is OFF. The editor is now open to anyone who can reach it." } else { "Sign-in was already OFF." });
        }
        Some("reset") => {
            let c = auth.reset_password()?;
            println!("{}", credentials_banner(&c.username, &c.password, "new password"));
            println!("Everyone signed in with the old password has been signed out.");
        }
        other => {
            println!("Usage: ./scripts/auth.sh on | off | reset | status");
            return Ok(if other.is_some() { 1 } else { 0 });
        }
    }
    Ok(0)
}

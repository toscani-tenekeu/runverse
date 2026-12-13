//! Installs Piston packages by landing-page id (port of `api/src/install.ts`), run as
//! `runverse-server install python cpp | all` by `./scripts/languages.sh`.

use std::collections::BTreeSet;

use crate::languages::{LANGUAGES, by_id};
use crate::piston::{Piston, compare_versions};

/// Runs the install and returns the process exit code.
pub async fn run(piston: &Piston, args: &[String]) -> anyhow::Result<i32> {
    if args.is_empty() {
        let ids: Vec<&str> = LANGUAGES.iter().map(|l| l.id).collect();
        println!("Usage: languages.sh <id...> | all\nIds: {}", ids.join(" "));
        return Ok(1);
    }
    let unknown: Vec<&str> = args.iter().map(String::as_str).filter(|a| *a != "all" && by_id(a).is_none()).collect();
    if !unknown.is_empty() {
        eprintln!("Unknown language: {}", unknown.join(", "));
        return Ok(1);
    }
    let ids: Vec<&str> = if args.iter().any(|a| a == "all") { LANGUAGES.iter().map(|l| l.id).collect() } else { args.iter().map(String::as_str).collect() };
    // Browser-only languages (pkg '') need nothing, and custom packages are built by scripts/languages.sh.
    let mut seen = BTreeSet::new();
    let names: Vec<&str> = ids
        .iter()
        .filter_map(|id| by_id(id).map(|l| l.pkg))
        .filter(|p| !p.is_empty() && !p.starts_with("custom:"))
        .filter(|p| seen.insert(*p))
        .collect();
    let available = piston.packages().await?;
    let mut failed = 0;
    for name in names {
        let mut versions: Vec<_> = available.iter().filter(|p| p.language == name).collect();
        versions.sort_by(|a, b| compare_versions(&a.language_version, &b.language_version));
        let Some(latest) = versions.first() else {
            eprintln!("✗ {name}: not in the Piston repository");
            failed += 1;
            continue;
        };
        if latest.installed {
            println!("✓ {name} {} already installed", latest.language_version);
            continue;
        }
        println!("… {name} {} installing", latest.language_version);
        match piston.install(name, &latest.language_version).await {
            Ok(_) => println!("✓ {name} {} installed", latest.language_version),
            Err(e) => {
                eprintln!("✗ {name}: {e}");
                failed += 1;
            }
        }
    }
    Ok(if failed > 0 { 1 } else { 0 })
}

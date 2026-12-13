//! Fair sharing and abuse limits for an open Runverse (port of `api/src/limits/config.ts`). Every number
//! can be changed in .env; the defaults come from measurements on a 6-CPU / 12 GB host.

use std::sync::LazyLock;

use crate::config::env_num_or as num;

fn flag(name: &str, d: bool) -> bool {
    let v = std::env::var(name).unwrap_or_default().to_lowercase();
    if v.is_empty() { d } else { ["1", "true", "on", "yes"].contains(&v.as_str()) }
}

/// Requests per minute and burst of one route class.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rate {
    pub per_minute: f64,
    pub burst: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Rates {
    pub create: Rate,
    pub start: Rate,
    pub run: Rate,
    pub files: Rate,
    pub db: Rate,
    pub other: Rate,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Turnstile {
    pub site_key: String,
    pub secret: String,
}

impl Turnstile {
    /// On when both keys are set, unless TURNSTILE is switched off.
    pub fn enabled(&self) -> bool {
        !self.site_key.is_empty() && !self.secret.is_empty() && flag("TURNSTILE", true)
    }
}

/// `LIMITS` (field names in snake_case; durations in milliseconds as in the TS).
#[derive(Debug, Clone, PartialEq)]
pub struct Limits {
    pub ipv6_prefix: f64,
    pub queue_max: f64,
    pub queue_stale_ms: f64,
    pub min_free_mb: f64,
    pub idle_minutes: f64,
    pub idle_busy_at: f64,
    pub idle_busy_minutes: f64,
    pub idle_full_at: f64,
    pub idle_full_minutes: f64,
    pub idle_queue_minutes: f64,
    pub heartbeat_interaction_minutes: f64,
    pub running_per_visitor: f64,
    pub workspaces_per_visitor: f64,
    pub db_running_per_workspace: f64,
    pub terminals_per_workspace: f64,
    pub runs_in_flight_per_visitor: f64,
    pub runs_in_flight_total: f64,
    pub creates_in_flight: f64,
    pub rates: Rates,
    pub cpu_hot: f64,
    pub cpu_throttle_after_ms: f64,
    pub throttle_cpus: f64,
    pub cpu_stop_after_ms: f64,
    pub flag_cooldown_ms: f64,
    pub flags_to_ban: f64,
    pub auto_ban_hours: f64,
    pub cpu_sample_ms: f64,
    pub disk_write_mbps: f64,
    pub disk_write_iops: f64,
    pub turnstile: Turnstile,
    pub admin_port: f64,
}

impl Limits {
    pub fn from_env() -> Self {
        let rate = |a: &str, ad: f64, b: &str, bd: f64| Rate { per_minute: num(a, ad), burst: num(b, bd) };
        Limits {
            ipv6_prefix: num("LIMIT_IPV6_PREFIX", 64.0),
            queue_max: num("WS_QUEUE_MAX", 100.0),
            queue_stale_ms: num("WS_QUEUE_STALE_SECONDS", 45.0) * 1000.0,
            min_free_mb: num("WS_MIN_FREE_MB", 1500.0),
            idle_minutes: num("WS_IDLE_MINUTES", 30.0),
            idle_busy_at: num("WS_IDLE_BUSY_AT", 0.7),
            idle_busy_minutes: num("WS_IDLE_BUSY_MINUTES", 10.0),
            idle_full_at: num("WS_IDLE_FULL_AT", 0.9),
            idle_full_minutes: num("WS_IDLE_FULL_MINUTES", 5.0),
            idle_queue_minutes: num("WS_IDLE_QUEUE_MINUTES", 5.0),
            heartbeat_interaction_minutes: num("WS_HEARTBEAT_INTERACTION_MINUTES", 10.0),
            running_per_visitor: num("LIMIT_RUNNING_PER_VISITOR", 2.0),
            workspaces_per_visitor: num("LIMIT_WORKSPACES_PER_VISITOR", 10.0),
            db_running_per_workspace: num("LIMIT_DB_RUNNING_PER_WORKSPACE", 2.0),
            terminals_per_workspace: num("LIMIT_TERMINALS_PER_WORKSPACE", 6.0),
            runs_in_flight_per_visitor: num("LIMIT_RUNS_IN_FLIGHT_PER_VISITOR", 2.0),
            runs_in_flight_total: num("LIMIT_RUNS_IN_FLIGHT_TOTAL", 24.0),
            creates_in_flight: num("LIMIT_CREATES_IN_FLIGHT", 3.0),
            rates: Rates {
                create: rate("RATE_CREATE_PER_MINUTE", 3.0, "RATE_CREATE_BURST", 5.0),
                start: rate("RATE_START_PER_MINUTE", 20.0, "RATE_START_BURST", 30.0),
                run: rate("RATE_RUN_PER_MINUTE", 20.0, "RATE_RUN_BURST", 20.0),
                files: rate("RATE_FILES_PER_MINUTE", 300.0, "RATE_FILES_BURST", 200.0),
                db: rate("RATE_DB_PER_MINUTE", 120.0, "RATE_DB_BURST", 100.0),
                other: rate("RATE_OTHER_PER_MINUTE", 600.0, "RATE_OTHER_BURST", 300.0),
            },
            cpu_hot: num("ABUSE_CPU_HOT", 0.9),
            cpu_throttle_after_ms: num("ABUSE_CPU_MINUTES", 10.0) * 60_000.0,
            throttle_cpus: num("ABUSE_THROTTLE_CPUS", 0.25),
            cpu_stop_after_ms: num("ABUSE_CPU_STOP_MINUTES", 10.0) * 60_000.0,
            flag_cooldown_ms: num("ABUSE_FLAG_COOLDOWN_MINUTES", 60.0) * 60_000.0,
            flags_to_ban: num("ABUSE_FLAGS_TO_BAN", 2.0),
            auto_ban_hours: num("ABUSE_BAN_HOURS", 24.0),
            cpu_sample_ms: num("ABUSE_CPU_SAMPLE_SECONDS", 20.0) * 1000.0,
            disk_write_mbps: num("WS_DISK_WRITE_MBPS", 60.0),
            disk_write_iops: num("WS_DISK_WRITE_IOPS", 2000.0),
            turnstile: Turnstile {
                site_key: std::env::var("TURNSTILE_SITE_KEY").unwrap_or_default(),
                secret: std::env::var("TURNSTILE_SECRET").unwrap_or_default(),
            },
            admin_port: num("ADMIN_PORT", 3002.0),
        }
    }
}

/// Read once from the environment, like the TS module constant.
pub static LIMITS: LazyLock<Limits> = LazyLock::new(Limits::from_env);

#[cfg(test)]
mod tests {
    #[test]
    fn defaults() {
        let l = super::Limits::from_env();
        assert_eq!(l.rates.files.per_minute, 300.0);
        assert_eq!(l.queue_stale_ms, 45_000.0);
        assert_eq!(l.admin_port, 3002.0);
    }
}

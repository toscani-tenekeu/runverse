//! Port of api/src/fuel/meter.ts: reads running projects' CPU, memory and egress counters and burns fuel.
//!
//! Every FUEL_METER_SECONDS (60 s), for each running project: its workspace container and its database sidecars.
//!  - CPU: Docker's cumulative CPU time of each container (cgroup), the difference since the last reading.
//!  - Memory reserved: each container's memory limit, for the time since the last reading.
//!  - Data sent to the internet: the project's own bridge (rvw<id>) counts in rx_bytes what its containers hand
//!    to the host to be routed out. Traffic between the project and its databases stays inside the bridge and
//!    is not charged. Plus what the project's previews send to visitors (counted by the preview proxy).
//!
//! The last counters are stored with the burn in one SQLite transaction: a restart of the API (or a crash
//! between readings) never charges anything twice. A container seen for the first time is charged from its
//! start when it started within the last two readings; otherwise only from now on.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use super::ledger::{Ledger, add_usage_in, burn_in, meter_set_in};
use super::plans::{Usage, fuel_milli};

#[derive(Debug, Clone, PartialEq)]
pub struct ContainerReading {
    pub id: String,
    pub started_at: String,
    pub cpu_ns: u64,
    pub memory_bytes: u64,
}

/// Where readings come from (Docker in production, a fake in tests).
#[async_trait::async_trait]
pub trait MeterSource: Send + Sync {
    /// Running projects.
    async fn running(&self) -> Vec<String>;
    /// The project's running containers (workspace and databases) with their counters.
    async fn containers(&self, ws: &str) -> anyhow::Result<Vec<ContainerReading>>;
    /// The bridge's rx_bytes, or None when it cannot be read.
    async fn bridge_rx(&self, ws: &str) -> Option<u64>;
}

/// `hostNet(dir)`: reads `<dir>/<bridge>/statistics/rx_bytes` (FUEL_HOST_NET_DIR, default /host/net).
pub struct HostNet {
    pub dir: PathBuf,
}

impl HostNet {
    pub fn rx_bytes(&self, bridge: &str) -> Option<u64> {
        let text = std::fs::read_to_string(self.dir.join(bridge).join("statistics").join("rx_bytes")).ok()?;
        let n = crate::config::js_number(text.trim());
        (n.is_finite() && n >= 0.0).then_some(n as u64)
    }
}

#[derive(Debug, Default)]
pub struct Tick {
    pub charged: HashMap<String, i64>,
    pub empty: HashSet<String>,
}

/// Who pays for a project (`payerOfWs`).
pub type AccountOf = Box<dyn Fn(&str) -> Option<String> + Send + Sync>;

pub struct Meter {
    pub ledger: Ledger,
    pub source: Box<dyn MeterSource>,
    pub account_of: AccountOf,
    pub interval_ms: u64,
    preview: std::sync::Mutex<HashMap<String, u64>>,
}

/// `Date.parse` of Docker's RFC 3339 times (NaN: None).
fn parse_time(s: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(s).ok().map(|d| d.timestamp_millis())
}

impl Meter {
    pub fn new(ledger: Ledger, source: Box<dyn MeterSource>, account_of: AccountOf, interval_ms: u64) -> Self {
        Meter { ledger, source, account_of, interval_ms, preview: Default::default() }
    }

    /// One metering pass: charges every running project and reports accounts whose tank is empty.
    pub async fn tick(&self, now: i64) -> anyhow::Result<Tick> {
        let mut out = Tick::default();
        let interval = self.interval_ms as f64;
        let max_gap = 5.0 * interval;
        for ws in self.source.running().await {
            let Some(account) = (self.account_of)(&ws) else { continue };
            self.ledger.ensure_account(&account, "", now)?; // an anonymous address seen for the first time gets its allowance
            let readings = self.source.containers(&ws).await.unwrap_or_default();
            let rx = self.source.bridge_rx(&ws).await;
            let mut sets: Vec<(String, String, i64)> = Vec::new();
            let mut u = Usage::default();
            for c in &readings {
                let key = format!("c:{}", c.id);
                let prev = self.ledger.meter_get(&key)?;
                let (dt, d_cpu) = match prev {
                    Some(p) if p.started == c.started_at => ((now - p.at) as f64, (c.cpu_ns as f64 - p.value as f64).max(0.0)),
                    _ => {
                        // New (or restarted) container: from its start, if that is recent; else just a baseline.
                        match parse_time(&c.started_at).map(|t| (now - t) as f64) {
                            Some(since) if since >= 0.0 && since <= 2.0 * interval => (since, c.cpu_ns as f64),
                            _ => (0.0, 0.0),
                        }
                    }
                };
                let dt = dt.max(0.0).min(max_gap);
                u.cpu_ms += d_cpu / 1e6;
                u.mem_mb_ms += (c.memory_bytes as f64 / 1_048_576.0) * dt;
                sets.push((key, c.started_at.clone(), c.cpu_ns as i64));
            }
            if let Some(rx) = rx {
                let key = format!("n:{ws}");
                // The counter starts again when the bridge is made again (or the host restarts).
                if let Some(p) = self.ledger.meter_get(&key)? {
                    let rx = rx as i64;
                    u.egress_bytes += if rx >= p.value { (rx - p.value) as f64 } else { rx as f64 };
                }
                sets.push((key, "bridge".into(), rx as i64));
            }
            u.egress_bytes += self.preview.lock().unwrap_or_else(|e| e.into_inner()).remove(&ws).unwrap_or(0) as f64;
            let milli = fuel_milli(&u);
            let burned = self.ledger.tx(|c| {
                for (key, started, value) in &sets {
                    meter_set_in(c, key, started, *value, now)?;
                }
                if milli <= 0 {
                    return Ok(None);
                }
                add_usage_in(c, &account, &ws, &u, milli, now)?;
                Ok(Some(burn_in(c, &account, milli, &format!("m:{ws}:{now}"), now)?))
            })?;
            match burned {
                Some(r) => {
                    *out.charged.entry(account.clone()).or_insert(0) += r.taken;
                    if r.short > 0 || r.left <= 0 {
                        out.empty.insert(account);
                    }
                }
                None => {
                    if self.ledger.balances(&account, now)?.total <= 0 {
                        out.empty.insert(account);
                    }
                }
            }
        }
        self.ledger.meter_purge(now - 7 * 86_400_000)?;
        Ok(out)
    }

    /// Counts bytes a preview sent (egress through the preview proxy).
    pub fn preview_bytes(&self, ws: &str, n: u64) {
        *self.preview.lock().unwrap_or_else(|e| e.into_inner()).entry(ws.to_string()).or_insert(0) += n;
    }
}

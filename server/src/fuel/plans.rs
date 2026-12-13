//! Port of api/src/fuel/plans.ts: the hosted plans, their prices and limits, and the fuel formula.
//! Everything here is decided on the server: the browser only ever sends a plan id.

use chrono::{Datelike, TimeZone, Utc};
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PlanId {
    R1,
    R2,
    R3,
}

/// Who pays for usage: a KmerHosting account (its plan) or the anonymous demo.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Tier {
    Anon,
    R1,
    R2,
    R3,
}

impl Tier {
    pub fn parse(s: &str) -> Option<Tier> {
        Some(match s {
            "anon" => Tier::Anon,
            "r1" => Tier::R1,
            "r2" => Tier::R2,
            "r3" => Tier::R3,
            _ => return None,
        })
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Tier::Anon => "anon",
            Tier::R1 => "r1",
            Tier::R2 => "r2",
            Tier::R3 => "r3",
        }
    }
    /// `isPlan`: a signed-in plan, not the anonymous demo.
    pub fn plan(self) -> Option<PlanId> {
        match self {
            Tier::Anon => None,
            Tier::R1 => Some(PlanId::R1),
            Tier::R2 => Some(PlanId::R2),
            Tier::R3 => Some(PlanId::R3),
        }
    }
}

impl From<PlanId> for Tier {
    fn from(p: PlanId) -> Tier {
        match p {
            PlanId::R1 => Tier::R1,
            PlanId::R2 => Tier::R2,
            PlanId::R3 => Tier::R3,
        }
    }
}

impl PlanId {
    pub fn parse(s: &str) -> Option<PlanId> {
        Tier::parse(s).and_then(Tier::plan)
    }
    pub fn as_str(self) -> &'static str {
        Tier::from(self).as_str()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Size {
    pub id: &'static str,
    pub cpus: u32,
    pub memory_mb: u32,
    pub label: &'static str,
}

/// Project sizes a signed-in account can pick, smallest first.
pub const SIZES: [Size; 5] = [
    Size { id: "1x1", cpus: 1, memory_mb: 1024, label: "1 vCPU, 1 GB" },
    Size { id: "1x2", cpus: 1, memory_mb: 2048, label: "1 vCPU, 2 GB" },
    Size { id: "2x4", cpus: 2, memory_mb: 4096, label: "2 vCPU, 4 GB" },
    Size { id: "4x8", cpus: 4, memory_mb: 8192, label: "4 vCPU, 8 GB" },
    Size { id: "6x12", cpus: 6, memory_mb: 12288, label: "6 vCPU, 12 GB" },
];

pub fn size_by_id(id: Option<&str>) -> Option<&'static Size> {
    SIZES.iter().find(|s| Some(s.id) == id)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Period {
    Day,
    Month,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Plan {
    pub id: Tier,
    pub name: &'static str,
    /// Monthly price in millionths of a US dollar (0: free).
    pub price_micros: u64,
    /// Fuel given each period: per UTC day (daily) or per paid month.
    pub allowance: u64,
    pub period: Period,
    pub max_cpus: u32,
    pub max_memory_mb: u32,
    pub disk_mb: u32,
    pub kept: u32,
    pub running: u32,
    pub idle_minutes: u32,
    pub db_memory_mb: u32,
    pub db_disk_mb: u32,
    pub topups: bool,
}

const ANON: Plan = Plan {
    id: Tier::Anon, name: "Anonymous demo", price_micros: 0, allowance: 20, period: Period::Day,
    // The demo keeps the install-wide limits it always had (WS_*, LIMIT_*): these are not used for it.
    max_cpus: 0, max_memory_mb: 0, disk_mb: 0, kept: 0, running: 0, idle_minutes: 0, db_memory_mb: 0, db_disk_mb: 0, topups: false,
};
const R1: Plan = Plan {
    id: Tier::R1, name: "Runverse 1", price_micros: 0, allowance: 50, period: Period::Day,
    max_cpus: 1, max_memory_mb: 1024, disk_mb: 3072, kept: 10, running: 2, idle_minutes: 30, db_memory_mb: 256, db_disk_mb: 512, topups: false,
};
const R2: Plan = Plan {
    id: Tier::R2, name: "Runverse 2", price_micros: 6_000_000, allowance: 9000, period: Period::Month,
    max_cpus: 2, max_memory_mb: 4096, disk_mb: 10240, kept: 25, running: 3, idle_minutes: 120, db_memory_mb: 512, db_disk_mb: 2048, topups: true,
};
const R3: Plan = Plan {
    id: Tier::R3, name: "Runverse 3", price_micros: 25_000_000, allowance: 45000, period: Period::Month,
    max_cpus: 6, max_memory_mb: 12288, disk_mb: 30720, kept: 100, running: 6, idle_minutes: 240, db_memory_mb: 1024, db_disk_mb: 5120, topups: true,
};

/// `PLANS[tier]`.
pub fn plan(t: impl Into<Tier>) -> &'static Plan {
    match t.into() {
        Tier::Anon => &ANON,
        Tier::R1 => &R1,
        Tier::R2 => &R2,
        Tier::R3 => &R3,
    }
}

pub fn is_paid(t: impl Into<Tier>) -> bool {
    matches!(t.into(), Tier::R2 | Tier::R3)
}

pub fn rank(t: impl Into<Tier>) -> i32 {
    match t.into() {
        Tier::Anon => -1,
        Tier::R1 => 0,
        Tier::R2 => 1,
        Tier::R3 => 2,
    }
}

/// Sizes the plan allows.
pub fn sizes_for(p: PlanId) -> Vec<&'static Size> {
    let pl = plan(p);
    SIZES.iter().filter(|s| s.cpus <= pl.max_cpus && s.memory_mb <= pl.max_memory_mb).collect()
}

/// The size a project runs at: the one picked, cut down to what the plan allows.
pub fn effective_size(p: PlanId, picked: Option<&str>) -> &'static Size {
    let allowed = sizes_for(p);
    allowed.iter().find(|s| Some(s.id) == picked).or(allowed.last()).copied().unwrap_or(&SIZES[0])
}

/// New projects start at the smallest size: it burns the least fuel.
pub const DEFAULT_SIZE: &str = SIZES[0].id;

pub const DAY_MS: i64 = 86_400_000;
/// The renewal can be paid this long before the period ends.
pub const RENEW_WINDOW_MS: i64 = 7 * DAY_MS;
/// After the period ends without payment, the plan stays this long, then becomes Runverse 1.
pub const GRACE_MS: i64 = 3 * DAY_MS;

fn utc(at: i64) -> chrono::DateTime<Utc> {
    Utc.timestamp_millis_opt(at).single().unwrap_or_default()
}

/// A paid month: same day next month (31 Jan -> 28/29 Feb), in UTC.
pub fn add_month(at: i64) -> i64 {
    let d = utc(at);
    let (y, m) = if d.month() == 12 { (d.year() + 1, 1) } else { (d.year(), d.month() + 1) };
    let (ny, nm) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
    let last = (Utc.with_ymd_and_hms(ny, nm, 1, 0, 0, 0).unwrap() - chrono::Duration::days(1)).day();
    let day = d.day().min(last);
    let base = Utc.with_ymd_and_hms(y, m, day, d.hour_(), d.minute_(), d.second_()).unwrap();
    base.timestamp_millis() + (at.rem_euclid(1000))
}

trait Hms {
    fn hour_(&self) -> u32;
    fn minute_(&self) -> u32;
    fn second_(&self) -> u32;
}
impl Hms for chrono::DateTime<Utc> {
    fn hour_(&self) -> u32 {
        chrono::Timelike::hour(self)
    }
    fn minute_(&self) -> u32 {
        chrono::Timelike::minute(self)
    }
    fn second_(&self) -> u32 {
        chrono::Timelike::second(self)
    }
}

/// `YYYY-MM-DD` of a time, in UTC.
pub fn utc_day(at: i64) -> String {
    utc(at).format("%Y-%m-%d").to_string()
}

pub fn next_utc_midnight(at: i64) -> i64 {
    let d = utc(at).date_naive() + chrono::Duration::days(1);
    d.and_hms_opt(0, 0, 0).unwrap().and_utc().timestamp_millis()
}

/// Usage in a period, as metered.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Usage {
    pub cpu_ms: f64,
    pub mem_mb_ms: f64,
    pub egress_bytes: f64,
}

/// Fuel = vCPU-minutes used + 20 x GB-hours of memory reserved + 50 x GB sent to the internet. In milli-fuel.
pub fn fuel_milli(u: &Usage) -> i64 {
    let vcpu_minutes = u.cpu_ms / 60_000.0;
    let gb_hours = u.mem_mb_ms / 1024.0 / 3_600_000.0;
    let gb = u.egress_bytes / 1e9;
    crate::config::js_round((vcpu_minutes + 20.0 * gb_hours + 50.0 * gb) * 1000.0) as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn months() {
        let jan31 = Utc.with_ymd_and_hms(2024, 1, 31, 10, 0, 0).unwrap().timestamp_millis();
        let feb29 = Utc.with_ymd_and_hms(2024, 2, 29, 10, 0, 0).unwrap().timestamp_millis();
        assert_eq!(add_month(jan31), feb29);
        let dec15 = Utc.with_ymd_and_hms(2024, 12, 15, 0, 0, 0).unwrap().timestamp_millis() + 5;
        assert_eq!(add_month(dec15), Utc.with_ymd_and_hms(2025, 1, 15, 0, 0, 0).unwrap().timestamp_millis() + 5);
        assert_eq!(utc_day(jan31), "2024-01-31");
        assert_eq!(next_utc_midnight(jan31), Utc.with_ymd_and_hms(2024, 2, 1, 0, 0, 0).unwrap().timestamp_millis());
    }

    #[test]
    fn sizes() {
        assert_eq!(sizes_for(PlanId::R1).len(), 1);
        assert_eq!(effective_size(PlanId::R1, Some("6x12")).id, "1x1");
        assert_eq!(effective_size(PlanId::R3, Some("2x4")).id, "2x4");
        assert_eq!(effective_size(PlanId::R2, None).id, "2x4");
        assert_eq!(fuel_milli(&Usage { cpu_ms: 60_000.0, mem_mb_ms: 0.0, egress_bytes: 0.0 }), 1000);
    }
}

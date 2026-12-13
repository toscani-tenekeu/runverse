//! Sustained full CPU (crypto mining, a runaway loop) and disk throttling (port of `api/src/limits/abuse.ts`).
//!
//! Every ABUSE_CPU_SAMPLE_SECONDS the CPU time of each running workspace is read from Docker. A workspace that
//! uses at least ABUSE_CPU_HOT (90 %) of its CPU quota without a break for ABUSE_CPU_MINUTES (10) is throttled
//! to ABUSE_THROTTLE_CPUS (0.25). If it still uses all of the smaller quota ABUSE_CPU_STOP_MINUTES later, it is
//! stopped and flagged: it can't start again for ABUSE_FLAG_COOLDOWN_MINUTES, and ABUSE_FLAGS_TO_BAN flags from
//! one visitor within a day ban them for ABUSE_BAN_HOURS. A start puts the normal quota back.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{Value, json};

use super::config::LIMITS;
use super::store::{add_ban, add_flag, flag_count_since, last_flag_of};
use crate::config::{js_fmt, js_number, js_round, now_ms};
use crate::state::AppState;
use crate::workspace::config::{WS, container_name};
use crate::workspace::docker::DEFAULT_TIMEOUT;
use crate::workspace::runtime;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Sample {
    pub cpu_ns: f64,
    pub at: i64,
    /// CPUs used since the previous sample.
    pub cpu: f64,
    pub mem_mb: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Heat {
    pub hot_since: Option<i64>,
    pub throttled_at: Option<i64>,
}

/// Held in `limits::State::abuse`.
#[derive(Default)]
pub struct AbuseState {
    pub samples: Mutex<HashMap<String, Sample>>,
    pub heat: Mutex<HashMap<String, Heat>>,
    /// The block device behind /ws, once found (None inside: not found).
    pub device: Mutex<Option<Option<String>>>,
}

pub fn usage_of(app: &AppState, id: &str) -> Option<Sample> {
    app.limits.abuse.samples.lock().unwrap_or_else(|e| e.into_inner()).get(id).copied()
}

pub fn heat_of(app: &AppState, id: &str) -> Option<Heat> {
    app.limits.abuse.heat.lock().unwrap_or_else(|e| e.into_inner()).get(id).copied()
}

/// What a sample calls for.
#[derive(Debug, Clone, PartialEq)]
pub enum Verdict {
    Fine,
    /// Hot for this long (ms): throttle it.
    Throttle { hot_for: i64 },
    /// Still hot after the throttle: stop and flag it, with this reason.
    Stop { reason: String },
}

/// One reading of a workspace (`cpu_ns` total CPU time, `mem_mb`) at `now`, against its normal CPU quota.
/// Updates the heat and gives the new sample and what to do.
pub fn assess(prev: Option<Sample>, h: &mut Heat, cpu_ns: f64, mem_mb: f64, now: i64, normal_cpus: f64) -> (Sample, Verdict) {
    let cpu = match prev {
        Some(p) if now > p.at => (cpu_ns - p.cpu_ns) / 1e6 / (now - p.at) as f64,
        _ => 0.0,
    };
    let sample = Sample { cpu_ns, at: now, cpu, mem_mb };
    let Some(prev) = prev else { return (sample, Verdict::Fine) };
    let quota = if h.throttled_at.is_some() { LIMITS.throttle_cpus } else { normal_cpus };
    if cpu < quota * LIMITS.cpu_hot {
        h.hot_since = None;
        return (sample, Verdict::Fine);
    }
    let hot_since = *h.hot_since.get_or_insert(prev.at);
    let hot_for = now - hot_since;
    match h.throttled_at {
        None if hot_for as f64 >= LIMITS.cpu_throttle_after_ms => {
            h.throttled_at = Some(now);
            h.hot_since = None;
            (sample, Verdict::Throttle { hot_for })
        }
        Some(t) if hot_for as f64 >= LIMITS.cpu_stop_after_ms => {
            let minutes = js_round((now - t) as f64 / 60_000.0) + js_round(LIMITS.cpu_throttle_after_ms / 60_000.0);
            (sample, Verdict::Stop { reason: format!("sustained full CPU ({} min)", js_fmt(minutes)) })
        }
        _ => (sample, Verdict::Fine),
    }
}

/// CPU time (ns) and memory without the page cache (MiB) of a stats reply.
fn parse_stats(d: &Value) -> (f64, f64) {
    let num = |p: &str| d.pointer(p).and_then(Value::as_f64).unwrap_or(0.0);
    let mem = num("/memory_stats/usage") - num("/memory_stats/stats/inactive_file");
    (num("/cpu_stats/cpu_usage/total_usage"), js_round(mem / 1_048_576.0))
}

async fn read(app: &AppState, id: &str) -> Option<(f64, f64)> {
    let path = format!("/containers/{}/stats?stream=false&one-shot=true", container_name(id));
    let r = app.workspace.docker.docker("GET", &path, None, Duration::from_secs(10)).await.ok()?;
    (r.status == 200).then(|| parse_stats(&r.data))
}

/// A whole number as an integer for Docker (Go rejects `2000.0` for an int field), else as is.
fn int(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9e15 { json!(n as i64) } else { json!(n) }
}

async fn set_cpus(app: &AppState, id: &str, cpus: f64) -> anyhow::Result<()> {
    let body = json!({ "NanoCpus": int(js_round(cpus * 1e9)) });
    app.workspace.docker.docker("POST", &format!("/containers/{}/update", container_name(id)), Some(&body), DEFAULT_TIMEOUT).await?;
    Ok(())
}

/// Every ABUSE_CPU_SAMPLE_SECONDS: reads the CPU time of each running workspace; throttles, then stops and flags.
pub async fn sample(app: &AppState) -> anyhow::Result<()> {
    let ids = super::slots::running_now(app, true).await?;
    {
        let mut samples = app.limits.abuse.samples.lock().unwrap_or_else(|e| e.into_inner());
        let mut heat = app.limits.abuse.heat.lock().unwrap_or_else(|e| e.into_inner());
        samples.retain(|id, _| {
            let keep = ids.contains(id);
            if !keep {
                heat.remove(id);
            }
            keep
        });
    }
    let now = now_ms();
    futures::future::join_all(ids.iter().map(|id| sample_one(app, id, now))).await;
    Ok(())
}

async fn sample_one(app: &AppState, id: &str, now: i64) {
    let Some((cpu_ns, mem_mb)) = read(app, id).await else { return };
    let normal = runtime::spec_of(app, id).cpus;
    let verdict = {
        let mut samples = app.limits.abuse.samples.lock().unwrap_or_else(|e| e.into_inner());
        let mut heat = app.limits.abuse.heat.lock().unwrap_or_else(|e| e.into_inner());
        let h = heat.entry(id.to_string()).or_default();
        let (s, verdict) = assess(samples.get(id).copied(), h, cpu_ns, mem_mb, now, normal);
        samples.insert(id.to_string(), s);
        verdict
    };
    match verdict {
        Verdict::Fine => {}
        Verdict::Throttle { hot_for } => {
            tracing::info!(
                "workspace {id}: full CPU for {} min, throttled to {} CPU",
                js_fmt(js_round(hot_for as f64 / 60_000.0)),
                js_fmt(LIMITS.throttle_cpus)
            );
            if let Err(e) = set_cpus(app, id, LIMITS.throttle_cpus).await {
                tracing::error!("{e:#}");
            }
        }
        Verdict::Stop { reason } => {
            tracing::info!("workspace {id}: still full CPU after throttling, stopping and flagging");
            if let Err(e) = flag(app, id, &reason).await {
                tracing::error!("{e:#}");
            }
            if let Err(e) = runtime::stop(app, id).await {
                tracing::error!("{e}");
            }
        }
    }
}

/// Flags a workspace (and bans its visitor after repeated flags).
pub async fn flag(app: &AppState, id: &str, reason: &str) -> anyhow::Result<()> {
    let Some(owner) = add_flag(app, id, reason)? else { return Ok(()) };
    let n = flag_count_since(app, &owner.ip_key, owner.browser.as_deref(), now_ms() - 86_400_000)?;
    if n as f64 >= LIMITS.flags_to_ban {
        let hours = Some(LIMITS.auto_ban_hours);
        add_ban(app, "ip", &owner.ip_key, &format!("auto: {n} abuse flags in 24 h ({reason})"), hours)?;
        if let Some(b) = &owner.browser {
            add_ban(app, "browser", b, &format!("auto: {n} abuse flags in 24 h"), hours)?;
        }
        tracing::info!("banned {} for {} h after {n} flags", owner.ip_key, js_fmt(LIMITS.auto_ban_hours));
    }
    Ok(())
}

/// A flagged workspace waits out its cooldown before it can start again: the message to show, or None.
pub fn cooldown(app: &AppState, id: &str) -> Option<String> {
    let f = last_flag_of(app, id)?;
    let left = f.created_at as f64 + LIMITS.flag_cooldown_ms - now_ms() as f64;
    if left <= 0.0 {
        return None;
    }
    Some(format!(
        "This workspace was stopped for using all of its CPU for a long time ({}). It can start again in {} min.",
        f.reason,
        (left / 60_000.0).ceil()
    ))
}

/// The loop device behind `root` in a /proc/self/mountinfo (the XFS image from workspaces-host.sh); the
/// last matching mount wins.
pub fn device_in_mountinfo(info: &str, root: &str) -> Option<String> {
    let mut device = None;
    for line in info.split('\n') {
        let f: Vec<&str> = line.split(' ').collect();
        if f.get(4) != Some(&root) {
            continue;
        }
        let mut mm = f.get(2).copied().unwrap_or("").split(':').map(js_number);
        let (major, minor) = (mm.next().unwrap_or(f64::NAN), mm.next().unwrap_or(f64::NAN));
        if major == 7.0 {
            device = Some(format!("/dev/loop{}", js_fmt(minor)));
        }
    }
    device
}

/// The block device behind the workspace storage (/ws): WS_DISK_DEVICE, or a loop device found in mountinfo.
async fn ws_device(app: &AppState) -> Option<String> {
    if let Some(d) = app.limits.abuse.device.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        return d;
    }
    let found = match std::env::var("WS_DISK_DEVICE") {
        Ok(d) if !d.is_empty() => Some(d),
        _ => {
            let info = tokio::fs::read_to_string("/proc/self/mountinfo").await.unwrap_or_default();
            device_in_mountinfo(&info, &WS.root)
        }
    };
    *app.limits.abuse.device.lock().unwrap_or_else(|e| e.into_inner()) = Some(found.clone());
    found
}

/// The body of the container update after a start.
pub fn start_update(cpus: f64, device: Option<&str>) -> Value {
    let mut body = json!({ "NanoCpus": int(js_round(cpus * 1e9)) });
    if let Some(dev) = device {
        if LIMITS.disk_write_mbps > 0.0 {
            body["BlkioDeviceWriteBps"] = json!([{ "Path": dev, "Rate": int(js_round(LIMITS.disk_write_mbps * 1_048_576.0)) }]);
        }
        if LIMITS.disk_write_iops > 0.0 {
            body["BlkioDeviceWriteIOps"] = json!([{ "Path": dev, "Rate": int(LIMITS.disk_write_iops) }]);
        }
    }
    body
}

/// After each start (`hooks.afterStart`): the normal CPU quota (undoes a throttle) and the disk write caps.
pub async fn after_start(app: &AppState, id: &str) -> anyhow::Result<()> {
    app.limits.abuse.heat.lock().unwrap_or_else(|e| e.into_inner()).remove(id);
    app.limits.abuse.samples.lock().unwrap_or_else(|e| e.into_inner()).remove(id);
    let dev = ws_device(app).await;
    let body = start_update(runtime::spec_of(app, id).cpus, dev.as_deref());
    app.workspace.docker.docker("POST", &format!("/containers/{}/update", container_name(id)), Some(&body), DEFAULT_TIMEOUT).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: i64 = 60_000;

    /// Feeds readings every `step` ms at `cpus` CPUs; returns the verdicts.
    fn run(h: &mut Heat, prev: &mut Option<Sample>, from: i64, to: i64, step: i64, cpus: f64) -> Vec<(i64, Verdict)> {
        let mut out = vec![];
        let mut t = from;
        while t <= to {
            let ns = prev.map_or(0.0, |p| p.cpu_ns + cpus * 1e6 * (t - p.at) as f64);
            let (s, v) = assess(*prev, h, ns, 100.0, t, 1.0);
            *prev = Some(s);
            if v != Verdict::Fine {
                out.push((t, v));
            }
            t += step;
        }
        out
    }

    #[test]
    fn first_sample_is_fine_and_measures_nothing() {
        let mut h = Heat::default();
        let (s, v) = assess(None, &mut h, 5e9, 12.0, 1000, 1.0);
        assert_eq!(v, Verdict::Fine);
        assert_eq!(s, Sample { cpu_ns: 5e9, at: 1000, cpu: 0.0, mem_mb: 12.0 });
        let (s, _) = assess(Some(s), &mut h, 5e9 + 0.5e9, 12.0, 2000, 1.0);
        assert!((s.cpu - 0.5).abs() < 1e-9);
    }

    #[test]
    fn hot_then_throttled_then_stopped() {
        let step = 20_000;
        let mut h = Heat::default();
        let mut prev = None;
        let throttle = LIMITS.cpu_throttle_after_ms as i64;
        let stop = LIMITS.cpu_stop_after_ms as i64;
        // Full CPU: throttled once hot for the throttle time (counted from the first hot sample's start).
        let v = run(&mut h, &mut prev, 0, throttle + step, step, 1.0);
        assert_eq!(v, vec![(throttle, Verdict::Throttle { hot_for: throttle })]);
        assert_eq!(h.throttled_at, Some(throttle));
        assert_eq!(h.hot_since, None);
        // Then it uses all of the small quota: stopped after the stop time.
        let v = run(&mut h, &mut prev, throttle + 2 * step, throttle + stop + 2 * step, step, LIMITS.throttle_cpus);
        let (at, verdict) = v.first().cloned().unwrap();
        assert_eq!(at, throttle + stop);
        let minutes = (at - throttle) / MIN + throttle / MIN;
        assert_eq!(verdict, Verdict::Stop { reason: format!("sustained full CPU ({minutes} min)") });
    }

    #[test]
    fn a_break_resets_the_heat() {
        let step = 20_000;
        let mut h = Heat::default();
        let mut prev = None;
        let half = LIMITS.cpu_throttle_after_ms as i64 / 2;
        assert!(run(&mut h, &mut prev, 0, half, step, 1.0).is_empty());
        assert!(h.hot_since.is_some());
        // One cool sample (a build step finished).
        assert!(run(&mut h, &mut prev, half + step, half + step, step, 0.1).is_empty());
        assert_eq!(h.hot_since, None);
        // Hot again: the clock starts over.
        let again = half + 2 * step;
        let v = run(&mut h, &mut prev, again, again + LIMITS.cpu_throttle_after_ms as i64, step, 1.0);
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].0, half + step + LIMITS.cpu_throttle_after_ms as i64);
    }

    #[test]
    fn below_the_hot_share_is_fine() {
        let mut h = Heat::default();
        let mut prev = None;
        let v = run(&mut h, &mut prev, 0, 3 * LIMITS.cpu_throttle_after_ms as i64, 20_000, LIMITS.cpu_hot - 0.05);
        assert!(v.is_empty());
        assert_eq!(h, Heat::default());
    }

    #[test]
    fn stats_parse() {
        let d = json!({ "cpu_stats": { "cpu_usage": { "total_usage": 123456789 } }, "memory_stats": { "usage": 300 * 1048576, "stats": { "inactive_file": 100 * 1048576 } } });
        assert_eq!(parse_stats(&d), (123456789.0, 200.0));
        assert_eq!(parse_stats(&json!({})), (0.0, 0.0));
    }

    #[test]
    fn mountinfo_loop_device() {
        let info = "22 1 8:1 / / rw - ext4 /dev/sda1 rw\n36 22 7:3 / /ws rw,noatime - xfs /dev/loop3 rw,prjquota\n";
        assert_eq!(device_in_mountinfo(info, "/ws").as_deref(), Some("/dev/loop3"));
        assert_eq!(device_in_mountinfo(info, "/other"), None);
        assert_eq!(device_in_mountinfo("36 22 8:3 / /ws rw - xfs /dev/sdb rw\n", "/ws"), None);
    }

    #[test]
    fn update_body() {
        let b = start_update(1.5, None);
        assert_eq!(serde_json::to_string(&b).unwrap(), r#"{"NanoCpus":1500000000}"#);
        let b = start_update(1.0, Some("/dev/loop3"));
        if LIMITS.disk_write_mbps > 0.0 {
            assert_eq!(b["BlkioDeviceWriteBps"][0]["Rate"], json!((LIMITS.disk_write_mbps * 1048576.0).round() as i64));
            assert_eq!(b["BlkioDeviceWriteBps"][0]["Path"], "/dev/loop3");
        }
        if LIMITS.disk_write_iops > 0.0 {
            assert_eq!(b["BlkioDeviceWriteIOps"][0]["Rate"], json!(LIMITS.disk_write_iops as i64));
        }
    }

    fn app() -> AppState {
        let dir = std::env::temp_dir().join(format!("rv-abuse-{}", crate::util::random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        AppState::new(crate::config::Config::for_tests(dir)).unwrap()
    }

    #[tokio::test]
    async fn flags_cooldown_and_auto_ban() {
        let app = app();
        let v = super::super::identity::Visitor { ip: "203.0.113.7".into(), key: "203.0.113.7".into(), browser: Some("br1".into()) };
        super::super::store::record_owner(&app, "aaaaaaaa", &v).unwrap();
        super::super::store::record_owner(&app, "bbbbbbbb", &v).unwrap();
        assert!(cooldown(&app, "aaaaaaaa").is_none());
        flag(&app, "aaaaaaaa", "sustained full CPU (20 min)").await.unwrap();
        let c = cooldown(&app, "aaaaaaaa").unwrap();
        assert_eq!(
            c,
            format!(
                "This workspace was stopped for using all of its CPU for a long time (sustained full CPU (20 min)). It can start again in {} min.",
                (LIMITS.flag_cooldown_ms / 60_000.0).ceil()
            )
        );
        if LIMITS.flags_to_ban == 2.0 {
            assert!(super::super::store::ban_for(&app, &v).is_none());
            flag(&app, "bbbbbbbb", "again").await.unwrap();
            let bans = super::super::store::list_bans(&app).unwrap();
            assert_eq!(bans.len(), 2);
            assert_eq!((bans[0].kind.as_str(), bans[0].reason.as_str()), ("ip", "auto: 2 abuse flags in 24 h (again)"));
            assert_eq!((bans[1].kind.as_str(), bans[1].value.as_str()), ("browser", "br1"));
        }
        // A workspace without an owner record is flagged but counts for nobody.
        flag(&app, "cccccccc", "x").await.unwrap();
        assert!(cooldown(&app, "cccccccc").is_some());
    }
}

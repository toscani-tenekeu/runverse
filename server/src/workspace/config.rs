//! Project workspaces: one sandboxed container per workspace (port of `api/src/workspace/config.ts`).

use std::sync::LazyLock;

use regex::Regex;

use crate::config::env_num_or as num;

#[derive(Debug, Clone, PartialEq)]
pub struct WsConfig {
    /// `WORKSPACES` (false).
    pub enabled: bool,
    /// Workspace storage as the API sees it (a bind mount of host_root). `WS_ROOT` (/ws).
    pub root: String,
    /// The same folder on the Docker host: an XFS file system mounted with prjquota. `WS_HOST_ROOT`.
    pub host_root: String,
    pub image: String,
    pub helper_image: String,
    /// `WS_RUNTIME` (runsc, gVisor).
    pub runtime: String,
    /// Several installs can share one Docker host: each names and labels its own containers. `WS_INSTANCE`.
    pub instance: String,
    pub memory_mb: f64,
    pub cpus: f64,
    pub disk_mb: f64,
    pub inodes: f64,
    pub processes: f64,
    pub tmp_mb: f64,
    pub max_running: f64,
    pub idle_ms: f64,
    pub creates_per_hour: f64,
    /// Where a dev server is shown: {id} and {port} are filled in. `WS_PREVIEW_URL`.
    pub preview_url: String,
    /// Runverse's own origin (trimmed, no trailing slash). `WS_APP_ORIGIN`.
    pub app_origin: String,
    pub preview_port: f64,
    /// The API's own container (`WS_API_CONTAINER`, default the host name).
    pub api_container: String,
    pub dns: Vec<String>,
}

fn env(name: &str, d: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| d.to_string())
}

/// `os.hostname()`.
pub fn hostname() -> String {
    let mut buf = [0u8; 256];
    // SAFETY: the buffer is valid for its length; gethostname writes a NUL-terminated name into it.
    let rc = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) };
    if rc != 0 {
        return String::new();
    }
    let end = buf.iter().position(|b| *b == 0).unwrap_or(buf.len());
    String::from_utf8_lossy(&buf[..end]).into_owned()
}

impl WsConfig {
    pub fn from_env() -> Self {
        WsConfig {
            enabled: ["true", "1", "on", "yes"].contains(&env("WORKSPACES", "false").to_lowercase().as_str()),
            root: env("WS_ROOT", "/ws"),
            host_root: env("WS_HOST_ROOT", "/var/lib/runverse-ws"),
            image: env("WS_IMAGE", "runverse-workspace:latest"),
            helper_image: env("WS_HELPER_IMAGE", "runverse-ws-helper:latest"),
            runtime: env("WS_RUNTIME", "runsc"),
            instance: env("WS_INSTANCE", "runverse"),
            memory_mb: num("WS_MEMORY_MB", 2048.0),
            cpus: num("WS_CPUS", 1.0),
            disk_mb: num("WS_DISK_MB", 3072.0),
            inodes: num("WS_INODES", 400_000.0),
            processes: num("WS_PROCESSES", 512.0),
            tmp_mb: num("WS_TMP_MB", 512.0),
            max_running: num("WS_MAX_RUNNING", 12.0),
            idle_ms: num("WS_IDLE_MINUTES", 30.0) * 60_000.0,
            creates_per_hour: num("WS_CREATES_PER_HOUR", 10.0),
            preview_url: env("WS_PREVIEW_URL", "https://rv-{id}-{port}.host77.kmerhosting.com"),
            app_origin: env("WS_APP_ORIGIN", "").trim().trim_end_matches('/').to_string(),
            preview_port: num("WS_PREVIEW_LISTEN_PORT", 3001.0),
            api_container: std::env::var("WS_API_CONTAINER").unwrap_or_else(|_| hostname()),
            dns: env("WS_DNS", "1.1.1.1,8.8.8.8").split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect(),
        }
    }
}

/// Read once from the environment, like the TS module constant.
pub static WS: LazyLock<WsConfig> = LazyLock::new(WsConfig::from_env);

pub fn container_name(id: &str) -> String {
    format!("{}-ws-{id}", WS.instance)
}

/// Is this Docker object (by its labels) one of this install's? Objects without the label belong to the
/// default install, "runverse".
pub fn owned(labels: Option<&serde_json::Map<String, serde_json::Value>>) -> bool {
    match labels.and_then(|l| l.get("runverse.ws.instance")).and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        Some(instance) => instance == WS.instance,
        None => WS.instance == "runverse",
    }
}

/// Database sidecars join this network.
pub fn network_name(id: &str) -> String {
    format!("rvw-{id}")
}

/// Linux limit: 15 characters; the firewall matches "rvw*".
pub fn bridge_name(id: &str) -> String {
    format!("rvw{id}")
}

/// A workspace's /28 out of 10.192.0.0/10: .1 gateway, .2 the workspace, .3 the API, .10-.13 sidecars.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Subnet {
    base: u32,
    pub cidr: String,
    pub gateway: String,
    pub workspace: String,
    pub api: String,
}

impl Subnet {
    /// The address `.n` of the subnet.
    pub fn ip(&self, n: u32) -> String {
        std::net::Ipv4Addr::from(self.base.wrapping_add(n)).to_string()
    }
}

pub fn subnet(net: u32) -> Subnet {
    let base = (10u32 << 24) + (192 << 16) + net * 16;
    let ip = |n: u32| std::net::Ipv4Addr::from(base.wrapping_add(n)).to_string();
    Subnet { base, cidr: format!("{}/28", ip(0)), gateway: ip(1), workspace: ip(2), api: ip(3) }
}

pub const NET_COUNT: u32 = 1 << 18;

/// Last byte of each database sidecar's address in the workspace's subnet.
pub fn service_offset(engine: &str) -> Option<u32> {
    match engine {
        "mariadb" | "mysql" => Some(10),
        "postgres" => Some(11),
        "mongo" => Some(12),
        "redis" => Some(13),
        _ => None,
    }
}

/// Engines with a fixed address, as in `SERVICES`.
pub const SERVICES: &[(&str, u32)] = &[("mariadb", 10), ("mysql", 10), ("postgres", 11), ("mongo", 12), ("redis", 13)];

pub fn preview_url(id: &str, port: u16) -> String {
    WS.preview_url.replacen("{id}", id, 1).replacen("{port}", &port.to_string(), 1)
}

fn sample_url() -> Option<url::Url> {
    url::Url::parse(&WS.preview_url.replacen("{id}", "xidx", 1).replacen("{port}", "1234", 1)).ok()
}

static PREVIEW_HOST: LazyLock<Option<Regex>> = LazyLock::new(|| {
    let host = sample_url()?.host_str()?.to_string();
    let esc = regex::escape(&host).replacen("xidx", "([a-z0-9]{8})", 1).replacen("1234", r"(\d{2,5})", 1);
    Regex::new(&format!("(?i)^{esc}$")).ok()
});

/// Matches a preview host name: the workspace and port it points to.
pub fn parse_preview_host(host: Option<&str>) -> Option<(String, u16)> {
    static PORT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r":\d+$").unwrap());
    let host = host.filter(|h| !h.is_empty())?;
    let re = PREVIEW_HOST.as_ref()?;
    let bare = PORT.replace(host, "");
    let m = re.captures(&bare)?;
    let port: u32 = m[2].parse().ok()?;
    (1..=65535).contains(&port).then(|| (m[1].to_lowercase(), port as u16))
}

/// Origins the preview is served from, for frameworks that check them (Django's CSRF_TRUSTED_ORIGINS).
pub fn preview_origins() -> String {
    let Some(u) = sample_url() else { return String::new() };
    let host = match u.port() {
        Some(p) => format!("{}:{p}", u.host_str().unwrap_or("")),
        None => u.host_str().unwrap_or("").to_string(),
    };
    let rest: Vec<&str> = host.split('.').skip(1).collect();
    format!("{}://*.{}", u.scheme(), rest.join("."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subnets() {
        let s = subnet(1);
        assert_eq!(s.cidr, "10.192.0.16/28");
        assert_eq!(s.workspace, "10.192.0.18");
        assert_eq!(s.ip(10), "10.192.0.26");
    }

    #[test]
    fn preview_hosts() {
        if std::env::var("WS_PREVIEW_URL").is_ok() {
            return;
        }
        assert_eq!(parse_preview_host(Some("rv-abcdefgh-5173.host77.kmerhosting.com:443")), Some(("abcdefgh".into(), 5173)));
        assert_eq!(parse_preview_host(Some("RV-ABCDEFGH-80.host77.kmerhosting.com")), Some(("abcdefgh".into(), 80)));
        assert_eq!(parse_preview_host(Some("rv-abcdefgh-5.host77.kmerhosting.com")), None);
        assert_eq!(preview_url("abcdefgh", 3000), "https://rv-abcdefgh-3000.host77.kmerhosting.com");
        assert_eq!(preview_origins(), "https://*.host77.kmerhosting.com");
    }
}

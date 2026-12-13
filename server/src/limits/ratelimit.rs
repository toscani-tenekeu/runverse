//! Request rates per visitor and route class (port of `api/src/limits/ratelimit.ts`): a token bucket each
//! (rate per minute, burst), in memory; Piston runs in flight; projects being created at once.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::http::Method;
use tokio::sync::oneshot;

use super::config::{LIMITS, Rate};
use crate::config::now_ms;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteClass {
    Create,
    Start,
    Run,
    Files,
    Db,
    Other,
}

impl RouteClass {
    pub fn as_str(self) -> &'static str {
        match self {
            RouteClass::Create => "create",
            RouteClass::Start => "start",
            RouteClass::Run => "run",
            RouteClass::Files => "files",
            RouteClass::Db => "db",
            RouteClass::Other => "other",
        }
    }
    pub fn rate(self) -> Rate {
        let r = &LIMITS.rates;
        match self {
            RouteClass::Create => r.create,
            RouteClass::Start => r.start,
            RouteClass::Run => r.run,
            RouteClass::Files => r.files,
            RouteClass::Db => r.db,
            RouteClass::Other => r.other,
        }
    }
}

/// `/api/workspaces/<seg>/<last>` with any non-empty `seg` (no slash).
fn ws_sub(path: &str) -> Option<&str> {
    let rest = path.strip_prefix("/api/workspaces/")?;
    let (seg, last) = rest.split_once('/')?;
    (!seg.is_empty() && !last.contains('/')).then_some(last)
}

/// Which class a request belongs to (`path` without the query), or None for routes not limited here.
pub fn classify(method: &Method, path: &str) -> Option<RouteClass> {
    if !path.starts_with("/api/") || path == "/api/health" || path == "/api/version" {
        return None;
    }
    let post = method == Method::POST;
    let sub = ws_sub(path);
    if post && (path == "/api/workspaces" || sub == Some("fork") || path == "/api/snippets") {
        return Some(RouteClass::Create);
    }
    if post && matches!(sub, Some("start" | "stop" | "restart")) {
        return Some(RouteClass::Start);
    }
    if post && (path == "/api/run" || path == "/api/terminal") {
        return Some(RouteClass::Run);
    }
    if matches!(sub, Some("tree" | "file" | "fs" | "zip")) {
        return Some(RouteClass::Files);
    }
    if path.starts_with("/api/ws/") {
        return Some(RouteClass::Db);
    }
    Some(RouteClass::Other)
}

/// Token buckets by `<class>|<key>`.
#[derive(Default)]
pub struct Buckets {
    map: Mutex<HashMap<(RouteClass, String), (f64, i64)>>,
}

impl Buckets {
    /// Takes one token. Returns 0 when allowed, otherwise the seconds to wait.
    pub fn take(&self, key: &str, cls: RouteClass, now: i64) -> u64 {
        let Rate { per_minute, burst } = cls.rate();
        if per_minute <= 0.0 {
            return 0;
        }
        let rate = per_minute / 60_000.0;
        let mut map = self.map.lock().unwrap_or_else(|e| e.into_inner());
        let b = map.entry((cls, key.to_string())).or_insert((burst, now));
        b.0 = burst.min(b.0 + (now - b.1) as f64 * rate);
        b.1 = now;
        if b.0 >= 1.0 {
            b.0 -= 1.0;
            return 0;
        }
        ((1.0 - b.0) / rate / 1000.0).ceil().max(1.0) as u64
    }

    /// Full buckets carry no information: dropped every minute so the map stays small.
    pub fn sweep(&self, now: i64) {
        let mut map = self.map.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|(cls, _), b| {
            let Rate { per_minute, burst } = cls.rate();
            b.0 + (now - b.1) as f64 * (per_minute / 60_000.0) < burst
        });
    }
}

#[derive(Default)]
struct RunCount {
    by_key: HashMap<String, f64>,
    total: f64,
}

/// Snippet runs and one-shot terminal commands in flight, per visitor and in total.
#[derive(Default, Clone)]
pub struct Runs {
    inner: Arc<Mutex<RunCount>>,
}

/// Holds a run's place; dropping it releases the place (when the response ends or the client goes away).
pub struct RunGuard {
    inner: Arc<Mutex<RunCount>>,
    key: String,
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        let mut c = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        c.total -= 1.0;
        let n = c.by_key.get(&self.key).copied().unwrap_or(1.0) - 1.0;
        if n <= 0.0 {
            c.by_key.remove(&self.key);
        } else {
            c.by_key.insert(self.key.clone(), n);
        }
    }
}

impl Runs {
    /// Reserves a run for this visitor, or the message saying why not.
    pub fn acquire(&self, key: &str) -> Result<RunGuard, String> {
        let mut c = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mine = c.by_key.get(key).copied().unwrap_or(0.0);
        if mine >= LIMITS.runs_in_flight_per_visitor {
            return Err(format!("You already have {} runs going. Wait for them to finish.", crate::config::js_fmt(mine)));
        }
        if c.total >= LIMITS.runs_in_flight_total {
            return Err("The code runner is very busy right now. Try again in a few seconds.".into());
        }
        c.by_key.insert(key.to_string(), mine + 1.0);
        c.total += 1.0;
        Ok(RunGuard { inner: self.inner.clone(), key: key.to_string() })
    }

    pub fn in_flight(&self) -> f64 {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).total
    }
}

#[derive(Default)]
struct CreateCount {
    creating: f64,
    next_id: u64,
    waiters: VecDeque<(u64, oneshot::Sender<()>)>,
}

/// Projects being created at once: the rest wait (up to a minute) instead of overloading the disk.
#[derive(Default, Clone)]
pub struct Creates {
    inner: Arc<Mutex<CreateCount>>,
}

/// Holds a create's place; dropping it lets the next waiter go.
pub struct CreateGuard {
    inner: Arc<Mutex<CreateCount>>,
}

impl Drop for CreateGuard {
    fn drop(&mut self) {
        let mut c = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        c.creating -= 1.0;
        while let Some((_, tx)) = c.waiters.pop_front() {
            c.creating += 1.0;
            if tx.send(()).is_ok() {
                break;
            }
            c.creating -= 1.0;
        }
    }
}

impl Creates {
    /// A guard once a create may go ahead, or None after waiting `max_wait`.
    pub async fn acquire(&self, max_wait: Duration) -> Option<CreateGuard> {
        let (id, rx) = {
            let mut c = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if c.creating < LIMITS.creates_in_flight {
                c.creating += 1.0;
                return Some(CreateGuard { inner: self.inner.clone() });
            }
            let (tx, rx) = oneshot::channel();
            c.next_id += 1;
            let id = c.next_id;
            c.waiters.push_back((id, tx));
            (id, rx)
        };
        let mut rx = rx;
        match tokio::time::timeout(max_wait, &mut rx).await {
            Ok(Ok(())) => Some(CreateGuard { inner: self.inner.clone() }),
            _ => {
                let mut c = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                c.waiters.retain(|(w, _)| *w != id);
                drop(c);
                // Granted just as the wait ended: take it.
                rx.try_recv().ok().map(|_| CreateGuard { inner: self.inner.clone() })
            }
        }
    }
}

/// The group's rate state, held in `limits::State`.
#[derive(Default)]
pub struct RateState {
    pub buckets: Buckets,
    pub runs: Runs,
    pub creates: Creates,
}

impl RateState {
    pub fn take(&self, key: &str, cls: RouteClass) -> u64 {
        self.buckets.take(key, cls, now_ms())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classes() {
        let p = Method::POST;
        let g = Method::GET;
        assert_eq!(classify(&p, "/api/workspaces"), Some(RouteClass::Create));
        assert_eq!(classify(&p, "/api/workspaces/abc/fork"), Some(RouteClass::Create));
        assert_eq!(classify(&p, "/api/snippets"), Some(RouteClass::Create));
        assert_eq!(classify(&g, "/api/snippets"), Some(RouteClass::Other));
        assert_eq!(classify(&p, "/api/workspaces/abc/restart"), Some(RouteClass::Start));
        assert_eq!(classify(&p, "/api/run"), Some(RouteClass::Run));
        assert_eq!(classify(&g, "/api/workspaces/abc/file"), Some(RouteClass::Files));
        assert_eq!(classify(&g, "/api/ws/abc/db"), Some(RouteClass::Db));
        assert_eq!(classify(&g, "/api/health"), None);
        assert_eq!(classify(&g, "/index.html"), None);
    }

    #[test]
    fn buckets() {
        let b = Buckets::default();
        let burst = RouteClass::Create.rate().burst as usize;
        for _ in 0..burst {
            assert_eq!(b.take("k", RouteClass::Create, 0), 0);
        }
        assert!(b.take("k", RouteClass::Create, 0) >= 1);
        assert_eq!(b.take("k", RouteClass::Create, 60_000), 0, "refilled after a minute");
    }

    #[test]
    fn runs_in_flight() {
        let r = Runs::default();
        let a = r.acquire("k").unwrap();
        let b = r.acquire("k").unwrap();
        assert_eq!(r.acquire("k").err().unwrap(), "You already have 2 runs going. Wait for them to finish.");
        drop(a);
        assert!(r.acquire("k").is_ok());
        drop(b);
        assert_eq!(r.in_flight(), 0.0);
    }

    #[tokio::test]
    async fn creates_wait_their_turn() {
        let c = Creates::default();
        let mut held: Vec<_> = Vec::new();
        for _ in 0..(LIMITS.creates_in_flight as usize) {
            held.push(c.acquire(Duration::from_millis(10)).await.unwrap());
        }
        assert!(c.acquire(Duration::from_millis(10)).await.is_none());
        let c2 = c.clone();
        let waiter = tokio::spawn(async move { c2.acquire(Duration::from_secs(5)).await.is_some() });
        tokio::time::sleep(Duration::from_millis(20)).await;
        held.pop();
        assert!(waiter.await.unwrap());
    }
}

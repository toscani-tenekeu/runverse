//! Per-route rate limits, a port of `@fastify/rate-limit` (v11) as server.ts configures it: `global: false`,
//! the visitor key (limits/identity) as the key, an in-memory fixed-window store of 5000 keys per route.
//! Every limited response carries `x-ratelimit-limit`, `x-ratelimit-remaining` and `x-ratelimit-reset`;
//! past the limit the answer is 429 with `retry-after` and
//! `{ statusCode: 429, error: 'Too many requests', message: 'Slow down a little: you can try again in 1 minute.' }`.
//!
//! Use it as a route layer, so it runs after the app-wide hooks and before the body is read (like a
//! route-level onRequest hook): `.route("/api/run", post(run).route_layer(rate_limit(30.0, MINUTE)))`.
// NaN must fail limits the way it does in JavaScript, so `!(a < b)` is meant.
#![allow(clippy::neg_cmp_op_on_partial_ord)]

use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use axum::extract::Request;
use axum::http::{HeaderMap, HeaderValue};
use axum::response::Response;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use tower::{Layer, Service};

use crate::config::{js_fmt, now_ms};
use crate::error::json_response;
use crate::limits::identity::visitor_of;

pub const MINUTE: Duration = Duration::from_secs(60);
pub const HOUR: Duration = Duration::from_secs(3600);
/// `cache` option default: keys kept per route.
pub const CACHE: usize = 5000;

/// `@lukeed/ms`'s `format(ms, true)`: "1 minute", "30 seconds", "2 hours".
pub fn format_ms(ms: f64) -> String {
    const SEC: f64 = 1e3;
    const MIN: f64 = SEC * 60.0;
    const HOUR: f64 = MIN * 60.0;
    const DAY: f64 = HOUR * 24.0;
    const YEAR: f64 = DAY * 365.25;
    let pfx = if ms < 0.0 { "-" } else { "" };
    let abs = ms.abs();
    let fmt = |val: f64, s: &str| {
        let n = if val.fract() == 0.0 { val } else { (val + 0.5).trunc() };
        format!("{pfx}{} {s}{}", js_fmt(n), if n != 1.0 { "s" } else { "" })
    };
    if abs < SEC {
        return format!("{} ms", js_fmt(ms));
    }
    if abs < MIN {
        return fmt(abs / SEC, "second");
    }
    if abs < HOUR {
        return fmt(abs / MIN, "minute");
    }
    if abs < DAY {
        return fmt(abs / HOUR, "hour");
    }
    if abs < YEAR {
        return fmt(abs / DAY, "day");
    }
    fmt(abs / YEAR, "year")
}

#[derive(Debug, Clone, Copy)]
struct Entry {
    current: u64,
    start: i64,
    used: u64,
}

/// The outcome of one request against a route's limit.
#[derive(Debug, Clone, PartialEq)]
pub struct Hit {
    pub max: f64,
    pub current: u64,
    /// Milliseconds until the window resets.
    pub ttl_ms: i64,
}

impl Hit {
    pub fn exceeded(&self) -> bool {
        !(self.current as f64 <= self.max)
    }
    /// `Math.ceil(ttl / 1000)`.
    pub fn reset_seconds(&self) -> i64 {
        (self.ttl_ms as f64 / 1000.0).ceil() as i64
    }
    /// The `after` text of the 429 message.
    pub fn after(&self) -> String {
        format_ms(self.reset_seconds() as f64 * 1000.0)
    }
    /// The default 429 body (errorResponseBuilder in server.ts).
    pub fn body(&self) -> Value {
        json!({ "statusCode": 429, "error": "Too many requests", "message": format!("Slow down a little: you can try again in {}.", self.after()) })
    }
    fn headers(&self, h: &mut HeaderMap) {
        let remaining = if self.exceeded() { 0.0 } else { (self.max - self.current as f64).max(0.0) };
        let set = |h: &mut HeaderMap, k: &'static str, v: String| {
            if let Ok(v) = HeaderValue::from_str(&v) {
                h.insert(k, v);
            }
        };
        set(h, "x-ratelimit-limit", js_fmt(self.max));
        set(h, "x-ratelimit-remaining", js_fmt(remaining));
        set(h, "x-ratelimit-reset", self.reset_seconds().to_string());
        if self.exceeded() {
            set(h, "retry-after", self.reset_seconds().to_string());
        }
    }
}

/// One route's store (LocalStore): fixed windows per key, at most [`CACHE`] keys (least recently used go).
pub struct Limiter {
    max: f64,
    window_ms: i64,
    entries: Mutex<(HashMap<String, Entry>, u64)>,
}

impl Limiter {
    pub fn new(max: f64, window: Duration) -> Self {
        Limiter { max, window_ms: window.as_millis() as i64, entries: Mutex::new((HashMap::new(), 0)) }
    }

    /// Counts one request of `key` at `now` (ms).
    pub fn hit(&self, key: &str, now: i64) -> Hit {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let (map, clock) = &mut *guard;
        *clock += 1;
        let tick = *clock;
        let e = map.entry(key.to_string()).or_insert(Entry { current: 0, start: now, used: tick });
        if e.start + self.window_ms <= now {
            e.current = 0;
            e.start = now;
        }
        e.current += 1;
        e.used = tick;
        let hit = Hit { max: self.max, current: e.current, ttl_ms: self.window_ms - (now - e.start) };
        if map.len() > CACHE
            && let Some(oldest) = map.iter().min_by_key(|(_, e)| e.used).map(|(k, _)| k.clone())
        {
            map.remove(&oldest);
        }
        hit
    }
}

/// Builds the response of a request over the limit, from its headers and the default 429 body.
pub type Responder = Arc<dyn Fn(&HeaderMap, &Hit) -> Response + Send + Sync>;

/// The rate-limit route layer. Each layer value is one route's limit (clone it to share a store).
#[derive(Clone)]
pub struct RateLimitLayer {
    limiter: Arc<Limiter>,
    responder: Option<Responder>,
}

/// `config: { rateLimit: { max, timeWindow } }`.
pub fn rate_limit(max: f64, window: Duration) -> RateLimitLayer {
    RateLimitLayer { limiter: Arc::new(Limiter::new(max, window)), responder: None }
}

/// Like [`rate_limit`], with a scope's own way to answer a 429 (the fuel pages answer HTML to browsers).
/// The rate-limit headers are added to whatever it returns.
pub fn rate_limit_with(max: f64, window: Duration, responder: Responder) -> RateLimitLayer {
    RateLimitLayer { limiter: Arc::new(Limiter::new(max, window)), responder: Some(responder) }
}

impl<S> Layer<S> for RateLimitLayer {
    type Service = RateLimit<S>;
    fn layer(&self, inner: S) -> Self::Service {
        RateLimit { inner, layer: self.clone() }
    }
}

#[derive(Clone)]
pub struct RateLimit<S> {
    inner: S,
    layer: RateLimitLayer,
}

impl<S> Service<Request> for RateLimit<S>
where
    S: Service<Request, Response = Response, Error = Infallible> + Clone + Send + 'static,
    S::Future: Send + 'static,
{
    type Response = Response;
    type Error = Infallible;
    type Future = BoxFuture<'static, Result<Response, Infallible>>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, req: Request) -> Self::Future {
        let (mut parts, body) = req.into_parts();
        let key = visitor_of(&mut parts).key;
        let hit = self.layer.limiter.hit(&key, now_ms());
        if hit.exceeded() {
            let mut res = match &self.layer.responder {
                Some(r) => r(&parts.headers, &hit),
                None => json_response(429, &hit.body()),
            };
            hit.headers(res.headers_mut());
            return Box::pin(async move { Ok(res) });
        }
        let clone = self.inner.clone();
        let mut inner = std::mem::replace(&mut self.inner, clone);
        let req = Request::from_parts(parts, body);
        Box::pin(async move {
            let mut res = inner.call(req).await?;
            hit.headers(res.headers_mut());
            Ok(res)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ms_format() {
        assert_eq!(format_ms(60_000.0), "1 minute");
        assert_eq!(format_ms(30_000.0), "30 seconds");
        assert_eq!(format_ms(1000.0), "1 second");
        assert_eq!(format_ms(90_000.0), "2 minutes");
        assert_eq!(format_ms(3_600_000.0), "1 hour");
        assert_eq!(format_ms(500.0), "500 ms");
        assert_eq!(format_ms(2.5 * 86_400_000.0), "3 days");
    }

    #[test]
    fn fixed_window() {
        let l = Limiter::new(2.0, MINUTE);
        let a = l.hit("k", 1_000);
        assert!(!a.exceeded());
        assert_eq!(a.reset_seconds(), 60);
        assert!(!l.hit("k", 2_000).exceeded());
        let c = l.hit("k", 31_000);
        assert!(c.exceeded());
        assert_eq!(c.reset_seconds(), 30);
        assert_eq!(c.body()["message"], "Slow down a little: you can try again in 30 seconds.");
        assert!(!l.hit("other", 31_000).exceeded(), "keys are counted apart");
        assert!(!l.hit("k", 61_000).exceeded(), "a new window starts");
        let mut h = HeaderMap::new();
        c.headers(&mut h);
        assert_eq!(h["x-ratelimit-limit"], "2");
        assert_eq!(h["x-ratelimit-remaining"], "0");
        assert_eq!(h["retry-after"], "30");
    }

    #[test]
    fn zero_or_nan_max_refuses_everything() {
        // RUNS_PER_MINUTE=0 (or not a number) answers every request with 429, like the TS.
        assert!(Limiter::new(0.0, MINUTE).hit("k", 0).exceeded());
        assert!(Limiter::new(f64::NAN, MINUTE).hit("k", 0).exceeded());
    }

    #[test]
    fn cache_is_bounded() {
        let l = Limiter::new(1.0, HOUR);
        for i in 0..(CACHE + 10) {
            l.hit(&i.to_string(), 0);
        }
        assert_eq!(l.entries.lock().unwrap().0.len(), CACHE);
    }
}

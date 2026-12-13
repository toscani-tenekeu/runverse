//! Redis operations of the panel (port of `api/src/db/redis.ts`): key browser, type-aware values, TTL,
//! and a command console.

use std::sync::LazyLock;

use redis::Value as RValue;
use redis::aio::MultiplexedConnection as Client;
use regex::Regex;
use serde_json::{Map, Value, json};

use super::clients::{QUERY_TIMEOUT, with_timeout};
use super::errors::fail;
use super::sql_session::value_text;
use crate::config::{js_fmt, js_number};

const MAX_ITEMS: usize = 1000;
const MAX_STRING: f64 = 1024.0 * 1024.0;

#[derive(Debug, Clone, Default)]
pub struct ScanOptions {
    pub pattern: Option<String>,
    pub cursor: Option<String>,
    pub kind: Option<String>,
    pub count: Option<u64>,
}

/// A whole value to write (`ttl_seconds`: `None` keeps the current TTL, `Some(None)` drops it).
#[derive(Debug, Clone)]
pub struct SetOptions {
    pub key: String,
    pub kind: String,
    pub value: Value,
    pub ttl_seconds: Option<Option<f64>>,
    pub create: bool,
}

/// The server's own error text ("ERR unknown command …", "WRONGTYPE …"), as node-redis gave it.
pub fn clean(e: redis::RedisError) -> anyhow::Error {
    match (e.code(), e.detail()) {
        (Some(code), Some(detail)) if !e.is_io_error() => anyhow::anyhow!("{code} {detail}"),
        (Some(code), None) if !e.is_io_error() => anyhow::anyhow!("{code}"),
        _ => anyhow::anyhow!(e.to_string()),
    }
}

async fn cmd<S: AsRef<str>>(r: &mut Client, args: &[S]) -> anyhow::Result<RValue> {
    let mut c = redis::cmd(args[0].as_ref());
    for a in &args[1..] {
        c.arg(a.as_ref());
    }
    with_timeout(async { c.query_async::<RValue>(r).await.map_err(clean) }, *QUERY_TIMEOUT, "The command").await
}

/// `String(v)` / `v.toString()` of a reply.
fn text(v: &RValue) -> Option<String> {
    match v {
        RValue::Nil => None,
        RValue::Int(n) => Some(n.to_string()),
        RValue::BulkString(b) => Some(String::from_utf8_lossy(b).into_owned()),
        RValue::SimpleString(s) => Some(s.clone()),
        RValue::Okay => Some("OK".into()),
        RValue::Double(f) => Some(js_fmt(*f)),
        RValue::Boolean(b) => Some(b.to_string()),
        RValue::VerbatimString { text, .. } => Some(text.clone()),
        RValue::Attribute { data, .. } => text(data),
        RValue::Array(a) | RValue::Set(a) => Some(a.iter().map(|x| text(x).unwrap_or_default()).collect::<Vec<_>>().join(",")),
        other => Some(format!("{other:?}")),
    }
}

/// `String(v)`, with `null` for nil.
fn s(v: &RValue) -> String {
    text(v).unwrap_or_else(|| "null".into())
}

/// `Number(v)`.
fn num(v: &RValue) -> f64 {
    match v {
        RValue::Int(n) => *n as f64,
        RValue::Double(f) => *f,
        RValue::Nil => 0.0,
        other => text(other).map_or(f64::NAN, |t| js_number(&t)),
    }
}

fn items(v: RValue) -> Vec<RValue> {
    match v {
        RValue::Array(a) | RValue::Set(a) => a,
        RValue::Attribute { data, .. } => items(*data),
        RValue::Map(m) => m.into_iter().flat_map(|(k, v)| [k, v]).collect(),
        _ => vec![],
    }
}

/// `[cursor, list]` replies of SCAN, HSCAN, SSCAN.
fn cursor_reply(v: RValue) -> (String, Vec<RValue>) {
    let mut it = items(v).into_iter();
    let cursor = it.next().map(|c| s(&c)).unwrap_or_else(|| "0".into());
    (cursor, it.next().map(items).unwrap_or_default())
}

/// A reply as JSON (the console shows it as is).
fn plain(v: RValue) -> Value {
    match v {
        RValue::Nil => Value::Null,
        RValue::Int(n) => json!(n),
        RValue::Double(f) => json!(f),
        RValue::Boolean(b) => json!(b),
        RValue::Array(a) | RValue::Set(a) => Value::Array(a.into_iter().map(plain).collect()),
        RValue::Push { data, .. } => Value::Array(data.into_iter().map(plain).collect()),
        RValue::Map(m) => Value::Object(m.into_iter().map(|(k, x)| (s(&k), plain(x))).collect::<Map<_, _>>()),
        RValue::Attribute { data, .. } => plain(*data),
        RValue::ServerError(e) => json!(match e.details() {
            Some(d) => format!("{} {d}", e.code()),
            None => e.code().to_string(),
        }),
        other => json!(s(&other)),
    }
}

/// `localeCompare` near enough for key names.
fn locale_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.to_lowercase().cmp(&b.to_lowercase()).then_with(|| a.cmp(b))
}

pub async fn scan(r: &mut Client, o: &ScanOptions) -> anyhow::Result<Value> {
    let start = o.cursor.clone().filter(|c| !c.is_empty()).unwrap_or_else(|| "0".into());
    let pattern = o.pattern.clone().filter(|p| !p.is_empty()).unwrap_or_else(|| "*".into());
    let mut args: Vec<String> = vec!["SCAN".into(), start.clone(), "MATCH".into(), pattern, "COUNT".into(), o.count.unwrap_or(500).min(5000).to_string()];
    if let Some(t) = o.kind.as_ref().filter(|t| !t.is_empty()) {
        args.extend(["TYPE".into(), t.clone()]);
    }
    // A few rounds, so a sparse match still returns something per call.
    let mut cursor = start;
    let mut keys: Vec<String> = Vec::new();
    for _ in 0..10 {
        args[1] = cursor.clone();
        let (next, batch) = cursor_reply(cmd(r, &args).await?);
        keys.extend(batch.iter().map(s));
        cursor = next;
        if cursor == "0" || keys.len() >= 200 {
            break;
        }
    }
    let lookups = keys.iter().map(|k| {
        let mut c = r.clone();
        async move {
            let kind = s(&cmd(&mut c, &["TYPE", k]).await?);
            let ttl = num(&cmd(&mut c, &["PTTL", k]).await?);
            anyhow::Ok((k.clone(), kind, ttl))
        }
    });
    let mut meta = futures::future::try_join_all(lookups).await?;
    meta.sort_by(|a, b| locale_cmp(&a.0, &b.0));
    let dbsize = num(&cmd(r, &["DBSIZE"]).await?);
    let done = cursor == "0";
    Ok(json!({
        "keys": meta.into_iter().map(|(key, kind, ttl)| json!({ "key": key, "type": kind, "ttlMs": ttl })).collect::<Vec<_>>(),
        "cursor": cursor,
        "done": done,
        "dbsize": dbsize,
    }))
}

pub async fn get(r: &mut Client, key: &str) -> anyhow::Result<Value> {
    let kind = s(&cmd(r, &["TYPE", key]).await?);
    if kind == "none" {
        return fail("That key does not exist (it may have expired).", 404);
    }
    let ttl_ms = num(&cmd(r, &["PTTL", key]).await?);
    let items_max = MAX_ITEMS.to_string();
    let last = (MAX_ITEMS - 1).to_string();
    let (value, length): (Value, f64) = match kind.as_str() {
        "string" => {
            let length = num(&cmd(r, &["STRLEN", key]).await?);
            let v = if length > MAX_STRING { cmd(r, &["GETRANGE", key, "0", &js_fmt(MAX_STRING - 1.0)]).await? } else { cmd(r, &["GET", key]).await? };
            (text(&v).map_or(Value::Null, Value::String), length)
        }
        "hash" => {
            let length = num(&cmd(r, &["HLEN", key]).await?);
            let (_, flat) = cursor_reply(cmd(r, &["HSCAN", key, "0", "COUNT", &items_max]).await?);
            let pairs: Vec<Value> = flat.chunks(2).map(|p| json!([s(&p[0]), p.get(1).map_or_else(|| "undefined".to_string(), s)])).take(MAX_ITEMS).collect();
            (Value::Array(pairs), length)
        }
        "list" => {
            let length = num(&cmd(r, &["LLEN", key]).await?);
            let list = items(cmd(r, &["LRANGE", key, "0", &last]).await?);
            (Value::Array(list.iter().map(|x| json!(s(x))).collect()), length)
        }
        "set" => {
            let length = num(&cmd(r, &["SCARD", key]).await?);
            let (_, members) = cursor_reply(cmd(r, &["SSCAN", key, "0", "COUNT", &items_max]).await?);
            let mut list: Vec<String> = members.iter().map(s).collect();
            // Array.prototype.sort compares UTF-16 code units.
            list.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            list.truncate(MAX_ITEMS);
            (json!(list), length)
        }
        "zset" => {
            let length = num(&cmd(r, &["ZCARD", key]).await?);
            let flat = items(cmd(r, &["ZRANGE", key, "0", &last, "WITHSCORES"]).await?);
            // RESP3 answers [[member, score], …]; RESP2 a flat list.
            let pairs: Vec<Value> = if matches!(flat.first(), Some(RValue::Array(_))) {
                flat.into_iter()
                    .map(|p| {
                        let p = items(p);
                        json!([p.first().map_or_else(|| "undefined".into(), s), json_num(p.get(1).map_or(f64::NAN, num))])
                    })
                    .collect()
            } else {
                flat.chunks(2).map(|p| json!([s(&p[0]), json_num(p.get(1).map_or(f64::NAN, num))])).collect()
            };
            (Value::Array(pairs), length)
        }
        "stream" => {
            let length = num(&cmd(r, &["XLEN", key]).await?);
            let entries = items(cmd(r, &["XREVRANGE", key, "+", "-", "COUNT", "100"]).await?);
            let list = entries
                .into_iter()
                .map(|e| {
                    let e = items(e);
                    let id = e.first().map_or_else(|| "undefined".into(), s);
                    let fields: Vec<String> = e.into_iter().nth(1).map(items).unwrap_or_default().iter().map(s).collect();
                    json!({ "id": id, "fields": fields })
                })
                .collect();
            (Value::Array(list), length)
        }
        _ => (Value::Null, 0.0),
    };
    let truncated = match &value {
        Value::Array(a) => (a.len() as f64) < length,
        Value::String(_) => length > MAX_STRING,
        _ => false,
    };
    Ok(json!({ "key": key, "type": kind, "ttlMs": ttl_ms, "length": length, "value": value, "truncated": truncated }))
}

fn json_num(f: f64) -> Value {
    if f.fract() == 0.0 && f.abs() < 9e15 { json!(f as i64) } else { json!(f) }
}

/// `Number(v)` of a JSON value.
fn js_num(v: &Value) -> f64 {
    match v {
        Value::Null => 0.0,
        Value::Bool(b) => *b as u8 as f64,
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(t) => js_number(t),
        _ => f64::NAN,
    }
}

/// `[a, b]` destructured from a pair the panel sent.
fn pair(v: &Value) -> (String, String) {
    let at = |i: usize| match v {
        Value::Array(a) => a.get(i).map_or_else(|| "undefined".into(), value_text),
        Value::String(t) => t.chars().nth(i).map_or_else(|| "undefined".into(), String::from),
        _ => "undefined".into(),
    };
    (at(0), at(1))
}

/// Writes a whole value (replacing the key) inside MULTI, then applies the TTL.
pub async fn set(r: &mut Client, o: &SetOptions) -> anyhow::Result<()> {
    let key = o.key.as_str();
    if key.is_empty() {
        return fail("Give the key a name.", 400);
    }
    if o.create && num(&cmd(r, &["EXISTS", key]).await?) != 0.0 {
        return fail(format!("{key} already exists."), 409);
    }
    let arr = |v: &Value| -> anyhow::Result<Vec<Value>> {
        match v {
            Value::Array(a) => Ok(a.clone()),
            _ => fail("The value must be a list.", 400),
        }
    };
    let mut ops: Vec<Vec<String>> = vec![vec!["DEL".into(), key.into()]];
    match o.kind.as_str() {
        "string" => ops.push(vec!["SET".into(), key.into(), if o.value.is_null() { String::new() } else { value_text(&o.value) }]),
        "hash" => {
            let pairs = arr(&o.value)?;
            if pairs.is_empty() {
                return fail("A hash needs at least one field.", 400);
            }
            let mut op = vec!["HSET".to_string(), key.into()];
            for p in &pairs {
                let (f, v) = pair(p);
                op.extend([f, v]);
            }
            ops.push(op);
        }
        "list" | "set" => {
            let list = arr(&o.value)?;
            if list.is_empty() {
                return fail(if o.kind == "list" { "A list needs at least one item." } else { "A set needs at least one member." }, 400);
            }
            let mut op = vec![if o.kind == "list" { "RPUSH" } else { "SADD" }.to_string(), key.into()];
            op.extend(list.iter().map(value_text));
            ops.push(op);
        }
        "zset" => {
            let pairs = arr(&o.value)?;
            if pairs.is_empty() {
                return fail("A sorted set needs at least one member.", 400);
            }
            let score = |p: &Value| match p {
                Value::Array(a) => a.get(1).cloned(),
                _ => None,
            };
            if pairs.iter().any(|p| !score(p).map_or(f64::NAN, |s| js_num(&s)).is_finite()) {
                return fail("Scores must be numbers.", 400);
            }
            let mut op = vec!["ZADD".to_string(), key.into()];
            for p in &pairs {
                let (m, sc) = pair(p);
                op.extend([sc, m]);
            }
            ops.push(op);
        }
        other => return fail(format!("Editing {other} values is not supported."), 400),
    }
    // Keep the current TTL unless a new one is given.
    let keep_ttl = if o.ttl_seconds.is_none() { Some(num(&cmd(r, &["PTTL", key]).await?)) } else { None };
    // MULTI as one atomic pipeline, so other requests on the shared connection can't interleave.
    let mut pipe = redis::pipe();
    pipe.atomic();
    for op in &ops {
        let c = pipe.cmd(&op[0]);
        for a in &op[1..] {
            c.arg(a);
        }
    }
    match o.ttl_seconds {
        Some(Some(t)) if t != 0.0 && !t.is_nan() => {
            pipe.cmd("EXPIRE").arg(key).arg(js_fmt(js_round(t)));
        }
        _ => {
            if let Some(k) = keep_ttl.filter(|k| *k > 0.0) {
                pipe.cmd("PEXPIRE").arg(key).arg(js_fmt(k));
            }
        }
    }
    with_timeout(async { pipe.query_async::<RValue>(r).await.map_err(clean) }, *QUERY_TIMEOUT, "The change").await?;
    Ok(())
}

/// `Math.round`.
fn js_round(f: f64) -> f64 {
    (f + 0.5).floor()
}

pub async fn ttl(r: &mut Client, key: &str, seconds: Option<f64>) -> anyhow::Result<()> {
    match seconds {
        Some(sec) if sec > 0.0 || sec.is_nan() => cmd(r, &["EXPIRE", key, &js_fmt(js_round(sec))]).await?,
        _ => cmd(r, &["PERSIST", key]).await?,
    };
    Ok(())
}

pub async fn rename(r: &mut Client, key: &str, to: &str) -> anyhow::Result<()> {
    if to.is_empty() {
        return fail("Give the new name.", 400);
    }
    if num(&cmd(r, &["RENAMENX", key, to]).await?) == 0.0 {
        return fail(format!("{to} already exists."), 409);
    }
    Ok(())
}

pub async fn del(r: &mut Client, keys: &[String]) -> anyhow::Result<f64> {
    if keys.is_empty() {
        return fail("Pick keys to delete.", 400);
    }
    let mut args = vec!["DEL".to_string()];
    args.extend(keys.iter().cloned());
    Ok(num(&cmd(r, &args).await?))
}

/// Splits a command line like redis-cli does: spaces separate, quotes group.
pub fn tokenize(line: &str) -> anyhow::Result<Vec<String>> {
    let mut out = Vec::new();
    let (mut cur, mut q, mut any) = (String::new(), None::<char>, false);
    let chars: Vec<char> = line.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if let Some(quote) = q {
            if c == '\\' && quote == '"' && i + 1 < chars.len() {
                i += 1;
                cur.push(match chars[i] {
                    'n' => '\n',
                    't' => '\t',
                    n => n,
                });
            } else if c == quote {
                q = None;
            } else {
                cur.push(c);
            }
        } else if c == '"' || c == '\'' {
            q = Some(c);
            any = true;
        } else if c.is_whitespace() {
            if !cur.is_empty() || any {
                out.push(std::mem::take(&mut cur));
            }
            cur.clear();
            any = false;
        } else {
            cur.push(c);
        }
        i += 1;
    }
    if q.is_some() {
        return fail("A quote is not closed.", 400);
    }
    if !cur.is_empty() || any {
        out.push(cur);
    }
    Ok(out)
}

/// Commands that block the connection, change who can log in, or reach outside the database.
const REFUSED: [&str; 29] = [
    "SUBSCRIBE", "PSUBSCRIBE", "SSUBSCRIBE", "MONITOR", "SYNC", "PSYNC", "SHUTDOWN", "DEBUG", "REPLICAOF", "SLAVEOF", "MODULE", "ACL", "MIGRATE", "FAILOVER", "CLUSTER", "BGREWRITEAOF",
    "SAVE", "QUIT", "SELECT", "HELLO", "AUTH", "RESET", "WAIT", "WAITAOF", "MULTI", "EXEC", "DISCARD", "WATCH", "UNWATCH",
];
static BLOCKING: LazyLock<Regex> = LazyLock::new(|| Regex::new("^(BLPOP|BRPOP|BLMOVE|BRPOPLPUSH|BZPOPMIN|BZPOPMAX|BLMPOP|BZMPOP|XREAD|XREADGROUP)$").expect("regex"));
static CLIENT_REFUSED: LazyLock<Regex> = LazyLock::new(|| Regex::new("(?i)^(KILL|PAUSE|NO-EVICT|NO-TOUCH|REPLY)$").expect("regex"));

/// Runs one console line (`console_` in the TS): `{ reply, ms }`.
pub async fn console(r: &mut Client, line: &str) -> anyhow::Result<Value> {
    let mut args = tokenize(line.trim())?;
    if args.is_empty() {
        return fail("Type a command, e.g. INFO or GET mykey.", 400);
    }
    let name = args[0].to_uppercase();
    if REFUSED.contains(&name.as_str()) {
        let hint = if name == "SELECT" { " (pick the database above instead)" } else { "" };
        return fail(format!("{name} is not available in the panel console{hint}."), 403);
    }
    let second = args.get(1).cloned().unwrap_or_default();
    if name == "CONFIG" && !["GET", "HELP"].contains(&second.to_uppercase().as_str()) {
        return fail("Only CONFIG GET is available from the panel.", 403);
    }
    if name == "CLIENT" && CLIENT_REFUSED.is_match(&second) {
        return fail(format!("CLIENT {second} is not available from the panel."), 403);
    }
    if BLOCKING.is_match(&name) && !args.iter().any(|a| a.to_uppercase() == "BLOCK") && name != "XREAD" && name != "XREADGROUP" {
        // Blocking pops with timeout 0 would wait forever: cap them.
        let n = args.len() - 1;
        let last = js_number(&args[n]);
        if last == 0.0 || last.is_nan() || last > 5.0 {
            args[n] = "5".into();
        }
    }
    let started = crate::config::now_ms();
    let reply = cmd(r, &args).await?;
    Ok(json!({ "reply": plain(reply), "ms": crate::config::now_ms() - started }))
}

/// INFO, parsed into `{ section: { field: value } }`.
pub fn parse_info(text: &str) -> Value {
    let mut out: Map<String, Value> = Map::new();
    let mut cur = "server".to_string();
    for line in text.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if let Some(name) = line.strip_prefix("# ") {
            cur = name.to_lowercase();
            out.insert(cur.clone(), json!({}));
            continue;
        }
        if let Some(at) = line.find(':').filter(|at| *at > 0) {
            let section = out.entry(cur.clone()).or_insert_with(|| json!({}));
            if let Value::Object(m) = section {
                m.insert(line[..at].to_string(), json!(line[at + 1..]));
            }
        }
    }
    Value::Object(out)
}

pub async fn info(r: &mut Client, section: Option<&str>) -> anyhow::Result<Value> {
    let reply = match section.filter(|s| !s.is_empty()) {
        Some(sec) => cmd(r, &["INFO", sec]).await?,
        None => cmd(r, &["INFO"]).await?,
    };
    Ok(parse_info(&s(&reply)))
}

/// Runs prepared command lines (the samples), each as its own command.
pub(super) async fn run_all(r: &mut Client, cmds: &[Vec<String>]) -> anyhow::Result<()> {
    for c in cmds {
        cmd(r, c).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokenizes_like_redis_cli() {
        assert_eq!(tokenize(r#"SET "a b" 'c d' x\y"#).unwrap(), vec!["SET", "a b", "c d", "x\\y"]);
        assert_eq!(tokenize(r#"SET k "line\nnext\"q""#).unwrap(), vec!["SET", "k", "line\nnext\"q"]);
        assert_eq!(tokenize(r#"SET k """#).unwrap(), vec!["SET", "k", ""]);
        assert_eq!(tokenize("  GET   key  ").unwrap(), vec!["GET", "key"]);
        assert_eq!(tokenize("GET 'x").unwrap_err().to_string(), "A quote is not closed.");
    }

    #[test]
    fn parses_info() {
        let v = parse_info("redis_version:7.2.4\r\n# Clients\r\nconnected_clients:1\r\nweird\r\n# Keyspace\r\ndb0:keys=1,expires=0\r\n");
        assert_eq!(v, json!({"server": {"redis_version": "7.2.4"}, "clients": {"connected_clients": "1"}, "keyspace": {"db0": "keys=1,expires=0"}}));
    }

    #[test]
    fn replies_as_json() {
        let v = RValue::Array(vec![RValue::Int(1), RValue::BulkString(b"x".to_vec()), RValue::Nil, RValue::Okay]);
        assert_eq!(plain(v), json!([1, "x", null, "OK"]));
        assert_eq!(plain(RValue::Map(vec![(RValue::SimpleString("a".into()), RValue::Double(1.5))])), json!({"a": 1.5}));
        assert_eq!(cursor_reply(RValue::Array(vec![RValue::BulkString(b"17".to_vec()), RValue::Array(vec![RValue::BulkString(b"k".to_vec())])])).0, "17");
        assert_eq!(num(&RValue::BulkString(b"2.5".to_vec())), 2.5);
        assert_eq!(pair(&json!(["f", 2])), ("f".to_string(), "2".to_string()));
        assert_eq!(js_round(2.5), 3.0);
        assert_eq!(js_round(-2.5), -2.0);
    }
}

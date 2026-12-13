//! MongoDB operations of the panel (port of `api/src/db/mongo.ts`): collections, documents (Extended
//! JSON in and out), indexes, export/import, commands.

use std::sync::LazyLock;
use std::time::Duration;

use futures::TryStreamExt;
use mongodb::bson::{Bson, Document, doc};
use mongodb::error::{ErrorKind, WriteFailure};
use mongodb::options::IndexOptions;
use mongodb::results::CollectionType;
use mongodb::{Client, Collection, IndexModel};
use regex::Regex;
use serde_json::{Value, json};

use super::clients::QUERY_TIMEOUT;
use super::errors::fail;
use super::mock::{MAX_MOCK, mock_document};

pub const MAX_DOCS: i64 = 1000;
const SYSTEM: [&str; 3] = ["admin", "config", "local"];
static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,100}$").expect("regex"));

/// Options of a find (`limit` and `skip` are the numbers the panel sent).
#[derive(Debug, Clone, Default)]
pub struct FindOptions {
    pub db: String,
    pub collection: String,
    pub filter: Option<String>,
    pub sort: Option<String>,
    pub projection: Option<String>,
    pub limit: Option<f64>,
    pub skip: Option<f64>,
}

// ---- errors ----

/// The message the Node driver gave for the same failure: the server's own text for command and write
/// errors, "Server selection timed out" when the server can't be reached (the scope answers 503).
pub fn clean(e: mongodb::error::Error) -> anyhow::Error {
    let text = match &*e.kind {
        ErrorKind::Command(c) => c.message.clone(),
        ErrorKind::Write(WriteFailure::WriteError(w)) => w.message.clone(),
        ErrorKind::Write(WriteFailure::WriteConcernError(w)) => w.message.clone(),
        ErrorKind::InsertMany(i) => i
            .write_errors
            .as_ref()
            .and_then(|w| w.first().map(|w| w.message.clone()))
            .or_else(|| i.write_concern_error.as_ref().map(|w| w.message.clone()))
            .unwrap_or_else(|| e.kind.to_string()),
        ErrorKind::ServerSelection { message, .. } => format!("Server selection timed out: {message}"),
        ErrorKind::Io(io) => io.to_string(),
        kind => kind.to_string(),
    };
    anyhow::anyhow!(text)
}

trait Clean<T> {
    fn m(self) -> anyhow::Result<T>;
}

impl<T> Clean<T> for Result<T, mongodb::error::Error> {
    fn m(self) -> anyhow::Result<T> {
        self.map_err(clean)
    }
}

// ---- Extended JSON ----

const EJSON_KEYS: [&str; 18] = [
    "$oid", "$date", "$numberInt", "$numberLong", "$numberDouble", "$numberDecimal", "$binary", "$uuid", "$timestamp", "$regularExpression", "$symbol", "$code", "$scope", "$minKey",
    "$maxKey", "$undefined", "$dbPointer", "$regex",
];

/// A JavaScript number as js-bson stores it: relaxed, integers that fit in 32 bits as Int32 and the rest
/// as Double; canonical, integers as Int32 or Int64.
fn number(n: &serde_json::Number, relaxed: bool) -> Bson {
    if !relaxed && let Some(i) = n.as_i64() {
        return i32::try_from(i).map_or(Bson::Int64(i), Bson::Int32);
    }
    let f = n.as_f64().unwrap_or(f64::NAN);
    let integral = f.fract() == 0.0 && !(f == 0.0 && f.is_sign_negative());
    if integral && f >= i32::MIN as f64 && f <= i32::MAX as f64 {
        Bson::Int32(f as i32)
    } else if !relaxed && integral && f >= i64::MIN as f64 && f <= i64::MAX as f64 {
        Bson::Int64(f as i64)
    } else {
        Bson::Double(f)
    }
}

/// Relaxed mode reads every number (also `$numberLong`, `$numberDouble`) as a JavaScript number.
fn relax(b: Bson) -> Bson {
    match b {
        Bson::Int64(i) => i32::try_from(i).map_or(Bson::Double(i as f64), Bson::Int32),
        Bson::Double(f) if f.fract() == 0.0 && f >= i32::MIN as f64 && f <= i32::MAX as f64 && !(f == 0.0 && f.is_sign_negative()) => Bson::Int32(f as i32),
        Bson::Array(a) => Bson::Array(a.into_iter().map(relax).collect()),
        Bson::Document(d) => Bson::Document(d.into_iter().map(|(k, v)| (k, relax(v))).collect()),
        other => other,
    }
}

/// `EJSON.deserialize` of a parsed JSON value.
pub fn ejson(v: Value, relaxed: bool) -> anyhow::Result<Bson> {
    Ok(match v {
        Value::Null => Bson::Null,
        Value::Bool(b) => Bson::Boolean(b),
        Value::Number(n) => number(&n, relaxed),
        Value::String(s) => Bson::String(s),
        Value::Array(a) => Bson::Array(a.into_iter().map(|x| ejson(x, relaxed)).collect::<anyhow::Result<_>>()?),
        Value::Object(m) if m.keys().any(|k| EJSON_KEYS.contains(&k.as_str())) => {
            let b = Bson::try_from(Value::Object(m)).map_err(|e| anyhow::anyhow!(e.to_string()))?;
            if relaxed { relax(b) } else { b }
        }
        Value::Object(m) => Bson::Document(m.into_iter().map(|(k, x)| Ok((k, ejson(x, relaxed)?))).collect::<anyhow::Result<Document>>()?),
    })
}

/// `EJSON.parse(text)`.
fn ejson_parse(text: &str, relaxed: bool) -> anyhow::Result<Bson> {
    let v: Value = serde_json::from_str(text)?;
    ejson(v, relaxed)
}

/// `EJSON.serialize(v, { relaxed: true })`.
fn out(b: Bson) -> Value {
    let mut v = b.into_relaxed_extjson();
    js_dates(&mut v);
    v
}

/// Relaxed dates as js-bson writes them: milliseconds always three digits, left out when zero.
fn js_dates(v: &mut Value) {
    match v {
        Value::Object(m) => {
            if m.len() == 1
                && let Some(Value::String(s)) = m.get_mut("$date")
            {
                if let Ok(d) = chrono::DateTime::parse_from_rfc3339(s) {
                    let d = d.with_timezone(&chrono::Utc);
                    *s = if d.timestamp_subsec_millis() == 0 { d.format("%Y-%m-%dT%H:%M:%SZ") } else { d.format("%Y-%m-%dT%H:%M:%S%.3fZ") }.to_string();
                }
                return;
            }
            m.values_mut().for_each(js_dates);
        }
        Value::Array(a) => a.iter_mut().for_each(js_dates),
        _ => {}
    }
}

fn out_doc(d: Document) -> Value {
    out(Bson::Document(d))
}

/// Parses extended JSON typed by the person ({"_id": {"$oid": "…"}}, {"createdAt": {"$date": "…"}});
/// `what` names it in errors: "filter", "document", …
pub fn parse_doc(text: Option<&str>, what: &str) -> anyhow::Result<Document> {
    let Some(text) = text.filter(|t| !t.trim().is_empty()) else { return Ok(Document::new()) };
    match ejson_parse(text, true) {
        Ok(Bson::Document(d)) => Ok(d),
        Ok(_) => fail(format!("The {what} must be a JSON object."), 400),
        Err(e) => fail(format!("The {what} is not valid JSON: {e}"), 400),
    }
}

fn name<'a>(v: &'a str, what: &str) -> anyhow::Result<&'a str> {
    if !NAME.is_match(v) || v.starts_with("system.") {
        return fail(format!("\"{v}\" is not a valid {what} name."), 400);
    }
    Ok(v)
}

fn coll(client: &Client, db: &str, collection: &str) -> anyhow::Result<Collection<Document>> {
    Ok(client.database(name(db, "database")?).collection(name(collection, "collection")?))
}

/// _id as sent back by the panel: {"$oid": "…"} or a plain value.
fn id_from(v: &Value) -> anyhow::Result<Bson> {
    ejson(v.clone(), true)
}

fn num(b: Option<&Bson>) -> Option<f64> {
    match b? {
        Bson::Int32(n) => Some(*n as f64),
        Bson::Int64(n) => Some(*n as f64),
        Bson::Double(f) => Some(*f),
        _ => None,
    }
}

// ---- operations ----

pub async fn schema(client: &Client) -> anyhow::Result<Value> {
    let mut dbs: Vec<String> = client.list_database_names().await.m()?.into_iter().filter(|n| !SYSTEM.contains(&n.as_str())).collect();
    if !dbs.iter().any(|d| d == "app") {
        dbs.insert(0, "app".into());
    }
    let mut result = Vec::new();
    for d in dbs {
        let db = client.database(&d);
        let mut cols: Vec<_> = db.list_collections().await.m()?.try_collect::<Vec<_>>().await.m()?.into_iter().filter(|c| !c.name.starts_with("system.")).collect();
        cols.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()).then_with(|| a.name.cmp(&b.name)));
        let mut collections = Vec::new();
        for c in cols {
            let coll = db.collection::<Document>(&c.name);
            let count = coll.estimated_document_count().await.ok();
            let view = matches!(c.collection_type, CollectionType::View);
            let indexes: Vec<IndexModel> = if view {
                vec![]
            } else {
                match coll.list_indexes().await {
                    Ok(cursor) => cursor.try_collect().await.unwrap_or_default(),
                    Err(_) => vec![],
                }
            };
            let stats = db.run_command(doc! { "collStats": &c.name }).await.ok();
            let kind = match c.collection_type {
                CollectionType::View => "view",
                CollectionType::Timeseries => "timeseries",
                _ => "collection",
            };
            collections.push(json!({
                "name": c.name,
                "type": kind,
                "count": count,
                "sizeBytes": stats.as_ref().and_then(|s| num(s.get("storageSize"))),
                "indexes": indexes.into_iter().map(|i| {
                    let o = i.options.unwrap_or_default();
                    json!({ "name": o.name, "keys": out_doc(i.keys), "unique": o.unique.unwrap_or(false) })
                }).collect::<Vec<_>>(),
            }));
        }
        result.push(json!({ "name": d, "collections": collections }));
    }
    Ok(json!({ "databases": result }))
}

/// A cursor option that the Node driver refused when it was not an integer.
fn integer(v: f64, what: &str) -> anyhow::Result<f64> {
    if v.is_finite() && v.fract() == 0.0 { Ok(v) } else { fail(format!("Operation \"{what}\" requires an integer"), 400) }
}

pub async fn find(client: &Client, o: &FindOptions) -> anyhow::Result<Value> {
    let coll = coll(client, &o.db, &o.collection)?;
    let filter = parse_doc(o.filter.as_deref(), "filter")?;
    let sort = parse_doc(o.sort.as_deref(), "sort")?;
    let projection = parse_doc(o.projection.as_deref(), "projection")?;
    // Math.min(Math.max(1, limit ?? 50), MAX_DOCS): NaN stays NaN and the driver refuses it.
    let raw_limit = o.limit.unwrap_or(50.0);
    let limit = if raw_limit.is_nan() { f64::NAN } else { raw_limit.max(1.0).min(MAX_DOCS as f64) };
    let skip_raw = o.skip.unwrap_or(0.0);
    let skip = integer(if skip_raw.is_nan() { f64::NAN } else { skip_raw.max(0.0) }, "skip")?;
    let limit_i = integer(limit, "limit")?;
    let docs: Vec<Document> = coll
        .find(filter.clone())
        .max_time(*QUERY_TIMEOUT)
        .sort(sort)
        .projection(projection)
        .skip(skip as u64)
        .limit(limit_i as i64)
        .await
        .m()?
        .try_collect()
        .await
        .m()?;
    let total = coll.count_documents(filter).max_time(*QUERY_TIMEOUT).await.m()?;
    Ok(json!({ "documents": docs.into_iter().map(out_doc).collect::<Vec<_>>(), "total": total, "limit": limit, "skip": o.skip.unwrap_or(0.0) }))
}

pub async fn insert(client: &Client, db: &str, collection: &str, text: &str) -> anyhow::Result<Value> {
    let parsed = ejson_parse(text, true)?;
    let list = match parsed {
        Bson::Array(a) => a,
        other => vec![other],
    };
    let docs: Option<Vec<Document>> = list.into_iter().map(|d| if let Bson::Document(d) = d { Some(d) } else { None }).collect();
    let docs = match docs {
        Some(d) if !d.is_empty() => d,
        _ => return fail("Write a JSON object (or an array of objects).", 400),
    };
    let res = coll(client, db, collection)?.insert_many(docs).await.m()?;
    let mut ids: Vec<(usize, Bson)> = res.inserted_ids.into_iter().collect();
    ids.sort_by_key(|(i, _)| *i);
    Ok(json!({ "inserted": ids.len(), "ids": ids.into_iter().map(|(_, b)| out(b)).collect::<Vec<_>>() }))
}

pub async fn replace(client: &Client, db: &str, collection: &str, id: &Value, text: &str) -> anyhow::Result<Value> {
    let mut d = parse_doc(Some(text), "document")?;
    d.remove("_id");
    let res = coll(client, db, collection)?.replace_one(doc! { "_id": id_from(id)? }, d).await.m()?;
    if res.matched_count == 0 {
        return fail("That document is gone. Reload and try again.", 409);
    }
    Ok(json!({ "modified": res.modified_count }))
}

pub async fn remove(client: &Client, db: &str, collection: &str, ids: &[Value]) -> anyhow::Result<Value> {
    if ids.is_empty() {
        return fail("Pick documents to delete.", 400);
    }
    let coll = coll(client, db, collection)?;
    let ids = ids.iter().map(id_from).collect::<anyhow::Result<Vec<_>>>()?;
    let res = coll.delete_many(doc! { "_id": { "$in": ids } }).await.m()?;
    Ok(json!({ "deleted": res.deleted_count }))
}

pub async fn create_collection(client: &Client, db: &str, collection: &str) -> anyhow::Result<()> {
    client.database(name(db, "database")?).create_collection(name(collection, "collection")?).await.m()
}

pub async fn drop_collection(client: &Client, db: &str, collection: &str) -> anyhow::Result<()> {
    coll(client, db, collection)?.drop().await.m()
}

pub async fn create_index(client: &Client, db: &str, collection: &str, keys_text: &str, unique: bool, index_name: Option<&str>) -> anyhow::Result<Value> {
    let keys = parse_doc(Some(keys_text), "index keys")?;
    if keys.is_empty() {
        return fail("Give the index keys, e.g. {\"email\": 1}.", 400);
    }
    let coll = coll(client, db, collection)?;
    let options = IndexOptions::builder().unique(unique).name(index_name.filter(|n| !n.is_empty()).map(String::from)).build();
    let res = coll.create_index(IndexModel::builder().keys(keys).options(options).build()).await.m()?;
    Ok(json!({ "name": res.index_name }))
}

pub async fn drop_index(client: &Client, db: &str, collection: &str, index_name: &str) -> anyhow::Result<()> {
    if index_name == "_id_" {
        return fail("The _id index cannot be dropped.", 400);
    }
    coll(client, db, collection)?.drop_index(index_name).await.m()
}

/// Canonical Extended JSON, indented by two spaces (`EJSON.stringify(docs, undefined, 2, { relaxed: false })`).
pub async fn export_collection(client: &Client, db: &str, collection: &str) -> anyhow::Result<String> {
    let docs: Vec<Document> = coll(client, db, collection)?.find(doc! {}).max_time(Duration::from_secs(60)).limit(200_000).await.m()?.try_collect().await.m()?;
    let list = Bson::Array(docs.into_iter().map(Bson::Document).collect()).into_canonical_extjson();
    Ok(serde_json::to_string_pretty(&list)?)
}

/// A JSON array, or one document per line (mongoexport's format).
pub async fn import_collection(client: &Client, db: &str, collection: &str, text: &str) -> anyhow::Result<Value> {
    let t = text.trim();
    let parsed: anyhow::Result<Vec<Bson>> = if t.starts_with('[') {
        ejson_parse(t, false).map(|b| match b {
            Bson::Array(a) => a,
            other => vec![other],
        })
    } else {
        t.split('\n').filter(|l| !l.trim().is_empty()).map(|l| ejson_parse(l, false)).collect()
    };
    let list = match parsed {
        Ok(l) => l,
        Err(e) => return fail(format!("The file is not valid JSON: {e}"), 400),
    };
    if list.is_empty() {
        return fail("The file has no documents.", 400);
    }
    let docs: Vec<Document> = match list.into_iter().map(|b| if let Bson::Document(d) = b { Some(d) } else { None }).collect() {
        Some(d) => d,
        None => return fail("Each document must be a JSON object.", 400),
    };
    let coll = coll(client, db, collection)?;
    let mut inserted = 0usize;
    for chunk in docs.chunks(1000) {
        inserted += coll.insert_many(chunk.to_vec()).ordered(false).await.m()?.inserted_ids.len();
    }
    Ok(json!({ "inserted": inserted }))
}

/// Inserts `count` fake documents (the number the panel sent) shaped like the latest one.
pub async fn mock(client: &Client, db: &str, collection: &str, count: f64) -> anyhow::Result<Value> {
    if !count.is_finite() || count.fract() != 0.0 || count < 1.0 || count > MAX_MOCK as f64 {
        return fail(format!("Pick between 1 and {MAX_MOCK} documents."), 400);
    }
    let count = count as usize;
    let coll = coll(client, db, collection)?;
    let sample = coll.find_one(doc! {}).sort(doc! { "_id": -1 }).await.m()?;
    let docs: Vec<Document> = (0..count).map(|i| mock_document(sample.as_ref(), i as i64)).collect();
    for chunk in docs.chunks(1000) {
        coll.insert_many(chunk.to_vec()).await.m()?;
    }
    Ok(json!({ "inserted": count, "shapedLike": if sample.is_some() { "the latest document" } else { "a person" } }))
}

/// Commands that would hand the server over or shut it down are refused; the rest is the person's own database.
const REFUSED: [&str; 13] = [
    "shutdown", "createuser", "updateuser", "dropuser", "dropallusersfromdatabase", "grantrolestouser", "revokerolesfromuser", "setparameter", "fsync", "replsetinitiate",
    "replsetreconfig", "logrotate", "setfeaturecompatibilityversion",
];

pub async fn command(client: &Client, db: &str, text: &str) -> anyhow::Result<Value> {
    let mut cmd = parse_doc(Some(text), "command")?;
    let Some(first) = cmd.keys().next().cloned() else {
        return fail("Write a command, e.g. {\"dbStats\": 1}.", 400);
    };
    let lower = first.to_lowercase();
    if REFUSED.contains(&lower.as_str()) {
        return fail(format!("{first} is not allowed from the panel."), 403);
    }
    if !cmd.contains_key("maxTimeMS") && !["ping", "buildinfo", "hello", "ismaster"].contains(&lower.as_str()) {
        let ms = QUERY_TIMEOUT.as_millis() as i64;
        cmd.insert("maxTimeMS", i32::try_from(ms).map_or(Bson::Double(ms as f64), Bson::Int32));
    }
    let db = client.database(name(db, "database")?);
    Ok(out_doc(db.run_command(cmd).await.m()?))
}

pub async fn drop_database(client: &Client, db: &str) -> anyhow::Result<()> {
    client.database(name(db, "database")?).drop().await.m()
}

/// The `_id`s of an insert, in order (for the samples).
pub(super) fn ordered_ids(ids: std::collections::HashMap<usize, Bson>) -> Vec<Bson> {
    let mut v: Vec<(usize, Bson)> = ids.into_iter().collect();
    v.sort_by_key(|(i, _)| *i);
    v.into_iter().map(|(_, b)| b).collect()
}

/// For the samples: `clean` as a method.
pub(super) fn m<T>(r: Result<T, mongodb::error::Error>) -> anyhow::Result<T> {
    r.m()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_extended_json() {
        let d = parse_doc(Some(r#"{"_id": {"$oid": "65a1b2c3d4e5f60718293a4b"}, "n": 5, "big": 3000000000, "f": 2.5, "w": 3.0, "at": {"$date": "2024-01-02T03:04:05Z"}, "q": {"$gt": 1}}"#), "filter").unwrap();
        assert!(matches!(d.get("_id"), Some(Bson::ObjectId(_))));
        assert_eq!(d.get("n"), Some(&Bson::Int32(5)));
        assert_eq!(d.get("big"), Some(&Bson::Double(3_000_000_000.0)));
        assert_eq!(d.get("f"), Some(&Bson::Double(2.5)));
        assert_eq!(d.get("w"), Some(&Bson::Int32(3)));
        assert!(matches!(d.get("at"), Some(Bson::DateTime(_))));
        assert_eq!(d.get_document("q").unwrap().get("$gt"), Some(&Bson::Int32(1)));
        assert_eq!(parse_doc(Some("  "), "filter").unwrap(), Document::new());
        assert_eq!(parse_doc(Some("[1]"), "sort").unwrap_err().to_string(), "The sort must be a JSON object.");
        assert!(parse_doc(Some("{"), "filter").unwrap_err().to_string().starts_with("The filter is not valid JSON: "));
        // Canonical keeps big integers as Int64.
        assert_eq!(ejson(json!(3_000_000_000i64), false).unwrap(), Bson::Int64(3_000_000_000));
        assert_eq!(ejson(json!({"$numberLong": "7"}), true).unwrap(), Bson::Int32(7));
        assert_eq!(ejson(json!({"$numberLong": "7"}), false).unwrap(), Bson::Int64(7));
    }

    #[test]
    fn serializes_relaxed() {
        use mongodb::bson;
        let oid = bson::oid::ObjectId::parse_str("65a1b2c3d4e5f60718293a4b").unwrap();
        let v = out_doc(doc! { "_id": oid, "n": 5, "at": bson::DateTime::from_millis(0) });
        assert_eq!(v, json!({"_id": {"$oid": "65a1b2c3d4e5f60718293a4b"}, "n": 5, "at": {"$date": "1970-01-01T00:00:00Z"}}));
        assert_eq!(out(Bson::DateTime(bson::DateTime::from_millis(100))), json!({"$date": "1970-01-01T00:00:00.100Z"}));
        let c = Bson::Array(vec![Bson::Document(doc! { "n": 5 })]).into_canonical_extjson();
        assert_eq!(serde_json::to_string_pretty(&c).unwrap(), "[\n  {\n    \"n\": {\n      \"$numberInt\": \"5\"\n    }\n  }\n]");
    }

    #[test]
    fn names() {
        assert!(name("app", "database").is_ok());
        assert_eq!(name("system.users", "collection").unwrap_err().to_string(), "\"system.users\" is not a valid collection name.");
        assert!(name("a b", "collection").is_err());
    }
}

//! Redis operations of the panel (port of `api/src/db/redis.ts`).
#![allow(unused_variables)]

use redis::aio::MultiplexedConnection as Client;
use serde_json::Value;

#[derive(Debug, Clone, Default, serde::Deserialize)]
pub struct ScanOptions {
    pub pattern: Option<String>,
    pub cursor: Option<String>,
    #[serde(rename = "type")]
    pub kind: Option<String>,
    pub count: Option<u64>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetOptions {
    pub key: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub value: Value,
    pub ttl_seconds: Option<i64>,
    pub create: Option<bool>,
}

pub async fn scan(r: &mut Client, o: &ScanOptions) -> anyhow::Result<Value> {
    todo!("port of db/redis.ts:scan")
}
pub async fn get(r: &mut Client, key: &str) -> anyhow::Result<Value> {
    todo!("port of db/redis.ts:get")
}
pub async fn set(r: &mut Client, o: &SetOptions) -> anyhow::Result<Value> {
    todo!("port of db/redis.ts:set")
}
pub async fn ttl(r: &mut Client, key: &str, seconds: Option<i64>) -> anyhow::Result<Value> {
    todo!("port of db/redis.ts:ttl")
}
pub async fn rename(r: &mut Client, key: &str, to: &str) -> anyhow::Result<Value> {
    todo!("port of db/redis.ts:rename")
}
pub async fn del(r: &mut Client, keys: &[String]) -> anyhow::Result<Value> {
    todo!("port of db/redis.ts:del")
}
/// Splits a console line into arguments (quotes and escapes like redis-cli).
pub fn tokenize(line: &str) -> Vec<String> {
    todo!("port of db/redis.ts:tokenize")
}
/// Runs one console line (`console_` in the TS).
pub async fn console(r: &mut Client, line: &str) -> anyhow::Result<Value> {
    todo!("port of db/redis.ts:console_")
}
pub async fn info(r: &mut Client, section: Option<&str>) -> anyhow::Result<Value> {
    todo!("port of db/redis.ts:info")
}

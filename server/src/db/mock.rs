//! Fake rows and documents for a table or collection (port of `api/src/db/mock.ts`), with the `fake` crate.
#![allow(unused_variables)]

use serde_json::{Map, Value};

use super::sql_session::Session;

pub const MAX_MOCK: usize = 10_000;

/// A generator picked from a column name ("email", "first_name", …); the variants are the group's to define.
pub struct Gen {}

pub fn by_name(raw_name: &str) -> Option<Gen> {
    todo!("port of db/mock.ts:byName")
}
pub async fn mock_rows(s: &mut dyn Session, db: &str, table: &str, count: usize) -> anyhow::Result<Value> {
    todo!("port of db/mock.ts:mockRows")
}
pub fn mock_document(sample: Option<&Map<String, Value>>, i: usize) -> Map<String, Value> {
    todo!("port of db/mock.ts:mockDocument")
}
/// `YYYY-MM-DD HH:MM:SS`.
pub fn sql_date_time(ms: i64) -> String {
    todo!("port of db/mock.ts:sqlDateTime")
}

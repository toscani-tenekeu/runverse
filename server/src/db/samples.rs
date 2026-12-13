//! Sample datasets (users, posts, products, orders) for SQL, MongoDB and Redis (port of `api/src/db/samples.ts`).
#![allow(unused_variables)]

use serde::Deserialize;

use super::sql_session::Session;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Dataset {
    Users,
    Posts,
    Products,
    Orders,
}

pub const DATASETS: [Dataset; 4] = [Dataset::Users, Dataset::Posts, Dataset::Products, Dataset::Orders];

/// The picked datasets plus the ones they depend on, in load order.
pub fn with_deps(pick: &[Dataset]) -> Vec<Dataset> {
    todo!("port of db/samples.ts:withDeps")
}
pub async fn load_sql_sample(s: &mut dyn Session, db: &str, pick: &[Dataset]) -> anyhow::Result<serde_json::Value> {
    todo!("port of db/samples.ts:loadSqlSample")
}
pub async fn load_mongo_sample(db: &mongodb::Database, pick: &[Dataset]) -> anyhow::Result<serde_json::Value> {
    todo!("port of db/samples.ts:loadMongoSample")
}
pub async fn load_redis_sample(r: &mut redis::aio::MultiplexedConnection) -> anyhow::Result<serde_json::Value> {
    todo!("port of db/samples.ts:loadRedisSample")
}

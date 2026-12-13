//! MongoDB operations of the panel (port of `api/src/db/mongo.ts`).
#![allow(unused_variables)]

use mongodb::Client;
use mongodb::bson::Document;
use serde_json::Value;

pub const MAX_DOCS: i64 = 1000;

/// Options of a find.
#[derive(Debug, Clone, Default, serde::Deserialize)]
pub struct FindOptions {
    pub db: String,
    pub collection: String,
    pub filter: Option<String>,
    pub sort: Option<String>,
    pub projection: Option<String>,
    pub limit: Option<i64>,
    pub skip: Option<u64>,
}

/// Parses extended JSON typed by the person (`what` names it in errors: "filter", "document", …).
pub fn parse_doc(text: Option<&str>, what: &str) -> anyhow::Result<Document> {
    todo!("port of db/mongo.ts:parseDoc")
}
pub async fn schema(client: &Client) -> anyhow::Result<Value> {
    todo!("port of db/mongo.ts:schema")
}
pub async fn find(client: &Client, o: &FindOptions) -> anyhow::Result<Value> {
    todo!("port of db/mongo.ts:find")
}
pub async fn insert(client: &Client, db: &str, collection: &str, text: &str) -> anyhow::Result<Value> {
    todo!("port of db/mongo.ts:insert")
}
pub async fn replace(client: &Client, db: &str, collection: &str, id: &Value, text: &str) -> anyhow::Result<Value> {
    todo!("port of db/mongo.ts:replace")
}
pub async fn remove(client: &Client, db: &str, collection: &str, ids: &[Value]) -> anyhow::Result<Value> {
    todo!("port of db/mongo.ts:remove")
}
pub async fn create_collection(client: &Client, db: &str, collection: &str) -> anyhow::Result<()> {
    todo!("port of db/mongo.ts:createCollection")
}
pub async fn drop_collection(client: &Client, db: &str, collection: &str) -> anyhow::Result<()> {
    todo!("port of db/mongo.ts:dropCollection")
}
pub async fn create_index(client: &Client, db: &str, collection: &str, keys_text: &str, unique: bool, index_name: Option<&str>) -> anyhow::Result<Value> {
    todo!("port of db/mongo.ts:createIndex")
}
pub async fn drop_index(client: &Client, db: &str, collection: &str, index_name: &str) -> anyhow::Result<()> {
    todo!("port of db/mongo.ts:dropIndex")
}
pub async fn export_collection(client: &Client, db: &str, collection: &str) -> anyhow::Result<String> {
    todo!("port of db/mongo.ts:exportCollection")
}
pub async fn import_collection(client: &Client, db: &str, collection: &str, text: &str) -> anyhow::Result<Value> {
    todo!("port of db/mongo.ts:importCollection")
}
pub async fn mock(client: &Client, db: &str, collection: &str, count: usize) -> anyhow::Result<Value> {
    todo!("port of db/mongo.ts:mock")
}
pub async fn command(client: &Client, db: &str, text: &str) -> anyhow::Result<Value> {
    todo!("port of db/mongo.ts:command")
}
pub async fn drop_database(client: &Client, db: &str) -> anyhow::Result<()> {
    todo!("port of db/mongo.ts:dropDatabase")
}

//! Ready-made commands of the Databases panel per engine (port of `api/src/db/commands.ts`).
#![allow(unused_variables)]

use serde::Serialize;

use super::engines::EngineId;

#[derive(Debug, Clone, Serialize)]
pub struct Param {
    pub name: &'static str,
    pub label: &'static str,
    /// 'name' | 'password' | 'table' | 'text'.
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<&'static str>,
}

/// One command (its statements are built from the params by `run`).
#[derive(Debug, Clone)]
pub struct CommandDef {
    pub id: &'static str,
    pub label: &'static str,
    pub params: Vec<Param>,
}

impl CommandDef {
    /// The statements (SQL, Mongo or Redis lines) for these params.
    pub fn run(&self, params: &std::collections::HashMap<String, String>) -> anyhow::Result<Vec<String>> {
        todo!("port of db/commands.ts:CommandDef.run")
    }
}

pub fn commands(engine: EngineId) -> &'static [CommandDef] {
    todo!("port of db/commands.ts:COMMANDS")
}

pub fn find(engine: EngineId, id: &str) -> Option<&'static CommandDef> {
    todo!("port of db/commands.ts:find")
}

/// The body of GET …/commands.
pub fn describe(engine: EngineId) -> serde_json::Value {
    todo!("port of db/commands.ts:describe")
}

//! Runverse's API server: a native Rust replacement for the Node/Fastify API in `api/`, wire-compatible
//! with it. See MODULES.md for the module map and the contracts between groups.

pub mod auth;
pub mod auth_cli;
pub mod body;
pub mod config;
pub mod db;
pub mod error;
pub mod frameworks;
pub mod fuel;
pub mod harness;
pub mod hosted;
pub mod install;
pub mod languages;
pub mod limits;
pub mod piston;
pub mod ratelimit;
pub mod server;
pub mod state;
pub mod store;
pub mod util;
pub mod validate;
pub mod workspace;

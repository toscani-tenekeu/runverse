//! Errors of the databases routes (port of `api/src/db/errors.ts` and the scope's error handler in
//! db/routes.ts): messages from the databases themselves go to the person as they are.

use axum::response::{IntoResponse, Response};

use crate::error::message;

/// An error whose message is meant for the person using the panel.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct DbError {
    pub message: String,
    pub status: u16,
}

impl DbError {
    pub fn new(message: impl Into<String>, status: u16) -> Self {
        DbError { message: message.into(), status }
    }
}

/// `fail(message, status = 400)`.
pub fn fail<T>(message: impl Into<String>, status: u16) -> anyhow::Result<T> {
    Err(DbError::new(message, status).into())
}

const UNREACHABLE: &str = "The database is not reachable right now. It may still be starting.";

fn unreachable(e: &anyhow::Error) -> bool {
    use std::io::ErrorKind;
    let io = e.chain().filter_map(|c| c.downcast_ref::<std::io::Error>()).any(|io| io.kind() == ErrorKind::ConnectionRefused);
    let text = format!("{e:#}");
    io || ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "getaddrinfo", "Server selection timed out", "Connection refused", "failed to lookup address"]
        .iter()
        .any(|m| text.contains(m))
}

/// The scope's error handler: DbError its status, an unreachable database 503, anything else 400 with
/// the database's own message.
pub fn into_response(e: anyhow::Error) -> Response {
    if let Some(d) = e.downcast_ref::<DbError>() {
        return message(d.status, d.message.clone());
    }
    if unreachable(&e) {
        return message(503, UNREACHABLE);
    }
    let text = e.to_string();
    tracing::warn!(err = %text, "database request failed");
    message(400, if text.is_empty() { "The database refused the request.".to_string() } else { text })
}

/// The result type of the databases handlers: `Err` goes through [`into_response`].
pub struct DbResult(pub anyhow::Result<Response>);

impl IntoResponse for DbResult {
    fn into_response(self) -> Response {
        match self.0 {
            Ok(r) => r,
            Err(e) => into_response(e),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn statuses() {
        assert_eq!(into_response(DbError::new("nope", 404).into()).status(), 404);
        assert_eq!(into_response(anyhow::anyhow!("connect ECONNREFUSED 10.0.0.1")).status(), 503);
        assert_eq!(into_response(anyhow::anyhow!("syntax error")).status(), 400);
    }
}

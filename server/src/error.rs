//! The error type of routes in the root scope (core, workspace, limits), matching server.ts's
//! `setErrorHandler`: validation errors are 400 `{message}`, rate limits 429, and anything else is logged
//! and answered with 502 "The code runner is not responding. Try again in a moment.".
//!
//! The databases and fuel groups have their own error handlers in the TS (scoped plugins); they convert
//! their errors to responses themselves, and may reuse [`ApiError::new`] / [`json_response`].

use axum::http::{HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};

pub const INTERNAL_MESSAGE: &str = "The code runner is not responding. Try again in a moment.";

#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub body: Value,
    pub headers: Vec<(HeaderName, HeaderValue)>,
}

pub type ApiResult<T = Response> = Result<T, ApiError>;

impl ApiError {
    /// `reply.code(status).send({ message })`.
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        Self::json(status, json!({ "message": message.into() }))
    }

    /// `reply.code(status).send(body)`.
    pub fn json(status: u16, body: Value) -> Self {
        ApiError { status: StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), body, headers: vec![] }
    }

    /// An unexpected error: logged, then the root error handler's 502.
    pub fn internal(err: impl std::fmt::Display) -> Self {
        tracing::error!("{err}");
        Self::new(502, INTERNAL_MESSAGE)
    }

    pub fn header(mut self, name: &'static str, value: impl AsRef<str>) -> Self {
        if let Ok(v) = HeaderValue::from_str(value.as_ref()) {
            self.headers.push((HeaderName::from_static(name), v));
        }
        self
    }
}

impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        ApiError::internal(format!("{e:#}"))
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut r = json_response(self.status.as_u16(), &self.body);
        for (k, v) in self.headers {
            r.headers_mut().append(k, v);
        }
        r
    }
}

/// Rewrites numbers the way `JSON.stringify` prints them: a whole `f64` (`30.0`) becomes `30`, `-0` becomes `0`.
/// (Non-finite numbers are already `null` in a `serde_json::Value`, as in JavaScript.)
pub fn js_numbers(v: &mut Value) {
    match v {
        Value::Number(n) if n.is_f64() => {
            if let Some(f) = n.as_f64()
                && f.fract() == 0.0
                && f.abs() < 9_007_199_254_740_992.0
            {
                *v = Value::from(f as i64);
            }
        }
        Value::Array(a) => a.iter_mut().for_each(js_numbers),
        Value::Object(m) => m.values_mut().for_each(js_numbers),
        _ => {}
    }
}

/// `JSON.stringify(body)`: the bytes every JSON reply and WebSocket message should send (see [`js_numbers`]).
pub fn to_js_json(body: &impl serde::Serialize) -> Vec<u8> {
    match serde_json::to_value(body) {
        Ok(mut v) => {
            js_numbers(&mut v);
            serde_json::to_vec(&v).unwrap_or_else(|_| b"null".to_vec())
        }
        Err(_) => b"null".to_vec(),
    }
}

/// A JSON reply with Fastify's content type (`application/json; charset=utf-8`), numbers as JavaScript prints them.
pub fn json_response(status: u16, body: &impl serde::Serialize) -> Response {
    let bytes = to_js_json(body);
    let mut r = Response::new(axum::body::Body::from(bytes));
    *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::OK);
    r.headers_mut()
        .insert(axum::http::header::CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
    r
}

/// `{ message }` with a status.
pub fn message(status: u16, text: impl Into<String>) -> Response {
    json_response(status, &json!({ "message": text.into() }))
}

/// `reply.code(204).send()`.
pub fn no_content() -> Response {
    let mut r = Response::new(axum::body::Body::empty());
    *r.status_mut() = StatusCode::NO_CONTENT;
    r
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_like_json_stringify() {
        let body = json!({ "a": 30.0, "b": [1.5, -0.0, 2], "c": f64::NAN });
        assert_eq!(String::from_utf8(to_js_json(&body)).unwrap(), r#"{"a":30,"b":[1.5,0,2],"c":null}"#);
    }
}

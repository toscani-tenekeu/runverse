//! Request bodies the way Fastify parses them: `application/json` and `text/plain` by default, plus the
//! parsers some scopes add (`application/octet-stream` for workspace files, `application/x-www-form-urlencoded`
//! for the fuel account page). Parse failures carry Fastify's status code and message; in the root scope
//! server.ts's error handler turns them all into a 502 (see [`BodyError`]'s `IntoResponse`).

use axum::extract::{FromRequest, Request};
use axum::http::{HeaderMap, header};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use serde_json::Value;

use crate::state::AppState;

/// A parsed body. `Undefined`: the request had none (Fastify's `req.body === undefined`).
#[derive(Debug, Clone)]
pub enum Parsed {
    Undefined,
    Json(Value),
    Text(String),
    /// `application/octet-stream` (only when [`Parsers::octet_stream`] is set).
    Raw(Bytes),
    /// `application/x-www-form-urlencoded` as an object of strings (only when [`Parsers::form`] is set).
    Form(serde_json::Map<String, Value>),
}

impl Parsed {
    /// The body as the JSON value a schema is checked against (`null` when undefined, like Fastify does).
    pub fn into_value(self) -> Value {
        match self {
            Parsed::Undefined => Value::Null,
            Parsed::Json(v) => v,
            Parsed::Text(s) => Value::String(s),
            // A Buffer is an object to Ajv: required properties are then reported missing.
            Parsed::Raw(_) => Value::Object(Default::default()),
            Parsed::Form(m) => Value::Object(m),
        }
    }
}

/// Extra content-type parsers and their body limits (bytes).
#[derive(Debug, Clone, Copy, Default)]
pub struct Parsers {
    pub octet_stream: Option<usize>,
    pub form: Option<usize>,
}

impl Parsers {
    /// The root scope: registerWorkspaces added `application/octet-stream` (50 MB) there, so every route
    /// registered at the root (core and workspace routes) accepts it. The db and fuel scopes were
    /// created before that and do not.
    pub const ROOT: Parsers = Parsers { octet_stream: Some(50 * 1024 * 1024), form: None };
    /// The fuel scope: forms of at most 2048 bytes.
    pub const FUEL: Parsers = Parsers { octet_stream: None, form: Some(2048) };
}

/// A body Fastify could not parse (it never reaches the route handler).
#[derive(Debug, Clone)]
pub struct BodyError {
    /// 400, 413 or 415.
    pub status: u16,
    /// Fastify's error code, e.g. `FST_ERR_CTP_INVALID_MEDIA_TYPE`.
    pub code: &'static str,
    pub message: String,
}

impl std::fmt::Display for BodyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} {}", self.code, self.message)
    }
}

/// Root scope: server.ts's error handler answers any such error (not a validation error, not a 429) with 502.
impl IntoResponse for BodyError {
    fn into_response(self) -> Response {
        crate::error::ApiError::internal(self).into_response()
    }
}

fn media_type(headers: &HeaderMap) -> Option<String> {
    let v = headers.get(header::CONTENT_TYPE)?.to_str().ok()?;
    Some(v.split(';').next().unwrap_or("").trim().to_ascii_lowercase())
}

/// Reads and parses a body like Fastify (`limit` is the route's bodyLimit).
pub async fn parse_body(headers: &HeaderMap, body: axum::body::Body, limit: usize, parsers: Parsers) -> Result<Parsed, BodyError> {
    let too_large = || BodyError { status: 413, code: "FST_ERR_CTP_BODY_TOO_LARGE", message: "Request body is too large".into() };
    let ctype = media_type(headers);
    let declared_len = headers.get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).map(str::trim);
    if ctype.is_none() && headers.get(header::TRANSFER_ENCODING).is_none() && matches!(declared_len, None | Some("0")) {
        return Ok(Parsed::Undefined);
    }
    let ctype = ctype.unwrap_or_default();
    let limit = match ctype.as_str() {
        "application/octet-stream" => match parsers.octet_stream {
            Some(l) => l,
            None => return Err(unsupported(headers)),
        },
        "application/x-www-form-urlencoded" => match parsers.form {
            Some(l) => l,
            None => return Err(unsupported(headers)),
        },
        "application/json" | "text/plain" => limit,
        _ => return Err(unsupported(headers)),
    };
    if let Some(n) = declared_len.and_then(|v| v.parse::<usize>().ok())
        && n > limit
    {
        return Err(too_large());
    }
    let bytes = axum::body::to_bytes(body, limit).await.map_err(|_| too_large())?;
    match ctype.as_str() {
        "application/json" => {
            if bytes.is_empty() {
                return Err(BodyError {
                    status: 400,
                    code: "FST_ERR_CTP_EMPTY_JSON_BODY",
                    message: "Body cannot be empty when content-type is set to 'application/json'".into(),
                });
            }
            serde_json::from_slice(&bytes).map(Parsed::Json).map_err(|_| BodyError {
                status: 400,
                code: "FST_ERR_CTP_INVALID_JSON_BODY",
                message: "Body is not valid JSON but content-type is set to 'application/json'".into(),
            })
        }
        "text/plain" => Ok(Parsed::Text(String::from_utf8_lossy(&bytes).into_owned())),
        "application/octet-stream" => Ok(Parsed::Raw(bytes)),
        _ => {
            let map = url::form_urlencoded::parse(&bytes).map(|(k, v)| (k.into_owned(), Value::String(v.into_owned()))).collect();
            Ok(Parsed::Form(map))
        }
    }
}

fn unsupported(headers: &HeaderMap) -> BodyError {
    let ct = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("undefined");
    BodyError { status: 415, code: "FST_ERR_CTP_INVALID_MEDIA_TYPE", message: format!("Unsupported Media Type: {ct}") }
}

/// Extractor: the body parsed with the root scope's parsers ([`Parsers::ROOT`]) and the app's bodyLimit.
/// Rejection: [`BodyError`] (a 502 in the root scope). Use `Result<Body, BodyError>` to map it differently.
#[derive(Debug, Clone)]
pub struct Body(pub Parsed);

impl FromRequest<AppState> for Body {
    type Rejection = BodyError;

    async fn from_request(req: Request, state: &AppState) -> Result<Self, Self::Rejection> {
        let (parts, body) = req.into_parts();
        parse_body(&parts.headers, body, state.config.body_limit, Parsers::ROOT).await.map(Body)
    }
}

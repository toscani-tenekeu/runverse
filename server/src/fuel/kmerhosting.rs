//! Port of api/src/fuel/kmerhosting.ts: the KmerHosting OAuth (PKCE) sign-in and payment API.
//!
//! The two things Runverse asks KmerHosting:
//!
//! 1. Who is this? OAuth authorization code with PKCE (scope account:read), then GET /v1/account. The token
//!    is used for that one request and revoked.
//! 2. Take a payment: the charge-request API. The server key must be a KmerHosting merchant key used from its
//!    registered address, and return_url one of the merchant's registered addresses (<FUEL_PUBLIC_URL>/api/fuel).
//!    `POST /v1/charge-requests` (Idempotency-Key: one per order) and `GET /v1/charge-requests/{id}` both answer
//!    `{ data: { id, status, customer_id, amount_micros, currency, reference, approval_url, ... } }`. Only that
//!    customer can approve the request, and is charged at most once. A refund keeps "paid"; Runverse does not
//!    take fuel back.

use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::config::FuelConfig;
use super::page::uri_component;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChargeStatus {
    Pending,
    Paid,
    Cancelled,
    Expired,
    Failed,
}

/// A payment request as KmerHosting answers it.
#[derive(Debug, Clone, PartialEq)]
pub struct Charge {
    pub id: String,
    /// A status KmerHosting may add later reads as pending (the TS treated any other status like that).
    pub status: ChargeStatus,
    pub customer_id: String,
    /// A JSON number: compared with the order's price as it is.
    pub amount_micros: f64,
    pub currency: String,
    pub reference: String,
    /// Empty when missing.
    pub approval_url: String,
}

/// status 0: no usable answer (network, timeout, bad body).
#[derive(Debug, Clone, thiserror::Error)]
#[error("{message}")]
pub struct KmerHostingError {
    pub status: u16,
    pub message: String,
}

impl KmerHostingError {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        KmerHostingError { status, message: message.into() }
    }
    /// KmerHosting understood and refused: the same request will not work later (`final` in the TS).
    pub fn refused(&self) -> bool {
        (400..500).contains(&self.status) && self.status != 409 && self.status != 429
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KhUser {
    pub id: String,
    pub email: String,
}

/// Something that talks to KmerHosting; replaced in tests.
#[async_trait::async_trait]
pub trait KmerHostingApi: Send + Sync {
    /// Trades the OAuth code for the account it belongs to (and revokes the token).
    async fn account(&self, code: &str, verifier: &str, redirect_uri: &str) -> Result<KhUser, KmerHostingError>;
    async fn create_charge(&self, order: &super::ledger::Order, description: &str, return_url: &str) -> Result<Charge, KmerHostingError>;
    async fn get_charge(&self, id: &str) -> Result<Charge, KmerHostingError>;
}

static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,128}$").unwrap());

fn did_not_answer() -> KmerHostingError {
    KmerHostingError::new(0, "KmerHosting did not answer")
}

/// The first `n` characters (UTF-16 code units in the TS; the same for the ASCII KmerHosting sends).
fn first(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// `charge(body)`: checks the answer's shape.
fn charge(body: Option<Value>) -> Result<Charge, KmerHostingError> {
    let unexpected = || KmerHostingError::new(0, "KmerHosting sent an unexpected answer");
    let c = body.as_ref().and_then(|b| b.get("data")).filter(|d| d.is_object()).ok_or_else(unexpected)?;
    let text = |k: &str| c.get(k).and_then(Value::as_str).map(str::to_string);
    let id = text("id").filter(|id| ID.is_match(id)).ok_or_else(unexpected)?;
    let status = text("status").ok_or_else(unexpected)?;
    let customer_id = text("customer_id").ok_or_else(unexpected)?;
    let amount_micros = c.get("amount_micros").and_then(Value::as_f64).ok_or_else(unexpected)?;
    let currency = text("currency").ok_or_else(unexpected)?;
    let reference = text("reference").ok_or_else(unexpected)?;
    let status = match status.as_str() {
        "paid" => ChargeStatus::Paid,
        "cancelled" => ChargeStatus::Cancelled,
        "expired" => ChargeStatus::Expired,
        "failed" => ChargeStatus::Failed,
        _ => ChargeStatus::Pending,
    };
    Ok(Charge { id, status, customer_id, amount_micros, currency, reference, approval_url: text("approval_url").unwrap_or_default() })
}

/// The real client.
pub struct KmerHosting {
    pub config: FuelConfig,
    /// Must not follow redirects: a key or a code must only ever reach the address in the configuration.
    pub http: reqwest::Client,
}

impl KmerHosting {
    pub fn new(config: FuelConfig, http: reqwest::Client) -> Self {
        KmerHosting { config, http }
    }

    /// A client that never follows a redirect (`redirect: 'error'`).
    pub fn client() -> reqwest::Result<reqwest::Client> {
        reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build()
    }

    /// `send(url, init)`: the JSON answer (None when it is not JSON), or the error KmerHosting gave.
    async fn send(&self, request: reqwest::RequestBuilder) -> Result<Option<Value>, KmerHostingError> {
        let work = async {
            let response = request.send().await.map_err(|_| did_not_answer())?;
            // A redirect is refused like fetch's redirect: 'error'.
            if response.status().is_redirection() {
                return Err(did_not_answer());
            }
            let status = response.status();
            let body: Option<Value> = match response.bytes().await {
                Ok(b) => serde_json::from_slice(&b).ok(),
                Err(_) => None,
            };
            Ok((status, body))
        };
        let (status, body) = tokio::time::timeout(Duration::from_secs(10), work).await.map_err(|_| did_not_answer())??;
        if !status.is_success() {
            let error = body.as_ref().and_then(|b| b.get("error"));
            let code = match error {
                Some(Value::String(s)) => Some(s.as_str()),
                Some(e) => e.get("code").and_then(Value::as_str),
                None => None,
            };
            let code = code.map(|c| format!(" ({})", first(c, 60))).unwrap_or_default();
            return Err(KmerHostingError::new(status.as_u16(), format!("KmerHosting answered {}{code}", status.as_u16())));
        }
        Ok(body)
    }

    fn form(&self, url: String, fields: &[(&str, &str)]) -> reqwest::RequestBuilder {
        self.http
            .post(url)
            .header("content-type", "application/x-www-form-urlencoded")
            .header("accept", "application/json")
            .body(url::form_urlencoded::Serializer::new(String::new()).extend_pairs(fields).finish())
    }

    fn authorized(&self, request: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        request.header("authorization", format!("Bearer {}", self.config.api_key)).header("accept", "application/json")
    }
}

#[async_trait::async_trait]
impl KmerHostingApi for KmerHosting {
    async fn account(&self, code: &str, verifier: &str, redirect_uri: &str) -> Result<KhUser, KmerHostingError> {
        let c = &self.config;
        let answer = self
            .send(self.form(
                format!("{}/token", c.oauth_url),
                &[
                    ("grant_type", "authorization_code"),
                    ("client_id", &c.client_id),
                    ("code", code),
                    ("code_verifier", verifier),
                    ("redirect_uri", redirect_uri),
                ],
            ))
            .await?;
        let Some(token) = answer.as_ref().and_then(|b| b.get("access_token")).and_then(Value::as_str).map(str::to_string) else {
            return Err(KmerHostingError::new(0, "KmerHosting sent no access token"));
        };
        let result = async {
            let a = self
                .send(self.http.get(format!("{}/v1/account", c.api_url)).header("authorization", format!("Bearer {token}")))
                .await?;
            let data = a.as_ref().and_then(|b| b.get("data"));
            let id = data.and_then(|d| d.get("id")).and_then(Value::as_str).filter(|id| ID.is_match(id));
            let active = data.and_then(|d| d.get("status")).and_then(Value::as_str) == Some("active");
            match id {
                Some(id) if active => {
                    let email = data.and_then(|d| d.get("email")).and_then(Value::as_str).map(|e| first(e, 254)).unwrap_or_default();
                    Ok(KhUser { id: id.to_lowercase(), email })
                }
                _ => Err(KmerHostingError::new(403, "This KmerHosting account is not active")),
            }
        }
        .await;
        let _ = self.send(self.form(format!("{}/revoke", c.oauth_url), &[("token", &token), ("client_id", &c.client_id)])).await;
        result
    }

    async fn create_charge(&self, order: &super::ledger::Order, description: &str, return_url: &str) -> Result<Charge, KmerHostingError> {
        let body = json!({
            "customer_id": order.account,
            "amount_micros": order.price_micros,
            "currency": "USD",
            "reference": order.id,
            "description": description,
            "return_url": return_url,
        });
        let request = self
            .authorized(self.http.post(format!("{}/v1/charge-requests", self.config.api_url)))
            .header("content-type", "application/json")
            .header("idempotency-key", format!("rv-fuel-{}", order.id))
            .body(body.to_string());
        charge(self.send(request).await?)
    }

    async fn get_charge(&self, id: &str) -> Result<Charge, KmerHostingError> {
        let request = self.authorized(self.http.get(format!("{}/v1/charge-requests/{}", self.config.api_url, uri_component(id))));
        charge(self.send(request).await?)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use axum::Router;
    use axum::extract::{Request, State};
    use axum::http::StatusCode;
    use axum::response::{IntoResponse, Response};

    use super::*;
    use crate::fuel::ledger::{Order, OrderKind, OrderStatus};

    #[derive(Default)]
    struct Seen {
        requests: Vec<(String, String, axum::http::HeaderMap, String)>,
    }

    async fn mock(State(seen): State<Arc<Mutex<Seen>>>, req: Request) -> Response {
        let (parts, body) = req.into_parts();
        let raw = String::from_utf8(axum::body::to_bytes(body, 1 << 20).await.unwrap().to_vec()).unwrap();
        let path = parts.uri.path().to_string();
        seen.lock().unwrap().requests.push((parts.method.to_string(), path.clone(), parts.headers.clone(), raw.clone()));
        let send = |status: u16, v: Value| (StatusCode::from_u16(status).unwrap(), [("content-type", "application/json")], v.to_string()).into_response();
        match path.as_str() {
            "/oauth/token" => send(200, json!({ "access_token": "kh_oauth_test", "token_type": "Bearer" })),
            "/oauth/revoke" => send(200, json!({})),
            "/v1/account" => send(200, json!({ "data": { "id": "ABC-1", "email": "a@example.com", "status": "active" } })),
            "/redirect" => (StatusCode::FOUND, [("location", "https://evil.example/")]).into_response(),
            _ if parts.headers.get("authorization").and_then(|v| v.to_str().ok()) != Some("Bearer key") => {
                send(401, json!({ "error": { "code": "invalid_api_key" } }))
            }
            "/v1/charge-requests" => {
                let b: Value = serde_json::from_str(&raw).unwrap();
                send(
                    201,
                    json!({ "data": {
                        "id": "ch_1", "status": "pending", "customer_id": b["customer_id"], "amount_micros": b["amount_micros"],
                        "currency": b["currency"], "reference": b["reference"], "approval_url": "https://pay/x"
                    }}),
                )
            }
            "/v1/charge-requests/ch_1" => send(200, json!({ "data": { "id": "ch_1", "status": "weird", "customer_id": "c", "amount_micros": 1.5, "currency": "USD", "reference": "r" } })),
            _ => send(404, json!({ "error": "charge_request_not_found" })),
        }
    }

    async fn serve() -> (String, Arc<Mutex<Seen>>) {
        let seen = Arc::new(Mutex::new(Seen::default()));
        let app = Router::new().fallback(mock).with_state(seen.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (base, seen)
    }

    fn client(base: &str, key: &str) -> KmerHosting {
        let config = FuelConfig {
            public_url: "http://localhost:8085".into(),
            client_id: "kh_client_test".into(),
            api_key: key.into(),
            api_url: base.into(),
            oauth_url: format!("{base}/oauth"),
            authorize_url: format!("{base}/oauth/authorize"),
            price_micros: 3_000_000,
            fuel: 4000,
            meter_ms: 60_000,
        };
        let http = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).no_proxy().build().unwrap();
        KmerHosting::new(config, http)
    }

    #[test]
    fn refused_is_final() {
        assert!(KmerHostingError::new(403, "x").refused());
        assert!(!KmerHostingError::new(409, "x").refused());
        assert!(!KmerHostingError::new(429, "x").refused());
        assert!(!KmerHostingError::new(503, "x").refused());
        assert!(!KmerHostingError::new(0, "x").refused());
    }

    #[tokio::test]
    async fn sign_in_payment_and_errors() {
        let (base, seen) = serve().await;
        let kh = client(&base, "key");
        let user = kh.account("abc", "verifier", "http://localhost:8085/api/fuel/callback").await.unwrap();
        assert_eq!(user, KhUser { id: "abc-1".into(), email: "a@example.com".into() });
        {
            let s = seen.lock().unwrap();
            let token = &s.requests[0];
            assert_eq!(token.1, "/oauth/token");
            assert_eq!(
                token.3,
                "grant_type=authorization_code&client_id=kh_client_test&code=abc&code_verifier=verifier&redirect_uri=http%3A%2F%2Flocalhost%3A8085%2Fapi%2Ffuel%2Fcallback"
            );
            assert_eq!(s.requests[1].2["authorization"], "Bearer kh_oauth_test");
            assert_eq!(s.requests[2].1, "/oauth/revoke");
            assert_eq!(s.requests[2].3, "token=kh_oauth_test&client_id=kh_client_test");
        }

        let order = Order {
            id: "o1".into(),
            account: "cust".into(),
            price_micros: 3_000_000,
            fuel_milli: 4_000_000,
            status: OrderStatus::Creating,
            charge_id: None,
            approval_url: None,
            created_at: 0,
            updated_at: 0,
            kind: OrderKind::Topup,
            plan: None,
            purpose: None,
            for_period: None,
        };
        let c = kh.create_charge(&order, "Runverse: 4,000 Compute Fuel", "http://localhost:8085/api/fuel").await.unwrap();
        assert_eq!((c.id.as_str(), c.status, c.amount_micros, c.approval_url.as_str()), ("ch_1", ChargeStatus::Pending, 3e6, "https://pay/x"));
        {
            let s = seen.lock().unwrap();
            let (_, _, headers, body) = s.requests.last().unwrap();
            assert_eq!(headers["idempotency-key"], "rv-fuel-o1");
            assert_eq!(headers["authorization"], "Bearer key");
            assert_eq!(
                body,
                r#"{"customer_id":"cust","amount_micros":3000000,"currency":"USD","reference":"o1","description":"Runverse: 4,000 Compute Fuel","return_url":"http://localhost:8085/api/fuel"}"#
            );
        }
        let c = kh.get_charge("ch_1").await.unwrap();
        assert_eq!((c.status, c.amount_micros, c.approval_url.as_str()), (ChargeStatus::Pending, 1.5, ""));
        let e = kh.get_charge("nope").await.unwrap_err();
        assert_eq!((e.status, e.message.as_str()), (404, "KmerHosting answered 404 (charge_request_not_found)"));
        let e = client(&base, "wrong").get_charge("ch_1").await.unwrap_err();
        assert_eq!(e.message, "KmerHosting answered 401 (invalid_api_key)");
        let r = kh.send(kh.http.get(format!("{base}/redirect"))).await.unwrap_err();
        assert_eq!((r.status, r.message.as_str()), (0, "KmerHosting did not answer"));
        let gone = client("http://127.0.0.1:9", "key").get_charge("x").await.unwrap_err();
        assert_eq!(gone.status, 0);
    }
}

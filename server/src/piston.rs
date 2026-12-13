//! Piston's HTTP API (port of `api/src/piston.ts`): installed runtimes, packages, and code execution.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::store::CodeFile;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PistonRuntime {
    pub language: String,
    pub version: String,
    #[serde(default)]
    pub aliases: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PistonPackage {
    pub language: String,
    pub language_version: String,
    pub installed: bool,
}

/// One stage of a run (compile or run). Times are milliseconds.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Stage {
    #[serde(default)]
    pub stdout: String,
    #[serde(default)]
    pub stderr: String,
    #[serde(default)]
    pub code: Option<i64>,
    #[serde(default)]
    pub signal: Option<String>,
    #[serde(default)]
    pub output: String,
    #[serde(default)]
    pub cpu_time: Option<f64>,
    #[serde(default)]
    pub wall_time: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PistonResult {
    #[serde(default)]
    pub language: String,
    #[serde(default)]
    pub version: String,
    /// Piston leaves it out when compiling failed.
    #[serde(default)]
    pub run: Option<Stage>,
    #[serde(default)]
    pub compile: Option<Stage>,
    #[serde(default)]
    pub message: Option<String>,
}

/// The body of POST /api/v2/execute.
#[derive(Debug, Clone, Serialize)]
pub struct ExecuteRequest<'a> {
    pub language: &'a str,
    pub version: &'a str,
    pub files: Vec<CodeFile>,
    pub stdin: String,
}

#[derive(Debug, Clone)]
pub struct Piston {
    url: String,
    http: reqwest::Client,
}

impl Piston {
    /// `PISTON_URL` and the shared HTTP client.
    pub fn new(url: impl Into<String>, http: reqwest::Client) -> Self {
        Piston { url: url.into(), http }
    }

    async fn call<T: serde::de::DeserializeOwned>(&self, method: reqwest::Method, path: &str, body: Option<Value>) -> anyhow::Result<T> {
        let mut req = self.http.request(method, format!("{}{path}", self.url)).header("content-type", "application/json");
        if let Some(b) = body {
            req = req.body(serde_json::to_vec(&b)?);
        }
        let res = req.send().await?;
        let status = res.status();
        let bytes = res.bytes().await.unwrap_or_default();
        let body: Value = serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({}));
        if !status.is_success() {
            let msg = body.get("message").and_then(Value::as_str).map(str::to_string);
            anyhow::bail!(msg.unwrap_or_else(|| format!("Piston returned {}", status.as_u16())));
        }
        Ok(serde_json::from_value(body)?)
    }

    pub async fn runtimes(&self) -> anyhow::Result<Vec<PistonRuntime>> {
        self.call(reqwest::Method::GET, "/api/v2/runtimes", None).await
    }

    pub async fn packages(&self) -> anyhow::Result<Vec<PistonPackage>> {
        self.call(reqwest::Method::GET, "/api/v2/packages", None).await
    }

    pub async fn install(&self, language: &str, version: &str) -> anyhow::Result<Value> {
        self.call(reqwest::Method::POST, "/api/v2/packages", Some(json!({ "language": language, "version": version }))).await
    }

    pub async fn execute(&self, body: &ExecuteRequest<'_>) -> anyhow::Result<PistonResult> {
        self.call(reqwest::Method::POST, "/api/v2/execute", Some(serde_json::to_value(body)?)).await
    }
}

/// Newest first, comparing version parts as numbers ("3.12.0" before "3.9.4"). For `sort_by`.
pub fn compare_versions(a: &str, b: &str) -> std::cmp::Ordering {
    let parse = |s: &str| s.split('.').map(crate::config::js_number).collect::<Vec<_>>();
    let (pa, pb) = (parse(a), parse(b));
    for i in 0..pa.len().max(pb.len()) {
        let d = pb.get(i).copied().unwrap_or(0.0) - pa.get(i).copied().unwrap_or(0.0);
        // JS: `if (d) return d` (NaN is falsy, so a part that is not a number compares equal).
        if d != 0.0 && !d.is_nan() {
            return if d > 0.0 { std::cmp::Ordering::Greater } else { std::cmp::Ordering::Less };
        }
    }
    std::cmp::Ordering::Equal
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_newest_first() {
        let mut v = vec!["3.9.4", "3.12.0", "3.12", "10.0.0"];
        v.sort_by(|a, b| compare_versions(a, b));
        assert_eq!(v, vec!["10.0.0", "3.12.0", "3.12", "3.9.4"]);
    }

    #[test]
    fn results_without_run() {
        let r: PistonResult = serde_json::from_str(r#"{"language":"c","version":"1","compile":{"stdout":"","stderr":"err","code":1,"signal":null,"output":"err"}}"#).unwrap();
        assert!(r.run.is_none());
        assert_eq!(r.compile.unwrap().code, Some(1));
    }
}

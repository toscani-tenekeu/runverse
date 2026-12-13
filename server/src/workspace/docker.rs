//! The smallest Docker Engine API client that does the job (port of `api/src/workspace/docker.ts`):
//! JSON over the unix socket (`DOCKER_SOCKET`, default /var/run/docker.sock), plus the hijacked
//! connection `docker exec -it` uses. Shared by the workspace, databases and limits groups.
//!
//! One HTTP/1.1 connection per request, like Node's `http.request({ socketPath })` without an agent.
//! Timeouts are total request times (Node's were socket idle timeouts).

use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::Request;
use hyper_util::rt::TokioIo;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

/// A failed Docker call. `status` 0: the socket could not be reached or did not answer (then `io` says why).
#[derive(Debug, Clone, thiserror::Error)]
#[error("{message}")]
pub struct DockerError {
    pub status: u16,
    pub message: String,
    pub io: Option<std::io::ErrorKind>,
}

impl DockerError {
    fn transport(message: impl Into<String>, io: Option<std::io::ErrorKind>) -> Self {
        DockerError { status: 0, message: message.into(), io }
    }
}

/// A reply: the status and the body as JSON (a string when not JSON, null when empty).
#[derive(Debug, Clone)]
pub struct DockerReply {
    pub status: u16,
    pub data: Value,
}

/// The raw two-way stream of a started exec (bytes in = keys / stdin, bytes out = screen / output).
pub type ExecStream = TokioIo<hyper::upgrade::Upgraded>;

/// Output of [`Docker::exec_collect`] / [`Docker::exec_input`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecOutput {
    /// Exit code, -1 when unknown.
    pub code: i64,
    pub output: String,
}

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(60);
pub const OK: &[u16] = &[200, 201, 204];

#[derive(Debug, Clone)]
pub struct Docker {
    socket: String,
}

impl Default for Docker {
    fn default() -> Self {
        Self::from_env()
    }
}

impl Docker {
    pub fn new(socket: impl Into<String>) -> Self {
        Docker { socket: socket.into() }
    }

    /// `DOCKER_SOCKET` or /var/run/docker.sock.
    pub fn from_env() -> Self {
        Self::new(std::env::var("DOCKER_SOCKET").unwrap_or_else(|_| "/var/run/docker.sock".into()))
    }

    async fn connect(&self) -> Result<hyper::client::conn::http1::SendRequest<Full<Bytes>>, DockerError> {
        let stream = UnixStream::connect(&self.socket)
            .await
            .map_err(|e| DockerError::transport(format!("connect {}: {e}", self.socket), Some(e.kind())))?;
        let (sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .map_err(|e| DockerError::transport(e.to_string(), None))?;
        tokio::spawn(async move {
            let _ = conn.with_upgrades().await;
        });
        Ok(sender)
    }

    fn request(method: &str, path: &str, body: Option<(Vec<u8>, &str)>) -> Result<Request<Full<Bytes>>, DockerError> {
        let mut b = Request::builder().method(method).uri(path).header("host", "docker");
        let payload = match body {
            Some((bytes, ctype)) => {
                b = b.header("content-type", ctype).header("content-length", bytes.len());
                Bytes::from(bytes)
            }
            None => Bytes::new(),
        };
        b.body(Full::new(payload)).map_err(|e| DockerError::transport(e.to_string(), None))
    }

    /// Any request with a raw body (`(bytes, content type)`), e.g. a tar archive. Returns status and body bytes.
    pub async fn request_raw(&self, method: &str, path: &str, body: Option<(Vec<u8>, &str)>, timeout: Duration) -> Result<(u16, Bytes), DockerError> {
        let work = async {
            let mut sender = self.connect().await?;
            let res = sender.send_request(Self::request(method, path, body)?).await.map_err(|e| DockerError::transport(e.to_string(), None))?;
            let status = res.status().as_u16();
            let bytes = res.into_body().collect().await.map_err(|e| DockerError::transport(e.to_string(), None))?.to_bytes();
            Ok((status, bytes))
        };
        tokio::time::timeout(timeout, work)
            .await
            .unwrap_or_else(|_| Err(DockerError::transport(format!("Docker did not answer {method} {path}"), Some(std::io::ErrorKind::TimedOut))))
    }

    /// `docker(method, path, body, timeoutMs)`: JSON in, JSON (or text) out, any status.
    pub async fn docker(&self, method: &str, path: &str, body: Option<&Value>, timeout: Duration) -> Result<DockerReply, DockerError> {
        let payload = body.map(|b| (serde_json::to_vec(b).unwrap_or_default(), "application/json"));
        let (status, bytes) = self.request_raw(method, path, payload, timeout).await?;
        let text = String::from_utf8_lossy(&bytes);
        let data = if text.is_empty() { Value::Null } else { serde_json::from_str(&text).unwrap_or_else(|_| Value::String(text.into_owned())) };
        Ok(DockerReply { status, data })
    }

    /// `call(method, path, body, ok, timeoutMs)`: like [`Docker::docker`], but any status outside `ok` is an error
    /// whose message is `"<method> <path>: <status> <docker's message>"`.
    pub async fn call_with<T: DeserializeOwned>(&self, method: &str, path: &str, body: Option<&Value>, ok: &[u16], timeout: Duration) -> Result<T, DockerError> {
        let r = self.docker(method, path, body, timeout).await?;
        if !ok.contains(&r.status) {
            let msg = match &r.data {
                Value::Object(o) if o.contains_key("message") => js_string(&o["message"]),
                other => js_string(other),
            };
            return Err(DockerError { status: r.status, message: format!("{method} {path}: {} {msg}", r.status), io: None });
        }
        serde_json::from_value(r.data).map_err(|e| DockerError { status: r.status, message: format!("{method} {path}: {e}"), io: None })
    }

    /// [`Docker::call_with`] with the default `ok` list and timeout. Use `Value` as `T` to ignore the body.
    pub async fn call<T: DeserializeOwned>(&self, method: &str, path: &str, body: Option<&Value>) -> Result<T, DockerError> {
        self.call_with(method, path, body, OK, DEFAULT_TIMEOUT).await
    }

    /// Starts an exec and returns the raw two-way stream (`POST /exec/<id>/start` with `Upgrade: tcp`).
    pub async fn exec_stream(&self, exec_id: &str, tty: bool) -> Result<ExecStream, DockerError> {
        let mut sender = self.connect().await?;
        let payload = serde_json::to_vec(&json!({ "Detach": false, "Tty": tty })).unwrap_or_default();
        let mut req = Self::request("POST", &format!("/exec/{exec_id}/start"), Some((payload, "application/json")))?;
        req.headers_mut().insert("connection", "Upgrade".parse().unwrap());
        req.headers_mut().insert("upgrade", "tcp".parse().unwrap());
        let res = sender.send_request(req).await.map_err(|e| DockerError::transport(e.to_string(), None))?;
        let status = res.status().as_u16();
        if status != 101 {
            let bytes = res.into_body().collect().await.map(|b| b.to_bytes()).unwrap_or_default();
            let text = String::from_utf8_lossy(&bytes).into_owned();
            return Err(DockerError { status, message: if text.is_empty() { "exec failed".into() } else { text }, io: None });
        }
        let upgraded = hyper::upgrade::on(res).await.map_err(|e| DockerError::transport(e.to_string(), None))?;
        Ok(TokioIo::new(upgraded))
    }

    async fn exit_code(&self, exec_id: &str) -> Result<i64, DockerError> {
        let info: Value = self.call("GET", &format!("/exec/{exec_id}/json"), None).await?;
        Ok(info.get("ExitCode").and_then(Value::as_i64).unwrap_or(-1))
    }

    /// Runs a command in a container with a TTY and collects its output (stdout and stderr together).
    /// Defaults in the TS: user `1000:1000`, timeout 30 s.
    pub async fn exec_collect(&self, container: &str, cmd: &[&str], user: &str, timeout: Duration) -> Result<ExecOutput, DockerError> {
        let created: Value = self
            .call("POST", &format!("/containers/{container}/exec"), Some(&json!({ "AttachStdout": true, "AttachStderr": true, "Tty": true, "User": user, "Cmd": cmd })))
            .await?;
        let id = created.get("Id").and_then(Value::as_str).unwrap_or_default().to_string();
        let mut stream = self.exec_stream(&id, true).await?;
        let mut out = Vec::new();
        let _ = tokio::time::timeout(timeout, stream.read_to_end(&mut out)).await;
        drop(stream);
        Ok(ExecOutput { code: self.exit_code(&id).await?, output: String::from_utf8_lossy(&out).into_owned() })
    }

    /// Runs a command in a container, feeding it `input` on stdin (no TTY, so bytes pass untouched), in
    /// /workspace as 1000:1000. Returns the exit code and what it printed (Docker's 8-byte frame headers removed).
    pub async fn exec_input(&self, container: &str, cmd: &[&str], input: Option<Vec<u8>>, timeout: Duration) -> Result<ExecOutput, DockerError> {
        let created: Value = self
            .call(
                "POST",
                &format!("/containers/{container}/exec"),
                Some(&json!({
                    "AttachStdin": input.is_some(), "AttachStdout": true, "AttachStderr": true, "Tty": false,
                    "User": "1000:1000", "WorkingDir": "/workspace", "Cmd": cmd,
                })),
            )
            .await?;
        let id = created.get("Id").and_then(Value::as_str).unwrap_or_default().to_string();
        let stream = self.exec_stream(&id, false).await?;
        let (mut rd, mut wr) = tokio::io::split(stream);
        let mut raw = Vec::new();
        let work = async {
            if let Some(data) = input {
                // Half-close: the command sees the end of its input.
                let _ = wr.write_all(&data).await;
                let _ = wr.shutdown().await;
            }
            let _ = rd.read_to_end(&mut raw).await;
        };
        let _ = tokio::time::timeout(timeout, work).await;
        Ok(ExecOutput { code: self.exit_code(&id).await?, output: String::from_utf8_lossy(&demux(&raw)).into_owned() })
    }
}

/// Removes Docker's 8-byte stream frame headers (stdout and stderr together).
pub fn demux(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut i = 0;
    while i + 8 <= raw.len() {
        let len = u32::from_be_bytes([raw[i + 4], raw[i + 5], raw[i + 6], raw[i + 7]]) as usize;
        let end = (i + 8 + len).min(raw.len());
        out.extend_from_slice(&raw[i + 8..end]);
        i += 8 + len;
    }
    out
}

/// `String(v)` for a JSON value, as the TS error messages print it.
fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { js_string(x) }).collect::<Vec<_>>().join(","),
        other => other.to_string(),
    }
}

/// `encodeURIComponent(JSON.stringify(filters))` for `?filters=` queries.
pub fn filters(v: &Value) -> String {
    const SET: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'!')
        .remove(b'~')
        .remove(b'*')
        .remove(b'\'')
        .remove(b'(')
        .remove(b')');
    percent_encoding::utf8_percent_encode(&v.to_string(), SET).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames() {
        let raw = [&[1u8, 0, 0, 0, 0, 0, 0, 2][..], b"hi", &[2, 0, 0, 0, 0, 0, 0, 1], b"!"].concat();
        assert_eq!(demux(&raw), b"hi!");
        assert_eq!(filters(&json!({ "label": ["a=1"] })), "%7B%22label%22%3A%5B%22a%3D1%22%5D%7D");
    }

    #[tokio::test]
    async fn unreachable_socket() {
        let d = Docker::new("/nonexistent/docker.sock");
        let e = d.call::<Value>("GET", "/version", None).await.unwrap_err();
        assert_eq!(e.status, 0);
        assert_eq!(e.io, Some(std::io::ErrorKind::NotFound));
    }
}

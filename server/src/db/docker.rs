//! Docker calls of the databases group (port of `api/src/db/docker.ts`), on top of the shared client
//! `app.workspace.docker` (crate::workspace::docker::Docker).
//!
//! Errors are the TypeScript's: a refused call is `DbError("Docker: <message>", 502)`, a socket that cannot
//! be reached `DbError("Databases need access to Docker (…)", 503)`. [`DbDocker`] holds a `Docker` client so
//! the built-in file access (db/files.rs) can use the same calls without an `AppState`.

use std::collections::HashMap;
use std::time::Duration;

use bytes::Bytes;
use serde::Deserialize;
use serde_json::{Value, json};

use super::errors::DbError;
use crate::state::AppState;
use crate::workspace::docker::{DEFAULT_TIMEOUT, Docker, DockerError};

#[derive(Debug, Clone, Deserialize)]
pub struct ContainerInfo {
    #[serde(rename = "Id")]
    pub id: String,
    #[serde(rename = "State")]
    pub state: Value,
    #[serde(rename = "Config", default)]
    pub config: Value,
    #[serde(rename = "HostConfig", default)]
    pub host_config: Value,
    #[serde(rename = "NetworkSettings", default)]
    pub network_settings: Value,
}

impl ContainerInfo {
    /// `State.Running`.
    pub fn running(&self) -> bool {
        self.state.get("Running").and_then(Value::as_bool).unwrap_or(false)
    }
    /// `State.OOMKilled`.
    pub fn oom_killed(&self) -> bool {
        self.state.get("OOMKilled").and_then(Value::as_bool).unwrap_or(false)
    }
    /// `State.ExitCode`.
    pub fn exit_code(&self) -> i64 {
        self.state.get("ExitCode").and_then(Value::as_i64).unwrap_or(0)
    }
    /// `State.Error` ("" when none).
    pub fn error(&self) -> String {
        self.state.get("Error").and_then(Value::as_str).unwrap_or_default().to_string()
    }
    /// `HostConfig.Memory` in bytes.
    pub fn memory(&self) -> f64 {
        self.host_config.get("Memory").and_then(Value::as_f64).unwrap_or(0.0)
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct ContainerSummary {
    #[serde(rename = "Names", default, deserialize_with = "null_default")]
    pub names: Vec<String>,
    #[serde(rename = "State", default, deserialize_with = "null_default")]
    pub state: String,
    #[serde(rename = "Labels", default, deserialize_with = "null_default")]
    pub labels: HashMap<String, String>,
}

/// A JSON `null` read as the default value (Docker sends `"Labels": null` for some containers).
fn null_default<'de, D: serde::Deserializer<'de>, T: Default + Deserialize<'de>>(d: D) -> Result<T, D::Error> {
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}

/// `encodeURIComponent`.
pub(crate) fn enc(s: &str) -> String {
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
    percent_encoding::utf8_percent_encode(s, SET).to_string()
}

/// A finished call: status and body.
struct Res {
    status: u16,
    body: Bytes,
}

impl Res {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

/// `dockerError(res)`: Docker's own message (`{message}` when JSON), as a 502.
fn docker_error(res: &Res) -> anyhow::Error {
    let text = res.text();
    let message = match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(o)) => match o.get("message") {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Null) | None => text.clone(),
            Some(other) => other.to_string(),
        },
        _ => text.clone(),
    };
    let message = message.trim();
    let message = if message.is_empty() { format!("status {}", res.status) } else { message.to_string() };
    DbError::new(format!("Docker: {message}"), 502).into()
}

/// A transport error as the TS reported it.
fn transport(e: DockerError) -> anyhow::Error {
    use std::io::ErrorKind;
    match e.io {
        Some(ErrorKind::NotFound | ErrorKind::PermissionDenied) => {
            DbError::new("Databases need access to Docker (mount /var/run/docker.sock into the API container).", 503).into()
        }
        Some(ErrorKind::TimedOut) => anyhow::anyhow!("Docker did not answer in time."),
        _ => anyhow::anyhow!(e.message),
    }
}

/// The databases group's Docker calls over one client.
#[derive(Debug, Clone)]
pub struct DbDocker<'a>(pub &'a Docker);

impl DbDocker<'_> {
    async fn call(&self, method: &str, path: &str, body: Option<Value>, timeout: Duration) -> anyhow::Result<Res> {
        let payload = body.map(|mut b| {
            // Numbers as JSON.stringify prints them: Docker's Go decoder refuses `128.0` for an integer.
            crate::error::js_numbers(&mut b);
            (serde_json::to_vec(&b).unwrap_or_default(), "application/json")
        });
        let (status, body) = self.0.request_raw(method, path, payload, timeout).await.map_err(transport)?;
        Ok(Res { status, body })
    }

    async fn call_raw(&self, method: &str, path: &str, raw: Vec<u8>, content_type: &str) -> anyhow::Result<Res> {
        let (status, body) = self.0.request_raw(method, path, Some((raw, content_type)), DEFAULT_TIMEOUT).await.map_err(transport)?;
        Ok(Res { status, body })
    }

    /// `json(method, path, body, ok)`: the parsed body (null when empty) of a call answered with one of `ok`.
    async fn json(&self, method: &str, path: &str, body: Option<Value>, ok: &[u16]) -> anyhow::Result<Value> {
        let res = self.call(method, path, body, DEFAULT_TIMEOUT).await?;
        if !ok.contains(&res.status) {
            return Err(docker_error(&res));
        }
        if res.body.is_empty() { Ok(Value::Null) } else { Ok(serde_json::from_slice(&res.body)?) }
    }

    pub async fn available(&self) -> bool {
        matches!(self.call("GET", "/_ping", None, Duration::from_secs(3)).await, Ok(r) if r.status == 200)
    }

    pub async fn inspect(&self, name: &str) -> anyhow::Result<Option<ContainerInfo>> {
        let res = self.call("GET", &format!("/containers/{}/json", enc(name)), None, DEFAULT_TIMEOUT).await?;
        if res.status == 404 {
            return Ok(None);
        }
        if res.status != 200 {
            return Err(docker_error(&res));
        }
        Ok(Some(serde_json::from_slice(&res.body)?))
    }

    pub async fn create_container(&self, name: &str, spec: &Value) -> anyhow::Result<()> {
        self.json("POST", &format!("/containers/create?name={}", enc(name)), Some(spec.clone()), &[200, 201, 204, 304]).await.map(|_| ())
    }

    pub async fn start(&self, name: &str) -> anyhow::Result<()> {
        let res = self.call("POST", &format!("/containers/{}/start", enc(name)), None, DEFAULT_TIMEOUT).await?;
        if ![204, 304].contains(&res.status) {
            return Err(docker_error(&res));
        }
        Ok(())
    }

    pub async fn stop(&self, name: &str, seconds: u32) -> anyhow::Result<()> {
        let timeout = Duration::from_secs(u64::from(seconds) + 20);
        let res = self.call("POST", &format!("/containers/{}/stop?t={seconds}", enc(name)), None, timeout).await?;
        if ![204, 304, 404].contains(&res.status) {
            return Err(docker_error(&res));
        }
        Ok(())
    }

    pub async fn update(&self, name: &str, body: &Value) -> anyhow::Result<()> {
        let res = self.call("POST", &format!("/containers/{}/update", enc(name)), Some(body.clone()), DEFAULT_TIMEOUT).await?;
        if res.status != 200 {
            return Err(docker_error(&res));
        }
        Ok(())
    }

    pub async fn remove(&self, name: &str) -> anyhow::Result<()> {
        let res = self.call("DELETE", &format!("/containers/{}?force=true&v=true", enc(name)), None, DEFAULT_TIMEOUT).await?;
        if ![204, 404].contains(&res.status) {
            return Err(docker_error(&res));
        }
        Ok(())
    }

    pub async fn wait(&self, name: &str, timeout: Duration) -> anyhow::Result<i64> {
        let res = self.call("POST", &format!("/containers/{}/wait", enc(name)), None, timeout).await?;
        if res.status != 200 {
            return Err(docker_error(&res));
        }
        let v: Value = serde_json::from_slice(&res.body)?;
        Ok(v.get("StatusCode").and_then(Value::as_i64).unwrap_or(0))
    }

    /// stdout+stderr of a finished container (the multiplexed stream, frame headers removed).
    pub async fn logs(&self, name: &str) -> anyhow::Result<String> {
        let res = self.call("GET", &format!("/containers/{}/logs?stdout=1&stderr=1&tail=200", enc(name)), None, DEFAULT_TIMEOUT).await?;
        if res.status != 200 {
            return Err(docker_error(&res));
        }
        Ok(String::from_utf8_lossy(&crate::workspace::docker::demux(&res.body)).into_owned())
    }

    /// (memory bytes without the inactive file cache, memory limit bytes, pids); None when Docker refuses.
    pub async fn stats(&self, name: &str) -> anyhow::Result<Option<(u64, u64, u64)>> {
        let res = self.call("GET", &format!("/containers/{}/stats?stream=false&one-shot=true", enc(name)), None, Duration::from_secs(8)).await?;
        if res.status != 200 {
            return Ok(None);
        }
        let s: Value = serde_json::from_slice(&res.body)?;
        let num = |p: &str| s.pointer(p).and_then(Value::as_f64).unwrap_or(0.0);
        let memory = (num("/memory_stats/usage") - num("/memory_stats/stats/inactive_file")).max(0.0);
        Ok(Some((memory as u64, num("/memory_stats/limit") as u64, num("/pids_stats/current") as u64)))
    }

    pub async fn list(&self, labels: &[String]) -> anyhow::Result<Vec<ContainerSummary>> {
        let filters = crate::workspace::docker::filters(&json!({ "label": labels }));
        let v = self.json("GET", &format!("/containers/json?all=true&filters={filters}"), None, &[200, 201, 204, 304]).await?;
        if v.is_null() {
            return Ok(Vec::new());
        }
        Ok(serde_json::from_value(v)?)
    }

    pub async fn network_exists(&self, name: &str) -> anyhow::Result<bool> {
        let res = self.call("GET", &format!("/networks/{}", enc(name)), None, DEFAULT_TIMEOUT).await?;
        match res.status {
            404 => Ok(false),
            200 => Ok(true),
            _ => Err(docker_error(&res)),
        }
    }

    pub async fn create_network(&self, name: &str, labels: &HashMap<String, String>) -> anyhow::Result<()> {
        let body = json!({ "Name": name, "Driver": "bridge", "CheckDuplicate": true, "Labels": labels });
        let res = self.call("POST", "/networks/create", Some(body), DEFAULT_TIMEOUT).await?;
        // 409: someone (the workspace) created it at the same moment.
        if ![201, 409].contains(&res.status) {
            return Err(docker_error(&res));
        }
        Ok(())
    }

    pub async fn connect(&self, network: &str, container: &str) -> anyhow::Result<()> {
        let res = self.call("POST", &format!("/networks/{}/connect", enc(network)), Some(json!({ "Container": container })), DEFAULT_TIMEOUT).await?;
        if res.status == 200 {
            return Ok(());
        }
        // Already connected is fine.
        let text = res.text().to_lowercase();
        if res.status == 403 && (text.contains("already exists") || text.contains("already attached")) {
            return Ok(());
        }
        Err(docker_error(&res))
    }

    pub async fn disconnect(&self, network: &str, container: &str) -> anyhow::Result<()> {
        let res =
            self.call("POST", &format!("/networks/{}/disconnect", enc(network)), Some(json!({ "Container": container, "Force": true })), DEFAULT_TIMEOUT).await?;
        if ![200, 404].contains(&res.status) && !res.text().to_lowercase().contains("is not connected") {
            return Err(docker_error(&res));
        }
        Ok(())
    }

    pub async fn remove_volume(&self, name: &str) -> anyhow::Result<()> {
        let res = self.call("DELETE", &format!("/volumes/{}?force=true", enc(name)), None, DEFAULT_TIMEOUT).await?;
        if ![204, 404].contains(&res.status) {
            return Err(docker_error(&res));
        }
        Ok(())
    }

    /// Names of the volumes whose name contains `name`.
    pub async fn list_volumes(&self, name: &str) -> anyhow::Result<Vec<String>> {
        let filters = crate::workspace::docker::filters(&json!({ "name": [name] }));
        let v = self.json("GET", &format!("/volumes?filters={filters}"), None, &[200, 201, 204, 304]).await?;
        Ok(v.get("Volumes")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|v| v.get("Name").and_then(Value::as_str).map(String::from)).collect())
            .unwrap_or_default())
    }

    pub async fn image_exists(&self, image: &str) -> anyhow::Result<bool> {
        Ok(self.call("GET", &format!("/images/{}/json", enc(image)), None, DEFAULT_TIMEOUT).await?.status == 200)
    }

    pub async fn pull(&self, image: &str) -> anyhow::Result<()> {
        let (from, tag) = split_image(image);
        let path = format!("/images/create?fromImage={}&tag={}", enc(&from), enc(&tag));
        let res = self.call("POST", &path, None, Duration::from_secs(15 * 60)).await?;
        if res.status != 200 {
            return Err(docker_error(&res));
        }
        // Errors during a pull arrive inside the progress stream.
        let text = res.text();
        let last = text.trim().split('\n').next_back().unwrap_or_default();
        if let Ok(m) = serde_json::from_str::<Value>(last)
            && let Some(err) = m.get("error").filter(|e| !e.is_null() && *e != &json!(false) && *e != &json!(""))
        {
            let err = err.as_str().map(String::from).unwrap_or_else(|| err.to_string());
            return Err(DbError::new(format!("Docker could not download {image}: {err}"), 502).into());
        }
        Ok(())
    }

    /// Puts a tar archive into a folder of a container (which may be stopped).
    pub async fn put_archive(&self, container: &str, dir: &str, tar: Vec<u8>) -> anyhow::Result<()> {
        let res = self.call_raw("PUT", &format!("/containers/{}/archive?path={}", enc(container), enc(dir)), tar, "application/x-tar").await?;
        if res.status != 200 {
            return Err(docker_error(&res));
        }
        Ok(())
    }

    pub async fn get_archive(&self, container: &str, path: &str) -> anyhow::Result<Option<Vec<u8>>> {
        let res = self.call("GET", &format!("/containers/{}/archive?path={}", enc(container), enc(path)), None, DEFAULT_TIMEOUT).await?;
        match res.status {
            404 => Ok(None),
            200 => Ok(Some(res.body.to_vec())),
            _ => Err(docker_error(&res)),
        }
    }

    /// Runs a command in a running container and returns its output (with a TTY, so one plain stream).
    pub async fn exec(&self, name: &str, cmd: &[&str], timeout: Duration) -> anyhow::Result<String> {
        let created = self
            .json(
                "POST",
                &format!("/containers/{}/exec", enc(name)),
                Some(json!({ "Cmd": cmd, "AttachStdout": true, "AttachStderr": true, "Tty": true })),
                &[200, 201, 204, 304],
            )
            .await?;
        let id = created.get("Id").and_then(Value::as_str).unwrap_or_default();
        let res = self.call("POST", &format!("/exec/{id}/start"), Some(json!({ "Detach": false, "Tty": true })), timeout).await?;
        Ok(res.text())
    }

    /// Runs a short-lived helper container to completion: (exit code, output). The container is removed after.
    pub async fn run_once(&self, name: &str, spec: &Value, timeout: Duration) -> anyhow::Result<(i64, String)> {
        self.remove(name).await?;
        self.create_container(name, spec).await?;
        let result = async {
            self.start(name).await?;
            let code = self.wait(name, timeout).await?;
            Ok((code, self.logs(name).await?))
        }
        .await;
        let _ = self.remove(name).await;
        result
    }
}

/// `image.split(/:(?=[^/]+$)/)` with `tag = 'latest'` when there is none. Quirk kept: every colon with no
/// slash after it splits, and only the first two parts are used.
fn split_image(image: &str) -> (String, String) {
    let cuts: Vec<usize> = image.char_indices().filter(|(i, c)| *c == ':' && i + 1 < image.len() && !image[i + 1..].contains('/')).map(|(i, _)| i).collect();
    let mut parts = Vec::new();
    let mut from = 0;
    for c in cuts {
        parts.push(&image[from..c]);
        from = c + 1;
    }
    parts.push(&image[from..]);
    (parts[0].to_string(), parts.get(1).map(|s| s.to_string()).unwrap_or_else(|| "latest".into()))
}

fn d(app: &AppState) -> DbDocker<'_> {
    DbDocker(&app.workspace.docker)
}

pub async fn available(app: &AppState) -> bool {
    d(app).available().await
}
pub async fn inspect(app: &AppState, name: &str) -> anyhow::Result<Option<ContainerInfo>> {
    d(app).inspect(name).await
}
pub async fn create_container(app: &AppState, name: &str, spec: &Value) -> anyhow::Result<()> {
    d(app).create_container(name, spec).await
}
pub async fn start(app: &AppState, name: &str) -> anyhow::Result<()> {
    d(app).start(name).await
}
pub async fn stop(app: &AppState, name: &str, seconds: u32) -> anyhow::Result<()> {
    d(app).stop(name, seconds).await
}
pub async fn update(app: &AppState, name: &str, body: &Value) -> anyhow::Result<()> {
    d(app).update(name, body).await
}
pub async fn remove(app: &AppState, name: &str) -> anyhow::Result<()> {
    d(app).remove(name).await
}
pub async fn wait(app: &AppState, name: &str, timeout: Duration) -> anyhow::Result<i64> {
    d(app).wait(name, timeout).await
}
pub async fn logs(app: &AppState, name: &str) -> anyhow::Result<String> {
    d(app).logs(name).await
}
/// (memory bytes, memory limit bytes, pids).
pub async fn stats(app: &AppState, name: &str) -> anyhow::Result<Option<(u64, u64, u64)>> {
    d(app).stats(name).await
}
pub async fn list(app: &AppState, labels: &[String]) -> anyhow::Result<Vec<ContainerSummary>> {
    d(app).list(labels).await
}
pub async fn network_exists(app: &AppState, name: &str) -> anyhow::Result<bool> {
    d(app).network_exists(name).await
}
pub async fn create_network(app: &AppState, name: &str, labels: &HashMap<String, String>) -> anyhow::Result<()> {
    d(app).create_network(name, labels).await
}
pub async fn connect(app: &AppState, network: &str, container: &str) -> anyhow::Result<()> {
    d(app).connect(network, container).await
}
pub async fn disconnect(app: &AppState, network: &str, container: &str) -> anyhow::Result<()> {
    d(app).disconnect(network, container).await
}
pub async fn remove_volume(app: &AppState, name: &str) -> anyhow::Result<()> {
    d(app).remove_volume(name).await
}
pub async fn list_volumes(app: &AppState, name: &str) -> anyhow::Result<Vec<String>> {
    d(app).list_volumes(name).await
}
pub async fn image_exists(app: &AppState, image: &str) -> anyhow::Result<bool> {
    d(app).image_exists(image).await
}
pub async fn pull(app: &AppState, image: &str) -> anyhow::Result<()> {
    d(app).pull(image).await
}
pub async fn put_archive(app: &AppState, container: &str, dir: &str, tar: Vec<u8>) -> anyhow::Result<()> {
    d(app).put_archive(container, dir, tar).await
}
pub async fn get_archive(app: &AppState, container: &str, path: &str) -> anyhow::Result<Option<Vec<u8>>> {
    d(app).get_archive(container, path).await
}
/// Default timeout in the TS: 15 s.
pub async fn exec(app: &AppState, name: &str, cmd: &[&str], timeout: Duration) -> anyhow::Result<String> {
    d(app).exec(name, cmd, timeout).await
}
/// Runs a one-off container to completion: (exit code, output). Default timeout in the TS: 120 s.
pub async fn run_once(app: &AppState, name: &str, spec: &Value, timeout: Duration) -> anyhow::Result<(i64, String)> {
    d(app).run_once(name, spec, timeout).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_tags() {
        assert_eq!(split_image("mariadb:11.4"), ("mariadb".into(), "11.4".into()));
        assert_eq!(split_image("alpine"), ("alpine".into(), "latest".into()));
        assert_eq!(split_image("host:5000/img"), ("host:5000/img".into(), "latest".into()));
        assert_eq!(split_image("host:5000/img:1.2"), ("host:5000/img".into(), "1.2".into()));
    }

    #[test]
    fn errors() {
        let res = Res { status: 409, body: Bytes::from_static(br#"{"message":" Conflict. "}"#) };
        let e = docker_error(&res);
        assert_eq!(e.downcast_ref::<DbError>().unwrap(), &DbError::new("Docker: Conflict.", 502));
        let e = docker_error(&Res { status: 500, body: Bytes::new() });
        assert_eq!(e.to_string(), "Docker: status 500");
        let e = transport(DockerError { status: 0, message: "x".into(), io: Some(std::io::ErrorKind::NotFound) });
        assert_eq!(e.downcast_ref::<DbError>().unwrap().status, 503);
        assert_eq!(enc("a b/c:d"), "a%20b%2Fc%3Ad");
    }

    #[test]
    fn summaries() {
        let v: Vec<ContainerSummary> = serde_json::from_str(r#"[{"Names":["/rvw-a-redis"],"State":"running","Labels":null},{"Names":null}]"#).unwrap();
        assert_eq!(v[0].names, vec!["/rvw-a-redis".to_string()]);
        assert!(v[0].labels.is_empty());
        assert!(v[1].names.is_empty() && v[1].state.is_empty());
    }

    #[tokio::test]
    async fn no_socket() {
        let docker = Docker::new("/nonexistent/docker.sock");
        let dd = DbDocker(&docker);
        assert!(!dd.available().await);
        let e = dd.inspect("x").await.unwrap_err();
        assert_eq!(e.downcast_ref::<DbError>().unwrap().status, 503);
    }
}

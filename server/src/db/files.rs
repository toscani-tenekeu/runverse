//! Reading and writing files in a workspace's /workspace folder (port of `api/src/db/files.ts`): env.sh,
//! .env, SQLite databases. The workspace group plugs in its own access with `app.db.set_workspace_files`;
//! the built-in one uses `RV_WS_FILES_DIR`, or Docker's archive API:
//! - `RV_WS_FILES_DIR` set: /workspace of workspace <id> is the folder `<RV_WS_FILES_DIR>/<id>`;
//! - otherwise Docker's archive API: on the workspace container (`RV_WS_CONTAINER`, default `rvw-{id}`) when
//!   it exists, else on a never-started holder container that mounts the workspace volume (`RV_WS_VOLUME`,
//!   default `rvw-{id}`).

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde_json::json;

use super::docker::DbDocker;
use super::errors::fail;
use super::tar::{TarEntry, TarKind, pack, unpack};
use crate::config::{env_number, env_str};
use crate::state::AppState;
use crate::workspace::docker::Docker;

/// File access to /workspace of a workspace. Implemented by the workspace group (straight from disk while
/// the workspace sleeps, through the container while it runs). Implementations hold what they need (a
/// `Docker` clone, paths), not an `AppState`, so there is no reference cycle.
#[async_trait::async_trait]
pub trait WorkspaceFiles: Send + Sync + 'static {
    /// Contents of /workspace/<path>, or None when there is no such file.
    async fn read(&self, id: &str, path: &str) -> anyhow::Result<Option<Vec<u8>>>;
    /// Creates or replaces /workspace/<path> (parent folders are created). `mode`: e.g. 0o644.
    async fn write(&self, id: &str, path: &str, data: Vec<u8>, mode: u32) -> anyhow::Result<()>;
    /// File names directly inside /workspace/<dir> (empty when the folder does not exist).
    async fn list(&self, id: &str, dir: &str) -> anyhow::Result<Vec<String>>;
    async fn remove(&self, id: &str, path: &str) -> anyhow::Result<()>;
    /// A path the API can open directly (SQLite then works on the file in place), if there is one.
    fn local_path(&self, _id: &str, _path: &str) -> Option<PathBuf> {
        None
    }
}

/// `path.posix.normalize`: `.` and `..` resolved, repeated slashes collapsed, a trailing slash kept.
fn normalize(path: &str) -> String {
    if path.is_empty() {
        return ".".into();
    }
    let absolute = path.starts_with('/');
    let trailing = path.ends_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|p| *p != "..") {
                    parts.pop();
                } else if !absolute {
                    parts.push("..");
                }
            }
            s => parts.push(s),
        }
    }
    let mut out = parts.join("/");
    if out.is_empty() && !absolute {
        out = ".".into();
    }
    if trailing && !out.is_empty() {
        out.push('/');
    }
    if absolute { format!("/{out}") } else { out }
}

/// `safe(path)`: the path relative to /workspace, or 400 "That path is outside the workspace.".
fn safe(path: &str) -> anyhow::Result<String> {
    let p = normalize(path).trim_start_matches('/').to_string();
    if p.is_empty() || p.starts_with("..") || p.contains("/../") {
        return fail("That path is outside the workspace.", 400);
    }
    Ok(p)
}

/// `RV_WS_FILES_DIR`: /workspace of workspace <id> is `<root>/<id>`.
struct DirFiles {
    root: PathBuf,
}

impl DirFiles {
    fn at(&self, id: &str, path: &str) -> anyhow::Result<PathBuf> {
        Ok(self.root.join(id).join(safe(path)?))
    }
}

#[async_trait::async_trait]
impl WorkspaceFiles for DirFiles {
    async fn read(&self, id: &str, path: &str) -> anyhow::Result<Option<Vec<u8>>> {
        match tokio::fs::read(self.at(id, path)?).await {
            Ok(data) => Ok(Some(data)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    async fn write(&self, id: &str, path: &str, data: Vec<u8>, mode: u32) -> anyhow::Result<()> {
        use tokio::io::AsyncWriteExt;
        let file = self.at(id, path)?;
        if let Some(parent) = file.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        // Like Node's writeFile: the mode applies when the file is created.
        let mut f = tokio::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(mode).open(&file).await?;
        f.write_all(&data).await?;
        f.flush().await?;
        Ok(())
    }

    async fn list(&self, id: &str, dir: &str) -> anyhow::Result<Vec<String>> {
        let Ok(at) = self.at(id, dir) else { return Ok(Vec::new()) };
        let Ok(mut rd) = tokio::fs::read_dir(at).await else { return Ok(Vec::new()) };
        let mut names = Vec::new();
        while let Ok(Some(e)) = rd.next_entry().await {
            if e.file_type().await.is_ok_and(|t| t.is_file()) {
                names.push(e.file_name().to_string_lossy().into_owned());
            }
        }
        Ok(names)
    }

    async fn remove(&self, id: &str, path: &str) -> anyhow::Result<()> {
        match tokio::fs::remove_file(self.at(id, path)?).await {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        }
    }

    fn local_path(&self, id: &str, path: &str) -> Option<PathBuf> {
        self.at(id, path).ok()
    }
}

/// `{id}` in a name template.
fn template(t: &str, id: &str) -> String {
    t.replace("{id}", id)
}

fn holder_image() -> String {
    env_str("RV_DB_HELPER_IMAGE", "alpine:3.20")
}

fn volume_of(id: &str) -> String {
    template(&env_str("RV_WS_VOLUME", "rvw-{id}"), id)
}

/// Docker's archive API on the workspace container, or on a holder container that mounts the volume.
struct DockerFiles {
    docker: Docker,
}

impl DockerFiles {
    fn d(&self) -> DbDocker<'_> {
        DbDocker(&self.docker)
    }

    /// Prefer the live workspace container; fall back to a holder that only mounts the volume.
    async fn container(&self, id: &str) -> anyhow::Result<String> {
        let ws = template(&env_str("RV_WS_CONTAINER", "rvw-{id}"), id);
        if self.d().inspect(&ws).await?.is_some() {
            return Ok(ws);
        }
        let holder = format!("rvw-{id}-files");
        if self.d().inspect(&holder).await?.is_some() {
            return Ok(holder);
        }
        let image = holder_image();
        if !self.d().image_exists(&image).await? {
            self.d().pull(&image).await?;
        }
        let spec = json!({
            "Image": image, "Cmd": ["true"], "Labels": { "runverse.workspace": id, "runverse.role": "files" },
            "HostConfig": { "Mounts": [{ "Type": "volume", "Source": volume_of(id), "Target": "/workspace" }], "NetworkMode": "none" },
        });
        self.d().create_container(&holder, &spec).await?;
        Ok(holder)
    }
}

#[async_trait::async_trait]
impl WorkspaceFiles for DockerFiles {
    async fn read(&self, id: &str, path: &str) -> anyhow::Result<Option<Vec<u8>>> {
        let p = safe(path)?;
        let Some(tar) = self.d().get_archive(&self.container(id).await?, &format!("/workspace/{p}")).await? else { return Ok(None) };
        Ok(unpack(&tar).into_iter().find(|e| e.kind == TarKind::File).map(|e| e.data))
    }

    async fn write(&self, id: &str, path: &str, data: Vec<u8>, mode: u32) -> anyhow::Result<()> {
        let p = safe(path)?;
        let parts: Vec<&str> = p.split('/').collect();
        let mut entries: Vec<TarEntry> = (1..parts.len())
            .map(|i| TarEntry { name: parts[..i].join("/"), kind: TarKind::Dir, data: Vec::new(), mode: None })
            .collect();
        entries.push(TarEntry { name: p.clone(), kind: TarKind::File, data, mode: Some(mode) });
        let uid = env_number("RV_WS_UID", 1000.0) as u32;
        let gid = env_number("RV_WS_GID", 1000.0) as u32;
        self.d().put_archive(&self.container(id).await?, "/workspace", pack(&entries, uid, gid)).await
    }

    async fn list(&self, id: &str, dir: &str) -> anyhow::Result<Vec<String>> {
        let d = safe(dir)?;
        let Some(tar) = self.d().get_archive(&self.container(id).await?, &format!("/workspace/{d}")).await? else { return Ok(Vec::new()) };
        let base = d.rsplit('/').next().unwrap_or_default().to_string();
        Ok(unpack(&tar)
            .into_iter()
            .filter(|e| e.kind == TarKind::File && e.name.split('/').count() == 2 && e.name.starts_with(&format!("{base}/")))
            .filter_map(|e| e.name.split('/').nth(1).map(String::from))
            .collect())
    }

    async fn remove(&self, id: &str, path: &str) -> anyhow::Result<()> {
        // The archive API cannot delete: a throwaway container with the volume does it.
        let p = safe(path)?;
        let spec = json!({
            "Image": holder_image(), "Cmd": ["rm", "-f", "--", format!("/workspace/{p}")], "Labels": { "runverse.workspace": id },
            "HostConfig": { "Mounts": [{ "Type": "volume", "Source": volume_of(id), "Target": "/workspace" }], "NetworkMode": "none" },
        });
        self.d().run_once(&format!("rvw-{id}-rm"), &spec, Duration::from_secs(30)).await.map(|_| ())
    }
}

/// The built-in access (`RV_WS_FILES_DIR`, else Docker's archive API on the workspace or a holder container).
pub fn builtin() -> Arc<dyn WorkspaceFiles> {
    static IMPL: OnceLock<Arc<dyn WorkspaceFiles>> = OnceLock::new();
    IMPL.get_or_init(|| match std::env::var("RV_WS_FILES_DIR") {
        Ok(root) if !root.is_empty() => Arc::new(DirFiles { root: PathBuf::from(root) }),
        _ => Arc::new(DockerFiles { docker: Docker::from_env() }),
    })
    .clone()
}

/// Removes the never-started holder container of a workspace, if any (it is only a way into the volume;
/// drop it once the workspace container exists).
pub async fn drop_holder(app: &AppState, id: &str) {
    let _ = super::docker::remove(app, &format!("rvw-{id}-files")).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_like_node() {
        assert_eq!(normalize("a//b/./c/"), "a/b/c/");
        assert_eq!(normalize("/a/../../b"), "/b");
        assert_eq!(normalize("a/../.."), "..");
        assert_eq!(normalize("./"), "./");
        assert_eq!(safe("/database/x.sqlite").unwrap(), "database/x.sqlite");
        assert_eq!(safe("a/../.env").unwrap(), ".env");
        assert_eq!(safe("").unwrap(), "."); // Node: normalize("") is "."
        for bad in ["..", "../x", "a/../../x", "/", "..hidden"] {
            assert!(safe(bad).is_err(), "{bad}");
        }
    }

    #[tokio::test]
    async fn dir_files() {
        let root = std::env::temp_dir().join(format!("rv-dbfiles-{}", crate::util::random_hex(6)));
        let f = DirFiles { root: root.clone() };
        assert_eq!(f.read("w1", "database/a.sqlite").await.unwrap(), None);
        assert!(f.list("w1", "database").await.unwrap().is_empty());
        f.write("w1", "database/a.sqlite", b"x".to_vec(), 0o600).await.unwrap();
        f.write("w1", "database/b.db", b"yy".to_vec(), 0o644).await.unwrap();
        tokio::fs::create_dir_all(root.join("w1/database/sub")).await.unwrap();
        assert_eq!(f.read("w1", "database/a.sqlite").await.unwrap(), Some(b"x".to_vec()));
        let mut names = f.list("w1", "database").await.unwrap();
        names.sort();
        assert_eq!(names, vec!["a.sqlite", "b.db"]);
        {
            use std::os::unix::fs::PermissionsExt;
            let m = std::fs::metadata(root.join("w1/database/a.sqlite")).unwrap().permissions().mode();
            assert_eq!(m & 0o077, 0);
        }
        f.remove("w1", "database/a.sqlite").await.unwrap();
        f.remove("w1", "database/a.sqlite").await.unwrap();
        assert_eq!(f.local_path("w1", "database/b.db"), Some(root.join("w1/database/b.db")));
        assert!(f.write("w1", "../escape", vec![], 0o644).await.is_err());
        let _ = std::fs::remove_dir_all(root);
    }
}

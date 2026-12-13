//! Files of a workspace, read and written straight from disk (port of `api/src/workspace/files.ts`).
//! Every path from the browser is relative to the project folder; names are checked, symlinks are not
//! followed out of the project, and every opened file is checked again through /proc/self/fd.

use std::io::Write;
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::runtime::project_dir;
use crate::config::{js_fmt, js_round};

/// A file-system error with the status the route answers (`{ message }`).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct FsError {
    pub status: u16,
    pub message: String,
}

impl FsError {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        FsError { status, message: message.into() }
    }

    /// An unexpected error (not an `FsError` in the TS): logged, then the root error handler's 502.
    fn internal(e: impl std::fmt::Display) -> Self {
        tracing::error!("{e}");
        FsError::new(502, crate::error::INTERNAL_MESSAGE)
    }

    fn outside() -> Self {
        FsError::new(403, "That path leads outside the project.")
    }
}

/// The editor opens files up to 5 MB.
pub const MAX_READ: u64 = 5 * 1024 * 1024;
/// Per folder listing.
pub const MAX_ENTRIES: usize = 3000;
/// Folders that are big and generated: listed only when opened, skipped by "download as zip".
pub const HEAVY: &[&str] = &["node_modules", "vendor", ".venv", "venv", "__pycache__", ".git", ".next", "dist", "build", ".cache", "target", ".svelte-kit", ".nuxt"];
pub const ZIP_SKIP: &[&str] = &["node_modules", "vendor", ".venv", "venv", "__pycache__", ".next", ".cache", ".svelte-kit", ".nuxt"];
/// Most a "download as zip" may hold (file sizes together).
pub const MAX_ZIP: u64 = 500 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryType {
    Dir,
    File,
    Link,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Entry {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: EntryType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub heavy: Option<bool>,
}

/// The body of GET /tree.
#[derive(Debug, Clone, Serialize)]
pub struct Listing {
    pub entries: Vec<Entry>,
    pub truncated: bool,
}

#[derive(Debug, Clone)]
pub struct FileContent {
    pub content: Vec<u8>,
    pub size: u64,
    pub binary: bool,
    /// Modification time, ms since the epoch.
    pub mtime: f64,
}

/// Normalizes a path from the browser ("" is the project folder). Err 400 "Invalid path.".
pub fn clean(path: Option<&str>) -> Result<String, FsError> {
    let p = path.unwrap_or("").replace('\\', "/");
    let p = p.trim_matches('/');
    if p.is_empty() {
        return Ok(String::new());
    }
    // `p.length` in UTF-16 code units.
    if p.encode_utf16().count() > 1024 || p.contains('\0') {
        return Err(FsError::new(400, "Invalid path."));
    }
    if p.split('/').any(|s| s.is_empty() || s == "." || s == ".." || s.encode_utf16().count() > 255) {
        return Err(FsError::new(400, "Invalid path."));
    }
    Ok(p.to_string())
}

fn inside(root: &Path, real: &Path) -> bool {
    real.starts_with(root)
}

fn last_segment(rel: &str) -> &str {
    rel.rsplit('/').next().unwrap_or(rel)
}

fn parent_of(rel: &str) -> &str {
    rel.rfind('/').map_or("", |i| &rel[..i])
}

/// The project folder, resolved. 404 "This workspace has no files." when it is not there.
async fn real_root(project: &Path) -> Result<PathBuf, FsError> {
    tokio::fs::canonicalize(project).await.map_err(|_| FsError::new(404, "This workspace has no files."))
}

/// Absolute path of `rel` in workspace `id`, with its parent folders resolved and checked: `(root, abs)`.
async fn resolve_parent(project: &Path, rel: &str) -> Result<(PathBuf, PathBuf), FsError> {
    let root = real_root(project).await?;
    if rel.is_empty() {
        return Ok((root.clone(), root));
    }
    let parent = tokio::fs::canonicalize(root.join(parent_of(rel))).await.map_err(|_| FsError::new(404, "Folder not found."))?;
    if !inside(&root, &parent) {
        return Err(FsError::outside());
    }
    let abs = parent.join(last_segment(rel));
    Ok((root, abs))
}

/// The real path behind an open file, to check it after opening (what was really opened, after any race).
fn check_fd(root: &Path, fd: RawFd) -> Result<(), FsError> {
    let real = std::fs::read_link(format!("/proc/self/fd/{fd}")).map_err(FsError::internal)?;
    if !inside(root, &real) {
        return Err(FsError::outside());
    }
    Ok(())
}

/// Sort key of `String.prototype.localeCompare` (ICU root collation), approximated: punctuation, then
/// digits, then letters, case-insensitively first; lower case before upper case on a tie.
fn collation_key(name: &str) -> (Vec<(u8, u32)>, Vec<u8>) {
    const PUNCT: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    let primary = name
        .chars()
        .map(|c| {
            if c.is_alphabetic() {
                (3, c.to_lowercase().next().unwrap_or(c) as u32)
            } else if c.is_numeric() {
                (2, c as u32)
            } else if let Some(i) = PUNCT.find(c) {
                (1, i as u32)
            } else {
                (0, c as u32)
            }
        })
        .collect();
    let tertiary = name.chars().map(|c| u8::from(c.is_uppercase())).collect();
    (primary, tertiary)
}

fn locale_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    collation_key(a).cmp(&collation_key(b)).then_with(|| a.cmp(b))
}

pub(crate) async fn list_at(project: &Path, rel: &str) -> Result<Listing, FsError> {
    let (root, abs) = resolve_parent(project, rel).await?;
    let real = tokio::fs::canonicalize(&abs).await.map_err(|_| FsError::new(404, "Folder not found."))?;
    if !inside(&root, &real) {
        return Err(FsError::outside());
    }
    let mut rd = tokio::fs::read_dir(&real).await.map_err(|_| FsError::new(404, "Folder not found."))?;
    let mut dirents = vec![];
    loop {
        match rd.next_entry().await {
            Ok(Some(e)) => {
                let ft = e.file_type().await.ok();
                dirents.push((e.file_name().to_string_lossy().into_owned(), ft));
            }
            Ok(None) => break,
            Err(_) => return Err(FsError::new(404, "Folder not found.")),
        }
    }
    let truncated = dirents.len() > MAX_ENTRIES;
    let mut entries = vec![];
    for (name, ft) in dirents.into_iter().take(MAX_ENTRIES) {
        let Some(ft) = ft else { continue };
        if ft.is_dir() {
            let heavy = HEAVY.contains(&name.as_str()).then_some(true);
            entries.push(Entry { name, kind: EntryType::Dir, size: None, heavy });
        } else if ft.is_symlink() {
            // A link to a folder inside the project behaves like a folder; anything else is shown but not followed.
            let target = tokio::fs::canonicalize(real.join(&name)).await.ok();
            let st = match target {
                Some(t) if inside(&root, &t) => tokio::fs::metadata(&t).await.ok(),
                _ => None,
            };
            let kind = match st {
                Some(s) if s.is_dir() => EntryType::Dir,
                Some(s) if s.is_file() => EntryType::File,
                _ => EntryType::Link,
            };
            entries.push(Entry { name, kind, size: None, heavy: None });
        } else if ft.is_file() {
            entries.push(Entry { name, kind: EntryType::File, size: None, heavy: None });
        }
    }
    entries.sort_by(|a, b| {
        let (ad, bd) = (a.kind == EntryType::Dir, b.kind == EntryType::Dir);
        if ad == bd { locale_cmp(&a.name, &b.name) } else if ad { std::cmp::Ordering::Less } else { std::cmp::Ordering::Greater }
    });
    Ok(Listing { entries, truncated })
}

fn mtime_ms(meta: &std::fs::Metadata) -> f64 {
    use std::os::unix::fs::MetadataExt;
    meta.mtime() as f64 * 1000.0 + meta.mtime_nsec() as f64 / 1e6
}

pub(crate) async fn read_file_at(project: &Path, rel: &str) -> Result<FileContent, FsError> {
    if rel.is_empty() {
        return Err(FsError::new(400, "Pick a file."));
    }
    let (root, abs) = resolve_parent(project, rel).await?;
    let mut f = tokio::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(&abs)
        .await
        .map_err(|_| FsError::new(404, "File not found."))?;
    check_fd(&root, f.as_raw_fd())?;
    let st = f.metadata().await.map_err(FsError::internal)?;
    if !st.is_file() {
        return Err(FsError::new(400, "That is not a file."));
    }
    if st.len() > MAX_READ {
        return Err(FsError::new(
            413,
            format!("This file is too big to open here ({} MB). Use the terminal.", js_fmt(js_round(st.len() as f64 / 1_048_576.0))),
        ));
    }
    let mut content = Vec::with_capacity(st.len() as usize);
    f.read_to_end(&mut content).await.map_err(FsError::internal)?;
    let binary = content[..content.len().min(8000)].contains(&0);
    Ok(FileContent { size: st.len(), binary, mtime: mtime_ms(&st), content })
}

/// mkdir -p for the folders above `rel`, refusing to go through symlinks.
async fn ensure_parents(project: &Path, rel: &str) -> Result<(), FsError> {
    let mut cur = real_root(project).await?;
    let parts: Vec<&str> = rel.split('/').collect();
    for p in &parts[..parts.len().saturating_sub(1)] {
        cur.push(p);
        match tokio::fs::symlink_metadata(&cur).await {
            Ok(st) if st.is_dir() => continue,
            Ok(_) => return Err(FsError::new(400, format!("\u{201c}{p}\u{201d} is not a folder."))),
            Err(_) => {}
        }
        if let Err(e) = tokio::fs::create_dir(&cur).await
            && e.kind() != std::io::ErrorKind::AlreadyExists
        {
            return Err(FsError::new(400, "Could not create the folder."));
        }
    }
    Ok(())
}

fn is_full(e: &std::io::Error) -> bool {
    matches!(e.raw_os_error(), Some(libc::EDQUOT) | Some(libc::ENOSPC))
}

fn full() -> FsError {
    FsError::new(507, "The workspace is full.")
}

/// Returns the new modification time (`{ mtime }`).
pub(crate) async fn write_file_at(project: &Path, rel: &str, data: &[u8]) -> Result<f64, FsError> {
    if rel.is_empty() {
        return Err(FsError::new(400, "Pick a file."));
    }
    ensure_parents(project, rel).await?;
    let (root, abs) = resolve_parent(project, rel).await?;
    if let Ok(existing) = tokio::fs::symlink_metadata(&abs).await
        && !existing.is_file()
    {
        return Err(FsError::new(400, "That is not a file."));
    }
    let mut f = tokio::fs::OpenOptions::new()
        .write(true)
        .create(true)
        // Emptied only once the open file is checked (it could be outside the project after a race).
        .truncate(false)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .mode(0o644)
        .open(&abs)
        .await
        .map_err(|e| if is_full(&e) { full() } else { FsError::new(400, "Could not write that file.") })?;
    check_fd(&root, f.as_raw_fd())?;
    let write_err = |e: std::io::Error| if is_full(&e) { full() } else { FsError::new(500, "Could not write that file.") };
    f.set_len(0).await.map_err(write_err)?;
    f.write_all(data).await.map_err(write_err)?;
    f.flush().await.map_err(write_err)?;
    let st = f.metadata().await.map_err(write_err)?;
    Ok(mtime_ms(&st))
}

pub(crate) async fn make_dir_at(project: &Path, rel: &str) -> Result<(), FsError> {
    if rel.is_empty() {
        return Err(FsError::new(400, "Name the folder."));
    }
    let (_, abs) = resolve_parent(project, rel).await?;
    tokio::fs::create_dir(&abs).await.map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            FsError::new(409, "That already exists.")
        } else {
            FsError::new(400, "Could not create the folder.")
        }
    })
}

pub(crate) async fn move_path_at(project: &Path, from: &str, to: &str) -> Result<(), FsError> {
    if from.is_empty() || to.is_empty() {
        return Err(FsError::new(400, "Pick what to rename."));
    }
    if to == from || to.starts_with(&format!("{from}/")) {
        return Err(FsError::new(400, "A folder can't go inside itself."));
    }
    let (_, a) = resolve_parent(project, from).await?;
    let (_, b) = resolve_parent(project, to).await?;
    if tokio::fs::symlink_metadata(&b).await.is_ok() {
        return Err(FsError::new(409, format!("\u{201c}{to}\u{201d} already exists.")));
    }
    tokio::fs::rename(&a, &b).await.map_err(|_| FsError::new(400, "Could not rename that."))
}

pub(crate) async fn remove_at(project: &Path, rel: &str) -> Result<(), FsError> {
    if rel.is_empty() {
        return Err(FsError::new(400, "The project folder itself can't be deleted."));
    }
    let (_, abs) = resolve_parent(project, rel).await?;
    // Never follows a symlink: a link is removed, not what it points to.
    let r = match tokio::fs::symlink_metadata(&abs).await {
        Err(_) => return Ok(()),
        Ok(st) if st.is_dir() => tokio::fs::remove_dir_all(&abs).await,
        Ok(_) => tokio::fs::remove_file(&abs).await,
    };
    match r {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(FsError::internal(e)),
        _ => Ok(()),
    }
}

/// Streams a zip of `rel` (the whole project when empty) into `out`, skipping [`ZIP_SKIP`] folders.
/// Links are left out. Err (and `out` cut short) on a problem, e.g. 413 past [`MAX_ZIP`].
pub(crate) async fn zip_to_at(project: &Path, rel: &str, mut out: tokio::io::DuplexStream) -> anyhow::Result<()> {
    let (root, abs) = resolve_parent(project, rel).await?;
    let real = tokio::fs::canonicalize(&abs).await?;
    if !inside(&root, &real) {
        return Err(FsError::outside().into());
    }
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(8);
    let job = tokio::task::spawn_blocking(move || zip_blocking(&root, &real, std::io::BufWriter::with_capacity(64 * 1024, ChanWriter(tx))));
    while let Some(chunk) = rx.recv().await {
        out.write_all(&chunk).await?;
    }
    job.await??;
    out.shutdown().await?;
    Ok(())
}

// The workspace's own folder ($WS_ROOT/ws/<id>/project).
pub async fn list(id: &str, rel: &str) -> Result<Listing, FsError> {
    list_at(&project_dir(id), rel).await
}

pub async fn read_file(id: &str, rel: &str) -> Result<FileContent, FsError> {
    read_file_at(&project_dir(id), rel).await
}

pub async fn write_file(id: &str, rel: &str, data: &[u8]) -> Result<f64, FsError> {
    write_file_at(&project_dir(id), rel, data).await
}

pub async fn make_dir(id: &str, rel: &str) -> Result<(), FsError> {
    make_dir_at(&project_dir(id), rel).await
}

pub async fn move_path(id: &str, from: &str, to: &str) -> Result<(), FsError> {
    move_path_at(&project_dir(id), from, to).await
}

pub async fn remove(id: &str, rel: &str) -> Result<(), FsError> {
    remove_at(&project_dir(id), rel).await
}

pub async fn zip_to(id: &str, rel: &str, out: tokio::io::DuplexStream) -> anyhow::Result<()> {
    zip_to_at(&project_dir(id), rel, out).await
}

/// A `Write` that hands its bytes to the async side.
struct ChanWriter(tokio::sync::mpsc::Sender<Vec<u8>>);

impl Write for ChanWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.blocking_send(buf.to_vec()).map_err(|_| std::io::Error::from(std::io::ErrorKind::BrokenPipe))?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn zip_time(meta: &std::fs::Metadata) -> zip::DateTime {
    use chrono::{Datelike, Timelike};
    let Ok(modified) = meta.modified() else { return zip::DateTime::default() };
    let t: chrono::DateTime<chrono::Local> = modified.into();
    zip::DateTime::from_date_and_time(
        u16::try_from(t.year()).unwrap_or(0),
        t.month() as u8,
        t.day() as u8,
        t.hour() as u8,
        t.minute() as u8,
        t.second() as u8,
    )
    .unwrap_or_default()
}

fn zip_blocking<W: Write>(root: &Path, real: &Path, out: W) -> anyhow::Result<()> {
    let mut zip = zip::ZipWriter::new_stream(out);
    let mut total = 0u64;
    zip_walk(root, real, real, &mut zip, &mut total)?;
    let mut inner = zip.finish()?.into_inner();
    inner.flush()?;
    Ok(())
}

fn zip_walk<W: Write>(root: &Path, base: &Path, dir: &Path, zip: &mut zip::ZipWriter<zip::write::StreamWriter<W>>, total: &mut u64) -> anyhow::Result<()> {
    for d in std::fs::read_dir(dir)? {
        let d = d?;
        let full = d.path();
        let ft = d.file_type()?;
        let file_name = d.file_name();
        if ft.is_dir() {
            if !ZIP_SKIP.contains(&file_name.to_string_lossy().as_ref()) {
                zip_walk(root, base, &full, zip, total)?;
            }
            continue;
        }
        if !ft.is_file() {
            continue; // links are left out
        }
        let name = full.strip_prefix(base).unwrap_or(&full).to_string_lossy().into_owned();
        let st = std::fs::symlink_metadata(&full)?;
        *total += st.len();
        if *total > MAX_ZIP {
            return Err(FsError::new(413, "Too big to download as a zip (500 MB max).").into());
        }
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated)
            .compression_level(Some(6))
            .last_modified_time(zip_time(&st));
        zip.start_file(name, options)?;
        let mut f = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(&full)?;
        check_fd(root, f.as_raw_fd())?;
        std::io::copy(&mut f, zip)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_paths() {
        assert_eq!(clean(None).unwrap(), "");
        assert_eq!(clean(Some("/")).unwrap(), "");
        assert_eq!(clean(Some("\\src\\App.jsx/")).unwrap(), "src/App.jsx");
        assert_eq!(clean(Some("//a/b//")).unwrap(), "a/b");
        assert_eq!(clean(Some("a//b")).unwrap_err(), FsError::new(400, "Invalid path."));
        assert!(clean(Some("a/../b")).is_err());
        assert!(clean(Some("./a")).is_err());
        assert!(clean(Some("a\0b")).is_err());
        assert!(clean(Some(&"x".repeat(1025))).is_err());
        assert!(clean(Some(&"x".repeat(256))).is_err());
        assert_eq!(clean(Some(&"x".repeat(255))).unwrap().len(), 255);
    }

    #[test]
    fn sorts_like_locale_compare() {
        let mut names = vec!["b", "B", "a", "_x", "10", "2", "Zeta", "alpha"];
        names.sort_by(|a, b| locale_cmp(a, b));
        assert_eq!(names, ["_x", "10", "2", "a", "alpha", "b", "B", "Zeta"]);
    }

    #[test]
    fn listing_json() {
        let l = Listing {
            entries: vec![
                Entry { name: "node_modules".into(), kind: EntryType::Dir, size: None, heavy: Some(true) },
                Entry { name: "a.txt".into(), kind: EntryType::File, size: None, heavy: None },
            ],
            truncated: false,
        };
        assert_eq!(
            serde_json::to_string(&l).unwrap(),
            r#"{"entries":[{"name":"node_modules","type":"dir","heavy":true},{"name":"a.txt","type":"file"}],"truncated":false}"#
        );
    }

    #[test]
    fn zips_a_folder() {
        use std::io::Read as _;
        let base = std::env::temp_dir().join(format!("rv-zip-{}", crate::util::random_hex(6)));
        std::fs::create_dir_all(base.join("src")).unwrap();
        std::fs::create_dir_all(base.join("node_modules/x")).unwrap();
        std::fs::write(base.join("src/a.txt"), "hello hello hello").unwrap();
        std::fs::write(base.join("node_modules/x/i.js"), "skip").unwrap();
        std::os::unix::fs::symlink("src/a.txt", base.join("link")).unwrap();
        let root = std::fs::canonicalize(&base).unwrap();
        let mut buf = vec![];
        zip_blocking(&root, &root, &mut buf).unwrap();
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(buf)).unwrap();
        assert_eq!(archive.len(), 1);
        let mut f = archive.by_name("src/a.txt").unwrap();
        let mut s = String::new();
        f.read_to_string(&mut s).unwrap();
        assert_eq!(s, "hello hello hello");
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[tokio::test]
    async fn file_operations() {
        let base = std::env::temp_dir().join(format!("rv-files-{}", crate::util::random_hex(6)));
        let project = base.join("project");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(base.join("secret"), "outside").unwrap();
        let p = project.as_path();

        assert_eq!(list_at(&base.join("nope"), "").await.unwrap_err().status, 404);
        let mtime = write_file_at(p, "src/deep/a.txt", b"hello").await.unwrap();
        assert!(mtime > 0.0);
        let f = read_file_at(p, "src/deep/a.txt").await.unwrap();
        assert_eq!((f.content.as_slice(), f.size, f.binary), (&b"hello"[..], 5, false));
        write_file_at(p, "bin", &[1, 0, 2]).await.unwrap();
        assert!(read_file_at(p, "bin").await.unwrap().binary);
        assert_eq!(read_file_at(p, "").await.unwrap_err(), FsError::new(400, "Pick a file."));
        assert_eq!(read_file_at(p, "src").await.unwrap_err(), FsError::new(400, "That is not a file."));
        assert_eq!(read_file_at(p, "missing").await.unwrap_err(), FsError::new(404, "File not found."));
        assert_eq!(write_file_at(p, "bin/x", b"").await.unwrap_err(), FsError::new(400, "\u{201c}bin\u{201d} is not a folder."));

        // Links: out of the project is refused, inside behaves like its target.
        std::os::unix::fs::symlink(base.join("secret"), project.join("out")).unwrap();
        std::os::unix::fs::symlink("src", project.join("src-link")).unwrap();
        assert_eq!(read_file_at(p, "out").await.unwrap_err().status, 403);
        assert_eq!(list_at(p, "out/x").await.unwrap_err().status, 403);
        assert!(write_file_at(p, "out", b"x").await.is_err());
        assert_eq!(std::fs::read_to_string(base.join("secret")).unwrap(), "outside");
        assert_eq!(read_file_at(p, "src-link/deep/a.txt").await.unwrap().content, b"hello");

        make_dir_at(p, "node_modules").await.unwrap();
        assert_eq!(make_dir_at(p, "node_modules").await.unwrap_err(), FsError::new(409, "That already exists."));
        let l = list_at(p, "").await.unwrap();
        let names: Vec<(&str, &EntryType)> = l.entries.iter().map(|e| (e.name.as_str(), &e.kind)).collect();
        assert_eq!(
            names,
            [("node_modules", &EntryType::Dir), ("src", &EntryType::Dir), ("src-link", &EntryType::Dir), ("bin", &EntryType::File), ("out", &EntryType::Link)]
        );
        assert_eq!(l.entries[0].heavy, Some(true));

        assert_eq!(move_path_at(p, "src", "src/x").await.unwrap_err(), FsError::new(400, "A folder can't go inside itself."));
        assert_eq!(move_path_at(p, "bin", "src").await.unwrap_err(), FsError::new(409, "\u{201c}src\u{201d} already exists."));
        move_path_at(p, "bin", "src/bin2").await.unwrap();
        assert!(project.join("src/bin2").exists());
        remove_at(p, "out").await.unwrap();
        assert!(base.join("secret").exists());
        remove_at(p, "src").await.unwrap();
        assert!(!project.join("src").exists());
        remove_at(p, "src").await.unwrap();
        assert_eq!(remove_at(p, "").await.unwrap_err().status, 400);
        std::fs::remove_dir_all(&base).unwrap();
    }
}

//! Minimal tar archives for Docker's archive API (port of `api/src/db/tar.ts`): just enough ustar to move a
//! few files in and out of a container. Written by hand, byte for byte like the TypeScript, so the headers
//! (mode, owner, mtime, checksum) are the same.

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TarKind {
    File,
    Dir,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TarEntry {
    pub name: String,
    pub kind: TarKind,
    pub data: Vec<u8>,
    pub mode: Option<u32>,
}

/// `Buffer.write(s, at, len, 'utf8')`: at most `len` bytes, never half a character.
fn put(h: &mut [u8], s: &str, at: usize, len: usize) {
    let mut end = s.len().min(len);
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    h[at..at + end].copy_from_slice(&s.as_bytes()[..end]);
}

/// `n.toString(8).padStart(len - 1, '0') + '\0'`.
fn oct(n: u64, len: usize) -> String {
    format!("{n:0>width$o}\0", width = len - 1)
}

fn header(name: &str, size: usize, kind: &TarKind, mode: u32, uid: u32, gid: u32) -> [u8; 512] {
    let mut h = [0u8; 512];
    let mut name = name.to_string();
    let mut prefix = String::new();
    if name.len() > 100 {
        // `name.lastIndexOf('/', 154)`. Quirk kept: without a slash the TS cuts at -1, so the prefix is the name
        // minus its last character and the (truncated) name field holds the whole name.
        let upto = name.char_indices().map(|(i, _)| i).take_while(|i| *i <= 154).last().unwrap_or(0);
        let window_end = name[upto..].chars().next().map(|c| upto + c.len_utf8()).unwrap_or(name.len());
        match name[..window_end].rfind('/') {
            Some(cut) => {
                prefix = name[..cut].to_string();
                name = name[cut + 1..].to_string();
            }
            None => {
                let last = name.char_indices().last().map(|(i, _)| i).unwrap_or(0);
                prefix = name[..last].to_string();
            }
        }
    }
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    put(&mut h, &name, 0, 100);
    put(&mut h, &oct(mode as u64, 8), 100, 8);
    put(&mut h, &oct(uid as u64, 8), 108, 8);
    put(&mut h, &oct(gid as u64, 8), 116, 8);
    put(&mut h, &oct(size as u64, 12), 124, 12);
    put(&mut h, &oct(now, 12), 136, 12);
    h[148..156].fill(b' ');
    put(&mut h, if *kind == TarKind::Dir { "5" } else { "0" }, 156, 1);
    put(&mut h, "ustar\0", 257, 6);
    put(&mut h, "00", 263, 2);
    put(&mut h, &prefix, 345, 155);
    let sum: u64 = h.iter().map(|b| *b as u64).sum();
    put(&mut h, &format!("{sum:0>6o}\0 "), 148, 8);
    h
}

/// `pack(entries, uid, gid)`: a ustar archive (folders carry no data; default modes 0755 and 0644).
pub fn pack(entries: &[TarEntry], uid: u32, gid: u32) -> Vec<u8> {
    let mut out = Vec::new();
    for e in entries {
        let data: &[u8] = if e.kind == TarKind::Dir { &[] } else { &e.data };
        let mode = e.mode.unwrap_or(if e.kind == TarKind::Dir { 0o755 } else { 0o644 });
        out.extend_from_slice(&header(&e.name, data.len(), &e.kind, mode, uid, gid));
        out.extend_from_slice(data);
        let pad = (512 - data.len() % 512) % 512;
        out.resize(out.len() + pad, 0);
    }
    out.resize(out.len() + 1024, 0);
    out
}

/// Text up to its first NUL (`toString('utf8').replace(/\0.*$/s, '')`).
fn until_nul(bytes: &[u8]) -> String {
    let s = String::from_utf8_lossy(bytes).into_owned();
    match s.find('\0') {
        Some(i) => s[..i].to_string(),
        None => s,
    }
}

fn field(h: &[u8], at: usize, len: usize) -> String {
    until_nul(&h[at..at + len])
}

/// `parseInt(s, 8)`: the leading octal digits, None (NaN) when there are none.
fn parse_octal(s: &str) -> Option<usize> {
    let digits: String = s.chars().take_while(|c| ('0'..='7').contains(c)).collect();
    if digits.is_empty() { None } else { usize::from_str_radix(&digits, 8).ok() }
}

/// `unpack(tar)`: the files and folders of an archive (GNU long names followed, pax headers skipped).
pub fn unpack(tar: &[u8]) -> Vec<TarEntry> {
    let mut out = Vec::new();
    let mut long_name: Option<String> = None;
    let mut i = 0usize;
    while i + 512 <= tar.len() {
        let h = &tar[i..i + 512];
        if h.iter().all(|b| *b == 0) {
            break;
        }
        let size_field = field(h, 124, 12);
        let size_field = size_field.trim();
        // `parseInt(s.trim() || '0', 8)`; a size that is not a number ends the walk after this entry (NaN in the TS).
        let size = if size_field.is_empty() { Some(0) } else { parse_octal(size_field) };
        let flag = field(h, 156, 1);
        let prefix = field(h, 345, 155);
        let mut name = long_name.take().unwrap_or_else(|| if prefix.is_empty() { field(h, 0, 100) } else { format!("{prefix}/{}", field(h, 0, 100)) });
        let start = i + 512;
        let data = match size {
            Some(n) => &tar[start..(start + n).min(tar.len())],
            None => &[][..],
        };
        let next = size.map(|n| i + 512 + n.div_ceil(512) * 512);
        if flag == "L" {
            // GNU long name
            long_name = Some(until_nul(data));
        } else if flag != "x" && flag != "g" {
            // (pax headers are skipped)
            if let Some(rest) = name.strip_prefix("./") {
                name = rest.to_string();
            }
            if flag == "5" {
                let name = name.strip_suffix('/').unwrap_or(&name).to_string();
                out.push(TarEntry { name, kind: TarKind::Dir, data: Vec::new(), mode: None });
            } else if flag == "0" || flag.is_empty() || flag == "7" {
                out.push(TarEntry { name, kind: TarKind::File, data: data.to_vec(), mode: None });
            }
        }
        match next {
            Some(n) => i = n,
            None => break,
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(name: &str, data: &[u8]) -> TarEntry {
        TarEntry { name: name.into(), kind: TarKind::File, data: data.to_vec(), mode: None }
    }

    #[test]
    fn round_trip() {
        let entries = vec![
            TarEntry { name: "database".into(), kind: TarKind::Dir, data: vec![], mode: None },
            file("database/database.sqlite", &[1, 2, 3]),
            TarEntry { name: ".runverse/env.sh".into(), kind: TarKind::File, data: b"export A='1'\n".to_vec(), mode: Some(0o600) },
        ];
        let tar = pack(&entries, 1000, 1000);
        assert_eq!(tar.len() % 512, 0);
        let back = unpack(&tar);
        assert_eq!(back.len(), 3);
        assert_eq!(back[0].kind, TarKind::Dir);
        assert_eq!(back[1].data, vec![1, 2, 3]);
        assert_eq!(back[2].name, ".runverse/env.sh");
    }

    #[test]
    fn headers_match_ustar() {
        let tar = pack(&[TarEntry { name: "a.txt".into(), kind: TarKind::File, data: b"hi".to_vec(), mode: Some(0o600) }], 1000, 1000);
        assert_eq!(&tar[100..108], b"0000600\0");
        assert_eq!(&tar[108..116], b"0001750\0");
        assert_eq!(&tar[124..136], b"00000000002\0");
        assert_eq!(&tar[257..263], b"ustar\0");
        // The checksum covers the header with spaces in the checksum field.
        let mut h = tar[..512].to_vec();
        h[148..156].fill(b' ');
        let sum: u64 = h.iter().map(|b| *b as u64).sum();
        assert_eq!(field(&tar, 148, 8), format!("{sum:0>6o}"));
        // The tar crate reads it.
        let mut a = ::tar::Archive::new(&tar[..]);
        let mut e = a.entries().unwrap().next().unwrap().unwrap();
        assert_eq!(e.path().unwrap().to_str().unwrap(), "a.txt");
        let mut s = String::new();
        std::io::Read::read_to_string(&mut e, &mut s).unwrap();
        assert_eq!(s, "hi");
    }

    #[test]
    fn long_names_use_the_prefix() {
        let name = format!("{}/{}", "d".repeat(80), "f".repeat(60));
        let back = unpack(&pack(&[file(&name, b"x")], 0, 0));
        assert_eq!(back[0].name, name);
    }

    #[test]
    fn reads_tar_crate_archives() {
        let mut b = ::tar::Builder::new(Vec::new());
        let long = format!("./{}/x.db", "n".repeat(120));
        let mut h = ::tar::Header::new_gnu();
        h.set_size(4);
        h.set_mode(0o644);
        b.append_data(&mut h, &long, &b"data"[..]).unwrap();
        let mut d = ::tar::Header::new_gnu();
        d.set_entry_type(::tar::EntryType::Directory);
        d.set_size(0);
        b.append_data(&mut d, "dir/", &[][..]).unwrap();
        let tar = b.into_inner().unwrap();
        let back = unpack(&tar);
        assert_eq!(back[0].name, long.trim_start_matches("./"));
        assert_eq!(back[0].data, b"data");
        assert_eq!(back[1], TarEntry { name: "dir".into(), kind: TarKind::Dir, data: vec![], mode: None });
    }
}

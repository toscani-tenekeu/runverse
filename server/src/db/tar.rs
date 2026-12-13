//! Minimal tar archives for Docker's archive API (port of `api/src/db/tar.ts`). The `tar` crate may be used.
#![allow(unused_variables)]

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

pub fn pack(entries: &[TarEntry], uid: u32, gid: u32) -> Vec<u8> {
    todo!("port of db/tar.ts:pack")
}

pub fn unpack(tar: &[u8]) -> Vec<TarEntry> {
    todo!("port of db/tar.ts:unpack")
}

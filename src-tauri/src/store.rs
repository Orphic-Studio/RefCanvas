//! Registry of every file the open canvas refers to.

use crate::classify::{classify, ext_of};
use serde::Serialize;
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
    time::SystemTime,
};

/// Embedded files up to this size are copied when added, so the canvas no longer
/// depends on the original. Bigger ones are read from their original path on save.
const STAGE_LIMIT: u64 = 64 * 1024 * 1024;

#[derive(Clone, Debug)]
pub enum Data {
    /// Read from `link_path`.
    Link,
    /// A file in the session's staging folder.
    File(PathBuf),
    /// A range inside the open canvas file.
    Doc(Span),
}

#[derive(Clone, Copy, Debug)]
pub struct Span {
    pub offset: u64,
    /// Length of the content itself.
    pub len: u64,
    /// Stored as base64 chunks (web page canvases, see webpage.rs) instead of plain bytes.
    pub b64: bool,
}

#[derive(Clone, Debug)]
pub struct Asset {
    pub id: String,
    pub name: String,
    pub ext: String,
    pub kind: String,
    pub mime: String,
    pub size: u64,
    pub embedded: bool,
    pub link_path: Option<PathBuf>,
    pub data: Data,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

#[derive(Clone)]
pub enum Thumb {
    Mem(Arc<Vec<u8>>),
    Doc(Span),
}

#[derive(Serialize, Clone, Debug)]
pub struct AssetInfo {
    pub id: String,
    pub name: String,
    pub ext: String,
    pub kind: String,
    pub mime: String,
    pub size: u64,
    pub embedded: bool,
    pub missing: bool,
    pub path: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

#[derive(Default)]
pub struct Inner {
    pub assets: HashMap<String, Asset>,
    pub thumbs: HashMap<String, Thumb>,
    pub doc: Option<PathBuf>,
    /// Network servers the user has agreed to contact. See `unc_host`.
    pub trusted_hosts: Vec<String>,
}

/// Size and time of a file when its pages were made, and the PDF asset holding them.
type PagesOf = ((u64, Option<SystemTime>), String);

pub struct Store {
    pub inner: RwLock<Inner>,
    /// See pages.rs. By the id of the original asset.
    pub pages: Mutex<HashMap<String, PagesOf>>,
    pub staging: PathBuf,
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// The server of a `\\server\share` path. Merely checking whether such a path exists
/// makes Windows sign in to that server, so a canvas received from someone else must not
/// trigger it without the user's consent.
pub fn unc_host(p: &Path) -> Option<String> {
    let s = p.to_string_lossy().replace('/', "\\");
    let rest = s.strip_prefix("\\\\")?;
    let rest = match rest.get(..4) {
        Some(r) if r.eq_ignore_ascii_case("?\\UN") => rest.get(6..)?,
        Some(r) if r.starts_with("?\\") || r.starts_with(".\\") => {
            // \\?\C:\... is a local path; anything else in the device namespace is refused.
            let local = rest.as_bytes().get(3) == Some(&b':');
            return if local { None } else { Some(rest.to_lowercase()) };
        }
        _ => rest,
    };
    Some(rest.split(['\\', '@']).next().unwrap_or("").to_lowercase())
}

/// A name that is safe to create on disk.
pub fn safe_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let mut s: String = base
        .chars()
        .map(|c| if c.is_control() || "<>:\"|?*".contains(c) { '_' } else { c })
        .take(150)
        .collect();
    s = s.trim().trim_end_matches('.').to_string();
    if s.is_empty() {
        s = "file".into();
    }
    s
}

impl Inner {
    pub fn trusts(&self, p: &Path) -> bool {
        unc_host(p).map_or(true, |h| self.trusted_hosts.contains(&h))
    }

    pub fn trust(&mut self, p: &Path) {
        if let Some(h) = unc_host(p) {
            if !self.trusted_hosts.contains(&h) {
                self.trusted_hosts.push(h);
            }
        }
    }

    pub fn info(&self, a: &Asset) -> AssetInfo {
        let missing = match &a.data {
            Data::Link => !a.link_path.as_ref().is_some_and(|p| self.trusts(p) && p.exists()),
            Data::File(p) => !p.exists(),
            Data::Doc(_) => false,
        };
        AssetInfo {
            id: a.id.clone(),
            name: a.name.clone(),
            ext: a.ext.clone(),
            kind: a.kind.clone(),
            mime: a.mime.clone(),
            size: a.size,
            embedded: a.embedded,
            missing,
            path: a.link_path.as_ref().map(|p| p.to_string_lossy().into_owned()),
            width: a.width,
            height: a.height,
        }
    }

    /// Open a (file, start, length) view of a range of the canvas or a file on disk.
    pub fn open(&self, a: &Asset) -> io::Result<Slice> {
        match &a.data {
            Data::Link => {
                let p = a.link_path.as_ref().ok_or(io::ErrorKind::NotFound)?;
                if !self.trusts(p) {
                    return Err(io::ErrorKind::PermissionDenied.into());
                }
                Slice::whole(p)
            }
            Data::File(p) => Slice::whole(p),
            Data::Doc(s) => self.open_doc(*s),
        }
    }

    pub fn open_doc(&self, s: Span) -> io::Result<Slice> {
        let doc = self.doc.as_ref().ok_or(io::ErrorKind::NotFound)?;
        Slice::new(File::open(doc)?, s)
    }

    /// The asset's real file on disk, when it has one.
    pub fn disk_path(&self, a: &Asset) -> Option<PathBuf> {
        match &a.data {
            Data::Link => a.link_path.clone().filter(|p| self.trusts(p)),
            Data::File(p) => Some(p.clone()),
            Data::Doc(_) => None,
        }
    }
}

/// A readable window over part of a file.
pub struct Slice {
    file: File,
    start: u64,
    pub len: u64,
    pos: u64,
    b64: bool,
}

impl Slice {
    pub fn new(mut file: File, s: Span) -> io::Result<Self> {
        file.seek(SeekFrom::Start(s.offset))?;
        Ok(Self { file, start: s.offset, len: s.len, pos: 0, b64: s.b64 })
    }
    pub fn whole(p: &Path) -> io::Result<Self> {
        let file = File::open(p)?;
        let len = file.metadata()?.len();
        Self::new(file, Span { offset: 0, len, b64: false })
    }
    pub fn read_range(&mut self, from: u64, len: u64) -> io::Result<Vec<u8>> {
        self.seek(SeekFrom::Start(from))?;
        let mut buf = Vec::with_capacity(len.min(self.len) as usize);
        self.by_ref().take(len).read_to_end(&mut buf)?;
        Ok(buf)
    }
}

impl Read for Slice {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let left = self.len.saturating_sub(self.pos);
        if left == 0 {
            return Ok(0);
        }
        let n = buf.len().min(left.min(usize::MAX as u64) as usize);
        let n = if self.b64 {
            crate::webpage::read_at(&mut self.file, self.start, self.pos, &mut buf[..n])?
        } else {
            self.file.read(&mut buf[..n])?
        };
        self.pos += n as u64;
        Ok(n)
    }
}

impl Seek for Slice {
    fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
        let p = match to {
            SeekFrom::Start(n) => n as i64,
            SeekFrom::End(n) => self.len as i64 + n,
            SeekFrom::Current(n) => self.pos as i64 + n,
        };
        if p < 0 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        self.pos = p as u64;
        if !self.b64 {
            self.file.seek(SeekFrom::Start(self.start + self.pos))?;
        }
        Ok(self.pos)
    }
}

impl Store {
    /// `staging` must exist before files are added.
    pub fn new(staging: PathBuf) -> Self {
        Self { inner: RwLock::new(Inner::default()), pages: Mutex::default(), staging }
    }

    pub fn get(&self, id: &str) -> Option<Asset> {
        self.inner.read().unwrap().assets.get(id).cloned()
    }

    pub fn info(&self, id: &str) -> Option<AssetInfo> {
        let g = self.inner.read().unwrap();
        g.assets.get(id).map(|a| g.info(a))
    }

    fn staged_path(&self, id: &str, ext: &str) -> PathBuf {
        let ext: String = ext.chars().filter(|c| c.is_ascii_alphanumeric()).take(12).collect();
        self.staging.join(if ext.is_empty() { id.to_string() } else { format!("{id}.{ext}") })
    }

    /// Register a file the user picked. Its network server, if any, becomes trusted.
    pub fn add_path(&self, path: &Path, embed: bool) -> io::Result<AssetInfo> {
        let path = std::path::absolute(path)?;
        let meta = fs::metadata(&path)?;
        let embed = embed && meta.is_file();
        {
            let mut g = self.inner.write().unwrap();
            g.trust(&path);
            let known = g.assets.values().find(|a| a.embedded == embed && a.link_path.as_deref() == Some(&path));
            if let Some(a) = known {
                // Embedded copies are snapshots: reuse one only if the file still looks the same.
                if !embed || a.size == meta.len() {
                    return Ok(g.info(a));
                }
            }
        }
        let name = path.file_name().unwrap_or(path.as_os_str()).to_string_lossy().into_owned();
        let ext = if meta.is_dir() { String::new() } else { ext_of(&name) };
        let (kind, mime) = classify(&ext);
        let (width, height) = if kind == "image" { crate::thumbs::dimensions(&path) } else { None }.unzip();
        let mut a = Asset {
            id: new_id(),
            name,
            ext,
            kind: kind.into(),
            mime: if meta.is_dir() { "inode/directory".into() } else { mime.into() },
            size: if meta.is_dir() { 0 } else { meta.len() },
            embedded: embed,
            link_path: Some(path),
            data: Data::Link,
            width,
            height,
        };
        if embed {
            self.stage(&mut a)?;
        }
        let mut g = self.inner.write().unwrap();
        let info = g.info(&a);
        g.assets.insert(a.id.clone(), a);
        Ok(info)
    }

    /// Copy a small linked file aside so that the embedded copy is safe right away.
    fn stage(&self, a: &mut Asset) -> io::Result<()> {
        if let (Data::Link, Some(p)) = (&a.data, &a.link_path) {
            if a.size <= STAGE_LIMIT {
                let to = self.staged_path(&a.id, &a.ext);
                a.size = fs::copy(p, &to)?;
                a.data = Data::File(to);
            }
        }
        Ok(())
    }

    pub fn add_bytes(&self, name: &str, bytes: &[u8]) -> io::Result<AssetInfo> {
        self.add_staged(name, |to| fs::write(to, bytes))
    }

    /// Take over a file made in the staging folder.
    pub fn add_file(&self, name: &str, file: &Path) -> io::Result<AssetInfo> {
        self.add_staged(name, |to| fs::rename(file, to))
    }

    fn add_staged(&self, name: &str, put: impl FnOnce(&Path) -> io::Result<()>) -> io::Result<AssetInfo> {
        let name = safe_name(name);
        let ext = ext_of(&name);
        let (kind, mime) = classify(&ext);
        let id = new_id();
        let path = self.staged_path(&id, &ext);
        put(&path)?;
        let (width, height) = if kind == "image" { crate::thumbs::dimensions(&path) } else { None }.unzip();
        let a = Asset {
            id: id.clone(),
            name,
            ext,
            kind: kind.into(),
            mime: mime.into(),
            size: fs::metadata(&path)?.len(),
            embedded: true,
            link_path: None,
            data: Data::File(path),
            width,
            height,
        };
        let mut g = self.inner.write().unwrap();
        let info = g.info(&a);
        g.assets.insert(id, a);
        Ok(info)
    }

    pub fn embed(&self, id: &str) -> io::Result<AssetInfo> {
        let mut a = self.get(id).ok_or(io::ErrorKind::NotFound)?;
        if !a.embedded && a.mime != "inode/directory" {
            // Fails here, rather than on save, when the file is gone.
            a.size = self.inner.read().unwrap().open(&a)?.len;
            a.embedded = true;
            self.stage(&mut a)?;
        }
        self.replace(a)
    }

    /// Turn an embedded asset back into a link. If its original is gone the content is
    /// written to `export_to`, which becomes the linked file.
    pub fn unembed(&self, id: &str, export_to: Option<PathBuf>) -> io::Result<AssetInfo> {
        let mut a = self.get(id).ok_or(io::ErrorKind::NotFound)?;
        if a.embedded {
            if let Some(to) = export_to {
                self.export(&a, &to)?;
                a.name = to.file_name().unwrap_or_default().to_string_lossy().into_owned();
                a.link_path = Some(to);
            }
            let g = self.inner.read().unwrap();
            if !a.link_path.as_ref().is_some_and(|p| g.trusts(p) && p.is_file()) {
                return Err(io::ErrorKind::NotFound.into());
            }
            drop(g);
            a.embedded = false;
            a.data = Data::Link;
        }
        self.replace(a)
    }

    /// Point a linked asset at a new location chosen by the user.
    pub fn relink(&self, id: &str, path: &Path) -> io::Result<AssetInfo> {
        let mut a = self.get(id).ok_or(io::ErrorKind::NotFound)?;
        let meta = fs::metadata(path)?;
        a.name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
        a.ext = ext_of(&a.name);
        let (kind, mime) = classify(&a.ext);
        a.kind = kind.into();
        a.mime = if meta.is_dir() { "inode/directory".into() } else { mime.into() };
        a.size = if meta.is_dir() { 0 } else { meta.len() };
        a.link_path = Some(path.to_path_buf());
        a.embedded = false;
        a.data = Data::Link;
        (a.width, a.height) = if kind == "image" { crate::thumbs::dimensions(path) } else { None }.unzip();
        let mut g = self.inner.write().unwrap();
        g.trust(path);
        g.thumbs.remove(id);
        drop(g);
        self.replace(a)
    }

    fn replace(&self, a: Asset) -> io::Result<AssetInfo> {
        let mut g = self.inner.write().unwrap();
        let info = g.info(&a);
        g.assets.insert(a.id.clone(), a);
        Ok(info)
    }

    pub fn export(&self, a: &Asset, to: &Path) -> io::Result<()> {
        let mut src = self.inner.read().unwrap().open(a)?;
        let mut out = File::create(to)?;
        io::copy(&mut src, &mut out)?;
        Ok(())
    }

    /// A real file other programs can open; embedded content is extracted to a temp copy.
    pub fn openable_path(&self, id: &str) -> io::Result<PathBuf> {
        let a = self.get(id).ok_or(io::ErrorKind::NotFound)?;
        if let Data::Link = a.data {
            let g = self.inner.read().unwrap();
            return g.disk_path(&a).filter(|p| p.exists()).ok_or(io::ErrorKind::NotFound.into());
        }
        let dir = self.staging.join("open").join(&a.id);
        fs::create_dir_all(&dir)?;
        let to = dir.join(safe_name(&a.name));
        // Keep an existing copy: another program may have it open.
        if !to.exists() {
            self.export(&a, &to)?;
        }
        Ok(to)
    }

    pub fn thumb(&self, id: &str) -> Option<Arc<Vec<u8>>> {
        let g = self.inner.read().unwrap();
        match g.thumbs.get(id)? {
            Thumb::Mem(b) => Some(b.clone()),
            Thumb::Doc(s) => g.open_doc(*s).ok()?.read_range(0, s.len).ok().map(Arc::new),
        }
    }

    pub fn put_thumb(&self, id: &str, bytes: Vec<u8>) -> Arc<Vec<u8>> {
        let b = Arc::new(bytes);
        let mut g = self.inner.write().unwrap();
        if g.assets.contains_key(id) {
            g.thumbs.insert(id.into(), Thumb::Mem(b.clone()));
        }
        b
    }

    pub fn clear(&self) {
        let mut g = self.inner.write().unwrap();
        g.assets.clear();
        g.thumbs.clear();
        g.doc = None;
    }
}

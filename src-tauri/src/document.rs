//! Reading and writing canvas files.
//!
//! A canvas is either a web page with everything embedded (see webpage.rs) or a
//! `.refcanvas` file, which is a ZIP archive:
//!   canvas.json        items, view and the list of assets
//!   assets/<id>.<ext>  embedded files, stored uncompressed so ranges can be served in place
//!   thumbs/<id>        a thumbnail for each asset that has one, linked files included

use crate::{
    classify::{classify, ext_of},
    store::{unc_host, Asset, AssetInfo, Data, Slice, Span, Store, Thumb},
    thumbs::{self, Gate},
    webpage::{self, PageWriter},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, BufReader, BufWriter, Read, Write},
    path::{Path, PathBuf},
};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

type Res<T> = Result<T, String>;

const MAX_JSON: u64 = 256 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
struct SavedAsset {
    id: String,
    name: String,
    size: u64,
    embedded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    rel: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    dir: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    height: Option<u32>,
    /// Only in web pages, whose viewer has no file type table of its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mime: Option<String>,
}

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Serialize, Deserialize)]
struct Manifest {
    version: u32,
    #[serde(default)]
    view: Value,
    items: Vec<Value>,
    #[serde(default)]
    assets: Vec<SavedAsset>,
}

#[derive(Serialize)]
pub struct Opened {
    pub path: String,
    pub view: Value,
    pub items: Vec<Value>,
    pub assets: Vec<AssetInfo>,
    /// Network servers this canvas links to that the user has not approved yet.
    pub hosts: Vec<String>,
}

#[derive(Serialize)]
pub struct Saved {
    pub path: String,
    /// Names of files that should have been embedded but could not be read.
    pub unreadable: Vec<String>,
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn is_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// Asset ids referenced by an item.
fn refs(item: &Value) -> impl Iterator<Item = &str> {
    ["asset", "icon", "pdf"].into_iter().filter_map(|k| item.get(k)?.as_str())
}

#[derive(Clone, Copy)]
struct Entry {
    span: Span,
    /// Position in the archive when the entry is compressed and cannot be read in place.
    packed: Option<usize>,
}

/// Where everything is inside a canvas file.
struct Index {
    assets: HashMap<String, Entry>,
    thumbs: HashMap<String, Entry>,
    json: Option<Entry>,
    zip: Option<ZipArchive<BufReader<File>>>,
}

impl Index {
    fn read(path: &Path) -> Res<Self> {
        let mut x = Self { assets: HashMap::new(), thumbs: HashMap::new(), json: None, zip: None };
        if let Some(page) = webpage::read_index(path) {
            for (name, (offset, len)) in page {
                x.add(&name, Entry { span: Span { offset, len, b64: true }, packed: None });
            }
            return Ok(x);
        }
        let mut z = ZipArchive::new(BufReader::new(File::open(path).map_err(err)?)).map_err(err)?;
        for i in 0..z.len() {
            let f = z.by_index_raw(i).map_err(err)?;
            let span = Span { offset: f.data_start().ok_or("bad entry")?, len: f.size(), b64: false };
            let packed = (f.compression() != CompressionMethod::Stored).then_some(i);
            x.add(&f.name().map_err(err)?, Entry { span, packed });
        }
        x.zip = Some(z);
        Ok(x)
    }

    fn add(&mut self, name: &str, e: Entry) {
        if name == "canvas.json" {
            self.json = Some(e);
        } else if let Some(rest) = name.strip_prefix("assets/") {
            self.assets.insert(rest.split('.').next().unwrap_or(rest).into(), e);
        } else if let Some(id) = name.strip_prefix("thumbs/") {
            self.thumbs.insert(id.into(), e);
        }
    }

    fn reader<'a>(&'a mut self, path: &Path, e: Entry) -> Res<Box<dyn Read + 'a>> {
        match (e.packed, &mut self.zip) {
            (Some(i), Some(z)) => Ok(Box::new(z.by_index(i).map_err(err)?)),
            _ => Ok(Box::new(Slice::new(File::open(path).map_err(err)?, e.span).map_err(err)?)),
        }
    }
}

fn is_page(path: &Path) -> bool {
    matches!(ext_of(&path.to_string_lossy()).as_str(), "html" | "htm")
}

/// Whether a file is a canvas, judged by its content.
pub fn is_canvas(path: &Path) -> bool {
    Index::read(path).is_ok_and(|x| x.json.is_some())
}

pub fn open(store: &Store, path: &Path) -> Res<Opened> {
    let path = std::path::absolute(path).map_err(err)?;
    let mut index = Index::read(&path)?;
    let manifest: Manifest = {
        let e = index.json.ok_or("not a canvas")?;
        let mut s = String::new();
        index.reader(&path, e)?.take(MAX_JSON).read_to_string(&mut s).map_err(err)?;
        serde_json::from_str(&s).map_err(err)?
    };
    if manifest.version != 1 {
        return Err("version".into());
    }

    let base = path.parent().unwrap_or(Path::new("")).to_path_buf();
    let mut assets = HashMap::new();
    let mut found = HashMap::new();

    let mut trusted = store.inner.read().unwrap().trusted_hosts.clone();
    // The canvas itself was opened by the user from this server.
    trusted.extend(unc_host(&path));
    let mut hosts: Vec<String> = Vec::new();

    for s in manifest.assets {
        if !is_id(&s.id) {
            continue;
        }
        let ext = if s.dir { String::new() } else { ext_of(&s.name) };
        let (kind, mime) = classify(&ext);
        let mut size = s.size;
        let abs = s.path.map(PathBuf::from).filter(|p| p.is_absolute());
        // A sibling file wins, so a folder moved together with its canvas keeps working.
        let rel = s.rel.map(|r| base.join(r)).and_then(|p| std::path::absolute(p).ok());
        let mut link_path = abs.clone();
        if let Some(r) = rel {
            let ok = unc_host(&r).map_or(true, |h| trusted.contains(&h));
            if ok && r.exists() {
                link_path = Some(r);
            }
        }
        let data = if s.embedded {
            match index.assets.get(&s.id).copied() {
                Some(e) => {
                    size = e.span.len;
                    if e.packed.is_none() {
                        Data::Doc(e.span)
                    } else {
                        // Archives rebuilt by other tools may be compressed; unpack those entries.
                        let to = store.staging.join(format!("{}.{}", s.id, if ext.is_empty() { "bin" } else { &ext }));
                        let mut out = File::create(&to).map_err(err)?;
                        io::copy(&mut index.reader(&path, e)?, &mut out).map_err(err)?;
                        Data::File(to)
                    }
                }
                None => Data::Link,
            }
        } else {
            if let Some(h) = link_path.as_ref().and_then(|p| unc_host(p)) {
                if !trusted.contains(&h) && !hosts.contains(&h) {
                    hosts.push(h);
                }
            }
            Data::Link
        };
        if let Some(e) = index.thumbs.get(&s.id).filter(|e| e.packed.is_none()) {
            found.insert(s.id.clone(), Thumb::Doc(e.span));
        }
        assets.insert(
            s.id.clone(),
            Asset {
                id: s.id,
                name: s.name,
                ext,
                kind: kind.into(),
                mime: if s.dir { "inode/directory".into() } else { mime.into() },
                size,
                embedded: s.embedded,
                link_path,
                data,
                width: s.width,
                height: s.height,
            },
        );
    }

    let mut g = store.inner.write().unwrap();
    g.assets = assets;
    g.thumbs = found;
    g.doc = Some(path.clone());
    g.trusted_hosts = trusted;
    let infos = g.assets.values().map(|a| g.info(a)).collect();
    Ok(Opened {
        path: path.to_string_lossy().into_owned(),
        view: manifest.view,
        items: manifest.items,
        assets: infos,
        hosts,
    })
}

/// Write the canvas; the file name decides the format. With `copy` the result is a separate
/// file and the open canvas stays where it is.
pub fn save(store: &Store, gate: &Gate, path: &Path, view: Value, items: Vec<Value>, copy: bool) -> Res<Saved> {
    let path = std::path::absolute(path).map_err(err)?;
    let base = path.parent().ok_or("bad path")?.to_path_buf();
    let used: HashSet<String> = items.iter().flat_map(refs).map(String::from).collect();
    let mut list: Vec<Asset> = {
        let g = store.inner.read().unwrap();
        used.iter().filter_map(|id| g.assets.get(id).cloned()).collect()
    };
    list.sort_by(|a, b| a.id.cmp(&b.id));
    let page = is_page(&path);
    // Writing a copy over the open canvas would invalidate every offset into it.
    let copy = copy && store.inner.read().unwrap().doc.as_deref() != Some(&path);

    // Make the missing thumbnails first, on several threads.
    let next = std::sync::atomic::AtomicUsize::new(0);
    std::thread::scope(|s| {
        for _ in 0..4 {
            s.spawn(|| loop {
                let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let Some(a) = list.get(i) else { break };
                thumbs::get_or_make(store, gate, &a.id);
            });
        }
    });

    let tmp = base.join(format!(".{}.tmp", crate::store::new_id()));
    let result = (|| -> Res<Vec<String>> {
        let unreadable = if page {
            let title = path.file_stem().unwrap_or_default().to_string_lossy().into_owned();
            write_page(store, &tmp, &title, view, items, &list)?
        } else {
            write(store, &tmp, &base, view, items, &list)?
        };
        if copy {
            fs::rename(&tmp, &path).map_err(err)?;
        } else {
            commit(store, &tmp, &path, &used)?;
        }
        Ok(unreadable)
    })();
    match result {
        Ok(unreadable) => Ok(Saved { path: path.to_string_lossy().into_owned(), unreadable }),
        Err(e) => {
            let _ = fs::remove_file(&tmp);
            Err(e)
        }
    }
}

fn write(store: &Store, tmp: &Path, base: &Path, view: Value, items: Vec<Value>, list: &[Asset]) -> Res<Vec<String>> {
    let mut z = ZipWriter::new(BufWriter::with_capacity(1 << 20, File::create(tmp).map_err(err)?));
    let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    let mut unreadable = Vec::new();
    let mut saved = Vec::with_capacity(list.len());
    for a in list {
        if a.embedded {
            let src = store.inner.read().unwrap().open(a);
            match src {
                Ok(mut src) => {
                    let name = if a.ext.is_empty() { format!("assets/{}", a.id) } else { format!("assets/{}.{}", a.id, a.ext) };
                    z.start_file(name, stored.large_file(src.len >= u32::MAX as u64)).map_err(err)?;
                    io::copy(&mut src, &mut z).map_err(err)?;
                }
                Err(_) => unreadable.push(a.name.clone()),
            }
        }
        if let Some(t) = store.thumb(&a.id) {
            z.start_file(format!("thumbs/{}", a.id), stored).map_err(err)?;
            z.write_all(&t).map_err(err)?;
        }
        saved.push(SavedAsset {
            id: a.id.clone(),
            name: a.name.clone(),
            size: a.size,
            embedded: a.embedded,
            path: a.link_path.as_ref().map(|p| p.to_string_lossy().into_owned()),
            rel: a
                .link_path
                .as_ref()
                .and_then(|p| pathdiff::diff_paths(p, base))
                .filter(|p| p.is_relative())
                .map(|p| p.to_string_lossy().into_owned()),
            dir: a.mime == "inode/directory",
            width: a.width,
            height: a.height,
            kind: None,
            mime: None,
        });
    }
    let json = serde_json::to_vec(&Manifest { version: 1, view, items, assets: saved }).map_err(err)?;
    z.start_file("canvas.json", SimpleFileOptions::default().compression_method(CompressionMethod::Deflated)).map_err(err)?;
    z.write_all(&json).map_err(err)?;
    let mut w = z.finish().map_err(err)?;
    w.flush().map_err(err)?;
    w.get_ref().sync_all().map_err(err)?;
    Ok(unreadable)
}

/// Write a self-contained web page. Linked files are embedded too, and their paths are left
/// out: the page is meant for other people, and paths reveal user and folder names.
fn write_page(store: &Store, tmp: &Path, title: &str, view: Value, items: Vec<Value>, list: &[Asset]) -> Res<Vec<String>> {
    let mut w = PageWriter::new(File::create(tmp).map_err(err)?, title).map_err(err)?;
    let mut unreadable = Vec::new();
    let mut saved = Vec::with_capacity(list.len());
    for a in list {
        if let Some(t) = store.thumb(&a.id) {
            w.put(&format!("thumbs/{}", a.id), &mut t.as_slice()).map_err(err)?;
        }
        let dir = a.mime == "inode/directory";
        let mut embedded = false;
        if !dir {
            let src = store.inner.read().unwrap().open(a);
            match src {
                Ok(mut src) => {
                    w.put(&format!("assets/{}", a.id), &mut src).map_err(err)?;
                    embedded = true;
                }
                Err(_) => unreadable.push(a.name.clone()),
            }
        }
        saved.push(SavedAsset {
            id: a.id.clone(),
            name: a.name.clone(),
            size: a.size,
            embedded,
            path: None,
            rel: None,
            dir,
            width: a.width,
            height: a.height,
            kind: Some(a.kind.clone()),
            mime: Some(a.mime.clone()),
        });
    }
    // Illustrator files are their own PDF.
    if list.iter().any(|a| a.kind == "pdf") || items.iter().any(|i| i.get("pdf").is_some()) {
        w.put("engine/pdf", &mut &webpage::PDF_ENGINE[..]).map_err(err)?;
    }
    let json = serde_json::to_vec(&Manifest { version: 1, view, items, assets: saved }).map_err(err)?;
    w.put("canvas.json", &mut json.as_slice()).map_err(err)?;
    w.finish().map_err(err)?;
    Ok(unreadable)
}

/// Swap the new file in and repoint everything that was being read from the old one.
fn commit(store: &Store, tmp: &Path, path: &Path, used: &HashSet<String>) -> Res<()> {
    // Dropped at once: an open handle would block the rename.
    let Index { assets, thumbs, .. } = Index::read(tmp)?;
    let mut g = store.inner.write().unwrap();

    // Deleted items can still come back through undo, so keep their embedded data around.
    let orphans: Vec<Asset> = g
        .assets
        .values()
        .filter(|a| !used.contains(&a.id) && matches!(a.data, Data::Doc(_)))
        .cloned()
        .collect();
    for a in orphans {
        let to = store.staging.join(format!("{}.{}", a.id, if a.ext.is_empty() { "bin" } else { &a.ext }));
        let mut src = g.open(&a).map_err(err)?;
        io::copy(&mut src, &mut File::create(&to).map_err(err)?).map_err(err)?;
        g.assets.get_mut(&a.id).unwrap().data = Data::File(to);
    }
    let lost: Vec<(String, Span)> = g
        .thumbs
        .iter()
        .filter_map(|(id, t)| match t {
            Thumb::Doc(s) if !thumbs.contains_key(id) => Some((id.clone(), *s)),
            _ => None,
        })
        .collect();
    for (id, span) in lost {
        let b = g.open_doc(span).and_then(|mut s| s.read_range(0, span.len)).map_err(err)?;
        g.thumbs.insert(id, Thumb::Mem(b.into()));
    }

    fs::rename(tmp, path).map_err(err)?;

    g.doc = Some(path.to_path_buf());
    let g = &mut *g;
    for a in g.assets.values_mut().filter(|a| a.embedded) {
        if let Some(e) = assets.get(&a.id) {
            if let Data::File(p) = &a.data {
                let _ = fs::remove_file(p);
            }
            a.data = Data::Doc(e.span);
            a.size = e.span.len;
        }
    }
    for (id, t) in g.thumbs.iter_mut() {
        if let Some(e) = thumbs.get(id) {
            *t = Thumb::Doc(e.span);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{protocol, store::new_id};
    use serde_json::json;
    use tauri::http::Request;

    struct Env {
        dir: PathBuf,
        store: Store,
        gate: Gate,
    }
    impl Env {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("refcanvas-test-{}", new_id()));
            fs::create_dir_all(dir.join("staging")).unwrap();
            Self { store: Store::new(dir.join("staging")), gate: Gate::new(2), dir }
        }
        fn file(&self, name: &str, bytes: &[u8]) -> PathBuf {
            let p = self.dir.join(name);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, bytes).unwrap();
            p
        }
        fn image(&self, name: &str, w: u32, h: u32) -> PathBuf {
            let p = self.dir.join(name);
            image::RgbImage::from_fn(w, h, |x, y| image::Rgb([x as u8, y as u8, 90])).save(&p).unwrap();
            p
        }
        fn get(&self, uri: &str, range: Option<&str>) -> (u16, Vec<u8>) {
            let mut r = Request::builder().uri(format!("refasset://localhost/{uri}"));
            if let Some(v) = range {
                r = r.header("range", v);
            }
            let resp = protocol::handle(&self.store, &self.gate, &r.body(Vec::new()).unwrap());
            (resp.status().as_u16(), resp.into_body())
        }
        fn save(&self, path: &Path, ids: &[&str]) -> Saved {
            let items = ids.iter().map(|id| json!({"id": format!("i{id}"), "asset": id})).collect();
            save(&self.store, &self.gate, path, json!({"x": 1, "y": 2, "z": 0.5}), items, false).unwrap()
        }
        fn share(&self, path: &Path, ids: &[&str]) -> Saved {
            let items = ids.iter().map(|id| json!({"id": format!("i{id}"), "asset": id})).collect();
            save(&self.store, &self.gate, path, json!({"x": 1, "y": 2, "z": 0.5}), items, true).unwrap()
        }
    }
    impl Drop for Env {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn pattern(n: usize) -> Vec<u8> {
        (0..n).map(|i| (i * 7 % 251) as u8).collect()
    }

    #[test]
    fn round_trip_linked_and_embedded() {
        let e = Env::new();
        let data = pattern(300_000);
        let emb = e.store.add_path(&e.file("movie.mp4", &data), true).unwrap();
        let lnk = e.store.add_path(&e.image("photo.png", 1600, 900), false).unwrap();
        assert_eq!((lnk.width, lnk.height), (Some(1600), Some(900)));
        let doc = e.dir.join("a.refcanvas");
        e.save(&doc, &[&emb.id, &lnk.id]);

        // The embedded copy must survive the original's deletion.
        fs::remove_file(e.dir.join("movie.mp4")).unwrap();
        e.store.clear();
        let o = open(&e.store, &doc).unwrap();
        assert_eq!(o.items.len(), 2);
        assert_eq!(o.view["z"], 0.5);
        assert!(o.assets.iter().all(|a| !a.missing));
        assert_eq!(e.get(&format!("asset/{}", emb.id), None), (200, data.clone()));
        assert_eq!(
            e.get(&format!("asset/{}", emb.id), Some("bytes=1000-1999")),
            (206, data[1000..2000].to_vec())
        );
        assert_eq!(e.get(&format!("asset/{}", emb.id), Some("bytes=-10")).1, data[data.len() - 10..]);
        assert_eq!(e.get(&format!("asset/{}", emb.id), Some("bytes=300000-")).0, 416);
    }

    #[test]
    fn missing_link_keeps_its_thumbnail_and_can_be_relinked() {
        let e = Env::new();
        let p = e.image("photo.png", 1000, 500);
        let a = e.store.add_path(&p, false).unwrap();
        let doc = e.dir.join("a.refcanvas");
        e.save(&doc, &[&a.id]);
        let moved = e.dir.join("moved.png");
        fs::rename(&p, &moved).unwrap();
        e.store.clear();
        let o = open(&e.store, &doc).unwrap();
        assert!(o.assets[0].missing);
        assert_eq!(e.get(&format!("asset/{}", a.id), None).0, 404);
        let (code, thumb) = e.get(&format!("thumb/{}", a.id), None);
        assert_eq!(code, 200);
        let t = image::load_from_memory(&thumb).unwrap();
        assert_eq!((t.width(), t.height()), (512, 256));
        assert!(!e.store.relink(&a.id, &moved).unwrap().missing);
        assert_eq!(e.get(&format!("asset/{}", a.id), None).0, 200);
    }

    #[test]
    fn folder_moved_with_its_canvas_still_resolves() {
        let e = Env::new();
        let a = e.store.add_path(&e.file("proj/refs/n.txt", b"hello"), false).unwrap();
        e.save(&e.dir.join("proj/a.refcanvas"), &[&a.id]);
        e.store.clear();
        fs::rename(e.dir.join("proj"), e.dir.join("other")).unwrap();
        open(&e.store, &e.dir.join("other/a.refcanvas")).unwrap();
        assert_eq!(e.get(&format!("asset/{}", a.id), None), (200, b"hello".to_vec()));
    }

    #[test]
    fn saving_over_the_open_file_and_restoring_deleted_items() {
        let e = Env::new();
        let (d1, d2) = (pattern(50_000), pattern(70_001));
        let a = e.store.add_bytes("a.bin", &d1).unwrap();
        let b = e.store.add_bytes("b.bin", &d2).unwrap();
        let doc = e.dir.join("a.refcanvas");
        e.save(&doc, &[&a.id, &b.id]);
        // `a` was deleted by the user; offsets shift and its bytes leave the file.
        e.save(&doc, &[&b.id]);
        assert_eq!(e.get(&format!("asset/{}", b.id), None), (200, d2.clone()));
        assert_eq!(e.get(&format!("asset/{}", a.id), None), (200, d1.clone()));
        // Undo brought it back.
        e.save(&doc, &[&a.id, &b.id]);
        e.store.clear();
        assert_eq!(open(&e.store, &doc).unwrap().assets.len(), 2);
        assert_eq!(e.get(&format!("asset/{}", a.id), None), (200, d1));
        assert_eq!(e.get(&format!("asset/{}", b.id), None), (200, d2));
        let left: Vec<_> = fs::read_dir(&e.dir).unwrap().map(|f| f.unwrap().file_name()).collect();
        assert!(!left.iter().any(|n| n.to_string_lossy().ends_with(".tmp")), "{left:?}");
    }

    #[test]
    fn web_page_holds_everything_and_opens_in_the_app() {
        let e = Env::new();
        let small = pattern(100_001);
        // Long enough to be cut into several elements.
        let big = pattern(webpage::CHUNK as usize * 2 + 12_345);
        let a = e.store.add_path(&e.file("secret-folder/a.bin", &small), false).unwrap();
        let b = e.store.add_path(&e.file("secret-folder/b.mp4", &big), false).unwrap();
        let empty = e.store.add_path(&e.file("empty.txt", b""), false).unwrap();
        let pic = e.store.add_path(&e.image("photo.png", 1000, 500), false).unwrap();
        let ids = [a.id.as_str(), &b.id, &empty.id, &pic.id];
        let page = e.dir.join("My <board> & co.html".replace(['<', '>'], "_"));
        assert!(e.share(&page, &ids).unreadable.is_empty());
        // Sharing leaves the open canvas as it was.
        assert!(e.store.inner.read().unwrap().doc.is_none());
        assert!(!e.store.info(&a.id).unwrap().embedded);

        let text = fs::read_to_string(&page).unwrap();
        assert!(text.starts_with("<!DOCTYPE html>") && text.contains("<title>My _board_ &amp; co</title>"));
        fs::remove_dir_all(e.dir.join("secret-folder")).unwrap();
        e.store.clear();
        assert!(is_canvas(&page));
        let o = open(&e.store, &page).unwrap();
        assert!(o.assets.iter().all(|a| a.embedded && !a.missing && a.path.is_none()));
        assert_eq!(e.get(&format!("asset/{}", a.id), None), (200, small));
        assert_eq!(e.get(&format!("asset/{}", empty.id), None), (200, vec![]));
        assert_eq!(e.get(&format!("thumb/{}", pic.id), None).0, 200);
        let c = webpage::CHUNK as usize;
        for (s, t) in [(0, 9), (1, 1), (c - 5, c + 7), (c, c + 100_000), (2 * c - 1, 2 * c), (big.len() - 4, big.len() - 1)] {
            let got = e.get(&format!("asset/{}", b.id), Some(&format!("bytes={s}-{t}")));
            assert!(got == (206, big[s..=t].to_vec()), "range {s}-{t}");
        }
        assert!(e.get(&format!("asset/{}", b.id), None).1 == big);

        // It can be saved again in either format.
        e.save(&page, &ids);
        assert!(e.get(&format!("asset/{}", b.id), None).1 == big);
        e.save(&e.dir.join("back.refcanvas"), &ids);
        fs::remove_file(&page).unwrap();
        assert!(e.get(&format!("asset/{}", b.id), None).1 == big);
    }

    #[test]
    fn web_page_does_not_leak_paths() {
        let e = Env::new();
        let a = e.store.add_path(&e.file("secret-folder/a.txt", b"x"), true).unwrap();
        let page = e.dir.join("p.html");
        e.share(&page, &[&a.id]);
        let mut index = Index::read(&page).unwrap();
        let entry = index.json.unwrap();
        let mut s = String::new();
        index.reader(&page, entry).unwrap().read_to_string(&mut s).unwrap();
        assert!(s.contains("a.txt") && !s.contains("secret-folder"), "{s}");
    }

    #[test]
    fn ordinary_or_damaged_pages_are_not_canvases() {
        let e = Env::new();
        assert!(!is_canvas(&e.file("a.html", b"<html><body>hello</body></html>")));
        assert!(!is_canvas(&e.file("b.html", b"")));
        let huge = format!("{}<!--refcanvas:{:016x}:{:016x}-->\n", "x".repeat(200), 5, u64::MAX);
        assert!(!is_canvas(&e.file("c.html", huge.as_bytes())));
    }

    #[test]
    fn embed_then_unembed() {
        let e = Env::new();
        let p = e.file("n.txt", b"abc");
        let a = e.store.add_path(&p, false).unwrap();
        assert!(e.store.embed(&a.id).unwrap().embedded);
        assert!(!e.store.unembed(&a.id, None).unwrap().embedded);
        e.store.embed(&a.id).unwrap();
        fs::remove_file(&p).unwrap();
        assert!(e.store.unembed(&a.id, None).is_err());
        let out = e.dir.join("out.txt");
        assert!(!e.store.unembed(&a.id, Some(out.clone())).unwrap().embedded);
        assert_eq!(fs::read(out).unwrap(), b"abc");
    }

    #[test]
    fn unapproved_network_links_are_not_touched() {
        let e = Env::new();
        let doc = e.dir.join("a.refcanvas");
        let mut z = ZipWriter::new(File::create(&doc).unwrap());
        z.start_file("canvas.json", SimpleFileOptions::default()).unwrap();
        let m = json!({"version": 1, "items": [], "assets": [
            {"id": "aa", "name": "x.png", "size": 1, "embedded": false, "path": "\\\\evil.example\\s\\x.png"},
            {"id": "../b", "name": "y.png", "size": 1, "embedded": false, "path": "C:\\y.png"}]});
        z.write_all(m.to_string().as_bytes()).unwrap();
        z.finish().unwrap();
        let o = open(&e.store, &doc).unwrap();
        assert_eq!(o.hosts, ["evil.example"]);
        assert_eq!(o.assets.len(), 1);
        assert!(o.assets[0].missing);
        assert_eq!(e.get("asset/aa", None).0, 404);
        assert_eq!(e.get("thumb/aa", None).0, 404);
    }

    #[test]
    fn recognizes_network_paths() {
        let h = |s: &str| unc_host(Path::new(s));
        assert_eq!(h(r"C:\a\b"), None);
        assert_eq!(h(r"\\?\C:\a"), None);
        assert_eq!(h(r"\\Srv\share\a").as_deref(), Some("srv"));
        assert_eq!(h("//srv/share").as_deref(), Some("srv"));
        assert_eq!(h(r"\\srv@8080\DavWWWRoot").as_deref(), Some("srv"));
        assert_eq!(h(r"\\?\UNC\srv\share").as_deref(), Some("srv"));
        assert!(h(r"\\.\pipe\x").is_some());
    }

    #[test]
    fn a_failed_open_leaves_the_current_canvas_alone() {
        let e = Env::new();
        let a = e.store.add_bytes("a.txt", b"keep").unwrap();
        let bad = e.file("bad.refcanvas", b"not a zip");
        assert!(open(&e.store, &bad).is_err());
        assert_eq!(e.get(&format!("asset/{}", a.id), None), (200, b"keep".to_vec()));
    }
}

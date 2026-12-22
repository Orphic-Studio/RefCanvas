//! The `.html` form of a canvas: one page holding a viewer and every file, so that it opens
//! in any browser without the app, and can still be edited by the app.
//!
//! Each file is stored as base64 text in hidden `<refcanvas-data>` elements. (Data in
//! `<script>` elements works too, but Windows Defender analyses each one as a program, which
//! held up the first opening of a 100 MB page by seven seconds.) A file is cut into fixed-size chunks, one element each, because
//! browsers limit the length of a string. All sizes are fixed, so the app can serve any
//! byte range straight from the page. The page ends with an index and a fixed-length footer
//! pointing to it.

use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    collections::HashMap,
    fs::File,
    io::{self, BufWriter, Read, Seek, SeekFrom, Write},
    path::Path,
};

/// Raw bytes per element. A multiple of 3, so every chunk encodes without padding but the last.
pub const CHUNK: u64 = 24 * 1024 * 1024;
const SEPARATOR: &str = r#"</refcanvas-data><refcanvas-data data-n="">"#;
const FOOTER_LEN: usize = 51;

const VIEWER: &str = include_str!("../viewer/viewer.html");
/// The PDF engine, added only to canvases that contain a PDF.
pub const PDF_ENGINE: &[u8] = include_bytes!("../viewer/pdf.bin");

fn footer(offset: u64, len: u64) -> String {
    format!("<!--refcanvas:{offset:016x}:{len:016x}-->\n")
}

/// Offset in the page of the base64 group that holds raw byte `pos`, relative to the start.
pub fn encoded_offset(pos: u64) -> u64 {
    let (chunk, rest) = (pos / CHUNK, pos % CHUNK);
    chunk * (CHUNK / 3 * 4 + SEPARATOR.len() as u64) + rest / 3 * 4
}

/// Read decoded bytes at `pos` of a file that starts at `start` in the page.
pub fn read_at(file: &mut File, start: u64, pos: u64, buf: &mut [u8]) -> io::Result<usize> {
    let skip = (pos % 3) as usize;
    let room = (CHUNK - pos % CHUNK).min(48 * 1024) as usize;
    let n = buf.len().min(room);
    if n == 0 {
        return Ok(0);
    }
    let mut text = vec![0u8; (skip + n).div_ceil(3) * 4];
    file.seek(SeekFrom::Start(start + encoded_offset(pos)))?;
    file.read_exact(&mut text)?;
    let raw = STANDARD.decode(&text).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    let raw = raw.get(skip..).unwrap_or_default();
    let n = n.min(raw.len());
    buf[..n].copy_from_slice(&raw[..n]);
    Ok(n)
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

pub struct PageWriter {
    w: BufWriter<File>,
    pos: u64,
    tail: &'static str,
    index: HashMap<String, (u64, u64)>,
}

impl PageWriter {
    pub fn new(file: File, title: &str) -> io::Result<Self> {
        let (head, tail) = VIEWER.split_once("<!--DATA-->").expect("viewer template");
        let mut s = Self { w: BufWriter::with_capacity(1 << 20, file), pos: 0, tail, index: HashMap::new() };
        s.raw(head.replacen("<!--TITLE-->", &escape(title), 1).as_bytes())?;
        Ok(s)
    }

    fn raw(&mut self, b: &[u8]) -> io::Result<()> {
        self.pos += b.len() as u64;
        self.w.write_all(b)
    }

    /// `name` must not need escaping: names are made of a fixed prefix and an asset id.
    pub fn put(&mut self, name: &str, src: &mut dyn Read) -> io::Result<()> {
        self.raw(format!(r#"<refcanvas-data data-n="{name}">"#).as_bytes())?;
        let start = self.pos;
        let mut len = 0u64;
        let mut buf = vec![0u8; 3 * 64 * 1024];
        let mut text = String::new();
        loop {
            let want = buf.len().min((CHUNK - len % CHUNK) as usize);
            let mut n = 0;
            while n < want {
                match src.read(&mut buf[n..want])? {
                    0 => break,
                    k => n += k,
                }
            }
            if n == 0 {
                break;
            }
            if len > 0 && len % CHUNK == 0 {
                self.raw(SEPARATOR.as_bytes())?;
            }
            text.clear();
            STANDARD.encode_string(&buf[..n], &mut text);
            self.raw(text.as_bytes())?;
            len += n as u64;
            if n < want {
                break;
            }
        }
        self.raw(b"</refcanvas-data>\n")?;
        self.index.insert(name.into(), (start, len));
        Ok(())
    }

    pub fn finish(mut self) -> io::Result<()> {
        self.raw(self.tail.trim_end().as_bytes())?;
        self.raw(b"\n<!--")?;
        let text = STANDARD.encode(serde_json::to_vec(&self.index)?);
        let at = self.pos;
        self.raw(text.as_bytes())?;
        self.raw(b"-->\n")?;
        self.raw(footer(at, text.len() as u64).as_bytes())?;
        self.w.flush()?;
        self.w.get_ref().sync_all()
    }
}

/// The page's index: name -> (offset, decoded length). None if this is not a canvas page.
pub fn read_index(path: &Path) -> Option<HashMap<String, (u64, u64)>> {
    let mut f = File::open(path).ok()?;
    let size = f.metadata().ok()?.len();
    f.seek(SeekFrom::Start(size.checked_sub(FOOTER_LEN as u64)?)).ok()?;
    let mut foot = [0u8; FOOTER_LEN];
    f.read_exact(&mut foot).ok()?;
    let body = std::str::from_utf8(&foot).ok()?.strip_prefix("<!--refcanvas:")?.strip_suffix("-->\n")?;
    let (at, len) = body.split_once(':')?;
    let (at, len) = (u64::from_str_radix(at, 16).ok()?, u64::from_str_radix(len, 16).ok()?);
    if at.checked_add(len)? > size {
        return None;
    }
    f.seek(SeekFrom::Start(at)).ok()?;
    let mut text = Vec::new();
    f.take(len).read_to_end(&mut text).ok()?;
    let index: HashMap<String, (u64, u64)> = serde_json::from_slice(&STANDARD.decode(text).ok()?).ok()?;
    // Reject lengths that could not fit, before anything allocates by them.
    index.values().all(|(o, l)| *l <= size && *o <= size).then_some(index)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn footer_has_the_declared_length() {
        assert_eq!(footer(0, 0).len(), FOOTER_LEN);
        assert_eq!(footer(u64::MAX, u64::MAX).len(), FOOTER_LEN);
    }

    #[test]
    fn viewer_has_its_markers_once() {
        assert_eq!(VIEWER.matches("<!--DATA-->").count(), 1);
        assert_eq!(VIEWER.matches("<!--TITLE-->").count(), 1);
        assert!(VIEWER.find("<!--TITLE-->") < VIEWER.find("<!--DATA-->"));
    }
}

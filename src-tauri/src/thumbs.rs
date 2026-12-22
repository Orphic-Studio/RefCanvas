//! Thumbnails: decoded with the `image` crate, or taken from Windows Explorer's providers.

use crate::store::{Asset, Store};
use image::{metadata::Orientation, DynamicImage, ImageDecoder, ImageReader, RgbaImage};
use std::{
    io::{BufRead, BufReader, Cursor, Seek},
    path::Path,
    sync::{Arc, Condvar, Mutex},
};

pub const THUMB_SIZE: u32 = 512;

/// Limits how many thumbnails are produced at once, so that dropping hundreds of files
/// does not exhaust memory or starve the UI.
pub struct Gate {
    free: Mutex<usize>,
    cv: Condvar,
}

impl Gate {
    pub fn new(n: usize) -> Self {
        Self { free: Mutex::new(n), cv: Condvar::new() }
    }
    pub fn run<T>(&self, f: impl FnOnce() -> T) -> T {
        struct Release<'a>(&'a Gate);
        impl Drop for Release<'_> {
            fn drop(&mut self) {
                *self.0.free.lock().unwrap() += 1;
                self.0.cv.notify_one();
            }
        }
        let mut n = self.free.lock().unwrap();
        while *n == 0 {
            n = self.cv.wait(n).unwrap();
        }
        *n -= 1;
        drop(n);
        let _release = Release(self);
        f()
    }
}

/// Displayed size of an image file, taking EXIF rotation into account.
pub fn dimensions(path: &Path) -> Option<(u32, u32)> {
    let mut dec = ImageReader::open(path).ok()?.with_guessed_format().ok()?.into_decoder().ok()?;
    let (w, h) = dec.dimensions();
    let turned = matches!(
        dec.orientation().unwrap_or(Orientation::NoTransforms),
        Orientation::Rotate90 | Orientation::Rotate270 | Orientation::Rotate90FlipH | Orientation::Rotate270FlipH
    );
    Some(if turned { (h, w) } else { (w, h) })
}

fn encode(img: &DynamicImage) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let opaque = !img.color().has_alpha() || img.to_rgba8().pixels().all(|p| p.0[3] == 255);
    if opaque {
        let enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 84);
        img.to_rgb8().write_with_encoder(enc).ok()?;
    } else {
        img.to_rgba8().write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png).ok()?;
    }
    Some(out)
}

pub fn from_image<R: BufRead + Seek>(src: R) -> Option<Vec<u8>> {
    let mut dec = ImageReader::new(src).with_guessed_format().ok()?.into_decoder().ok()?;
    let orientation = dec.orientation().unwrap_or(Orientation::NoTransforms);
    let mut img = DynamicImage::from_decoder(dec).ok()?;
    if img.width() > THUMB_SIZE || img.height() > THUMB_SIZE {
        // Box-sample to twice the target first, then filter: close to full quality, much faster.
        if img.width().max(img.height()) > THUMB_SIZE * 4 {
            img = img.thumbnail(THUMB_SIZE * 2, THUMB_SIZE * 2);
        }
        img = img.resize(THUMB_SIZE, THUMB_SIZE, image::imageops::FilterType::CatmullRom);
    }
    img.apply_orientation(orientation);
    encode(&img)
}

/// Return the asset's thumbnail, producing and caching it when needed.
/// None means the page has to render one itself (PDF) or has nothing to show.
pub fn get_or_make(store: &Store, gate: &Gate, id: &str) -> Option<Arc<Vec<u8>>> {
    if let Some(t) = store.thumb(id) {
        return Some(t);
    }
    let a = store.get(id)?;
    let bytes = gate.run(|| make(store, &a))?;
    Some(store.put_thumb(id, bytes))
}

fn make(store: &Store, a: &Asset) -> Option<Vec<u8>> {
    if a.kind == "image" {
        let src = store.inner.read().unwrap().open(a).ok()?;
        if let Some(b) = from_image(BufReader::with_capacity(1 << 16, src)) {
            return Some(b);
        }
    }
    if !matches!(a.kind.as_str(), "image" | "video" | "file") {
        return None;
    }
    let path = store.inner.read().unwrap().disk_path(a)?;
    let img = shell::image(&path, a.kind == "file")?;
    encode(&DynamicImage::ImageRgba8(img))
}

mod shell {
    use super::*;
    use windows::{
        core::HSTRING,
        Win32::{
            Foundation::SIZE,
            Graphics::Gdi::{
                DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
                DIB_RGB_COLORS, HBITMAP,
            },
            System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE},
            UI::Shell::{
                IShellItemImageFactory, SHCreateItemFromParsingName, SIIGBF, SIIGBF_BIGGERSIZEOK, SIIGBF_ICONONLY,
                SIIGBF_THUMBNAILONLY,
            },
        },
    };

    /// Ask Explorer for a thumbnail; with `allow_icon`, fall back to the file type's icon.
    pub fn image(path: &Path, allow_icon: bool) -> Option<RgbaImage> {
        unsafe {
            let init = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE).is_ok();
            let r = (|| {
                let f: IShellItemImageFactory =
                    SHCreateItemFromParsingName(&HSTRING::from(path.as_os_str()), None).ok()?;
                let t = THUMB_SIZE as i32;
                grab(&f, t, SIIGBF_THUMBNAILONLY | SIIGBF_BIGGERSIZEOK)
                    .or_else(|| if allow_icon { grab(&f, 256, SIIGBF_ICONONLY) } else { None })
            })();
            if init {
                CoUninitialize();
            }
            r
        }
    }

    unsafe fn grab(f: &IShellItemImageFactory, size: i32, flags: SIIGBF) -> Option<RgbaImage> {
        let bmp = f.GetImage(SIZE { cx: size, cy: size }, flags).ok()?;
        let img = to_rgba(bmp);
        let _ = DeleteObject(bmp.into());
        let img = img?;
        if img.width() > THUMB_SIZE || img.height() > THUMB_SIZE {
            return Some(DynamicImage::ImageRgba8(img).thumbnail(THUMB_SIZE, THUMB_SIZE).to_rgba8());
        }
        Some(img)
    }

    unsafe fn to_rgba(bmp: HBITMAP) -> Option<RgbaImage> {
        let mut info = BITMAP::default();
        let n = GetObjectW(bmp.into(), std::mem::size_of::<BITMAP>() as i32, Some(&mut info as *mut _ as *mut _));
        if n == 0 || info.bmWidth <= 0 || info.bmHeight <= 0 {
            return None;
        }
        let (w, h) = (info.bmWidth, info.bmHeight);
        let mut bi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h, // top-down
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut px = vec![0u8; w as usize * h as usize * 4];
        let dc = GetDC(None);
        let lines = GetDIBits(dc, bmp, 0, h as u32, Some(px.as_mut_ptr() as *mut _), &mut bi, DIB_RGB_COLORS);
        ReleaseDC(None, dc);
        if lines == 0 {
            return None;
        }
        // Bitmaps without an alpha channel report zero everywhere.
        let has_alpha = info.bmBitsPixel == 32 && px.chunks_exact(4).any(|p| p[3] != 0);
        for p in px.chunks_exact_mut(4) {
            p.swap(0, 2);
            if !has_alpha {
                p[3] = 255;
            } else if p[3] != 0 && p[3] != 255 {
                let a = p[3] as u32;
                for c in &mut p[..3] {
                    *c = (*c as u32 * 255 / a).min(255) as u8;
                }
            }
        }
        RgbaImage::from_raw(w as u32, h as u32, px)
    }
}

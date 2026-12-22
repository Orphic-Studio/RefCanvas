//! A PDF for files that have pages but are not PDFs: Office documents, through the installed
//! Office programs, and TIFF scans. Illustrator files already contain one.

use crate::store::{new_id, Asset, AssetInfo, Store};
use std::{
    fs,
    io::{Read, Seek},
    path::{Path, PathBuf},
    sync::{mpsc, Mutex},
    time::Duration,
};

type Res<T> = Result<T, String>;

const TIMEOUT: Duration = Duration::from_secs(240);

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[derive(Clone, Copy)]
enum Program {
    Word,
    PowerPoint,
    Excel,
    Visio,
}

fn program(ext: &str) -> Option<Program> {
    Some(match ext {
        "doc" | "docx" | "docm" | "dot" | "dotx" | "rtf" | "odt" => Program::Word,
        "ppt" | "pptx" | "pptm" | "pps" | "ppsx" | "odp" => Program::PowerPoint,
        "xls" | "xlsx" | "xlsm" | "xlsb" | "ods" => Program::Excel,
        "vsd" | "vsdx" => Program::Visio,
        _ => return None,
    })
}

/// The PDF asset with this asset's pages, made on first use and again when the file has changed.
/// Errors the page knows: "no-office", "protected", "timeout".
pub fn pages_of(store: &Store, id: &str) -> Res<AssetInfo> {
    let a = store.get(id).ok_or("missing")?;
    if a.ext == "ai" {
        let mut head = [0u8; 5];
        store.inner.read().unwrap().open(&a).and_then(|mut s| s.read_exact(&mut head)).map_err(err)?;
        // Saved without "Create PDF Compatible File" otherwise.
        return if &head == b"%PDF-" { store.info(id).ok_or("missing".into()) } else { Err("not a pdf".into()) };
    }
    let src = store.openable_path(id).map_err(err)?;
    let meta = fs::metadata(&src).map_err(err)?;
    let stamp = (meta.len(), meta.modified().ok());
    if let Some((s, pdf)) = store.pages.lock().unwrap().get(id) {
        if *s == stamp {
            if let Some(info) = store.info(pdf) {
                return Ok(info);
            }
        }
    }
    let work = store.staging.join(format!("pages-{}", new_id()));
    fs::create_dir_all(&work).map_err(err)?;
    let result = convert(&a, &src, &work).and_then(|pdf| {
        let stem = Path::new(&a.name).file_stem().unwrap_or_default().to_string_lossy();
        store.add_file(&format!("{stem}.pdf"), &pdf).map_err(err)
    });
    let _ = fs::remove_dir_all(&work);
    let info = result?;
    store.pages.lock().unwrap().insert(id.into(), (stamp, info.id.clone()));
    Ok(info)
}

fn convert(a: &Asset, src: &Path, work: &Path) -> Res<PathBuf> {
    let to = work.join("pages.pdf");
    if matches!(a.ext.as_str(), "tif" | "tiff") {
        tiff::to_pdf(src, &to)?;
        return Ok(to);
    }
    let program = program(&a.ext).ok_or("unsupported")?;
    // Work on a copy: the original may be open, and Office leaves lock files next to what it opens.
    let copy = work.join(format!("source.{}", a.ext));
    fs::copy(src, &copy).map_err(err)?;
    if is_encrypted(&copy, &a.ext).map_err(err)? {
        return Err("protected".into());
    }
    // One document at a time. Held by the thread, so that a stuck program keeps others from piling up on it.
    static BUSY: Mutex<()> = Mutex::new(());
    let (tx, rx) = mpsc::channel();
    let out = to.clone();
    std::thread::spawn(move || {
        let _one = BUSY.lock().unwrap_or_else(|e| e.into_inner());
        let _ = tx.send(office::to_pdf(program, &copy, &out));
    });
    rx.recv_timeout(TIMEOUT).map_err(|_| "timeout".to_string())??;
    if to.is_file() { Ok(to) } else { Err("no output".into()) }
}

/// Office's newer formats are ZIP files, unless a password turned them into an encrypted OLE file.
/// Opening one would bring up a prompt in an invisible window.
fn is_encrypted(p: &Path, ext: &str) -> std::io::Result<bool> {
    let mut head = Vec::new();
    let mut f = fs::File::open(p)?;
    f.by_ref().take(8).read_to_end(&mut head)?;
    f.rewind()?;
    let ole = head.starts_with(&[0xD0, 0xCF, 0x11, 0xE0]);
    Ok(ole && !matches!(ext, "doc" | "dot" | "ppt" | "pps" | "xls" | "vsd"))
}

mod office {
    use super::{err, Program, Res};
    use std::{
        path::Path,
        time::{Duration, Instant},
    };
    use windows::{
        core::{Error, Result, BSTR, GUID, HRESULT, PCWSTR},
        Win32::{
            Foundation::DISP_E_PARAMNOTFOUND,
            System::{
                Com::{
                    CLSIDFromProgID, CoCreateInstance, CoInitializeEx, CoUninitialize, IDispatch, CLSCTX_LOCAL_SERVER,
                    COINIT_MULTITHREADED, DISPATCH_FLAGS, DISPATCH_METHOD, DISPATCH_PROPERTYGET, DISPATCH_PROPERTYPUT, DISPPARAMS,
                },
                Ole::DISPID_PROPERTYPUT,
                Variant::{VARIANT, VT_ERROR},
            },
        },
    };

    const FORCE_DISABLE_MACROS: i32 = 3;
    /// Given for every file: ignored by files without a password, and an error instead of a prompt for others.
    const NO_PASSWORD: &str = "\u{1}";

    /// Late-bound access to an Office object, the way scripts use it.
    struct Obj(IDispatch);

    impl Obj {
        fn create(progid: &str) -> Result<Self> {
            let name: Vec<u16> = progid.encode_utf16().chain([0]).collect();
            unsafe {
                let id = CLSIDFromProgID(PCWSTR(name.as_ptr()))?;
                Ok(Self(CoCreateInstance(&id, None, CLSCTX_LOCAL_SERVER)?))
            }
        }

        fn invoke(&self, name: &str, flags: DISPATCH_FLAGS, args: &[VARIANT]) -> Result<VARIANT> {
            let wide: Vec<u16> = name.encode_utf16().chain([0]).collect();
            // The protocol wants the arguments in reverse.
            let mut args: Vec<VARIANT> = args.iter().rev().cloned().collect();
            let mut put = DISPID_PROPERTYPUT;
            let mut params = DISPPARAMS { rgvarg: args.as_mut_ptr(), cArgs: args.len() as u32, ..Default::default() };
            if flags == DISPATCH_PROPERTYPUT {
                params.rgdispidNamedArgs = &mut put;
                params.cNamedArgs = 1;
            }
            let start = Instant::now();
            loop {
                let mut out = VARIANT::default();
                let r = unsafe {
                    let mut id = 0;
                    self.0.GetIDsOfNames(&GUID::zeroed(), &PCWSTR(wide.as_ptr()), 1, 0x409, &mut id).and_then(|_| {
                        self.0.Invoke(id, &GUID::zeroed(), 0x409, flags, &params, Some(&mut out), None, None)
                    })
                };
                match r {
                    Ok(()) => return Ok(out),
                    // Busy, typically while still starting up.
                    Err(e) if is_busy(&e) && start.elapsed() < Duration::from_secs(30) => std::thread::sleep(Duration::from_millis(150)),
                    Err(e) => return Err(e),
                }
            }
        }

        fn get(&self, name: &str) -> Result<VARIANT> {
            self.invoke(name, DISPATCH_PROPERTYGET, &[])
        }
        fn obj(&self, name: &str) -> Result<Obj> {
            Ok(Obj(IDispatch::try_from(&self.get(name)?)?))
        }
        fn set(&self, name: &str, v: impl Into<VARIANT>) -> Result<()> {
            self.invoke(name, DISPATCH_PROPERTYPUT, &[v.into()]).map(drop)
        }
        fn call(&self, name: &str, args: &[VARIANT]) -> Result<VARIANT> {
            self.invoke(name, DISPATCH_METHOD, args)
        }
        fn open(&self, name: &str, args: &[VARIANT]) -> Result<Obj> {
            Ok(Obj(IDispatch::try_from(&self.call(name, args)?)?))
        }
    }

    fn is_busy(e: &Error) -> bool {
        // RPC_E_CALL_REJECTED, RPC_E_SERVERCALL_RETRYLATER, and Excel's own answer while busy.
        matches!(e.code().0 as u32, 0x8001_0001 | 0x8001_010A | 0x800A_C472)
    }

    /// An argument left out.
    fn missing() -> VARIANT {
        let mut v = VARIANT::from(DISP_E_PARAMNOTFOUND.0);
        unsafe { (*v.Anonymous.Anonymous).vt = VT_ERROR };
        v
    }

    fn text(p: &Path) -> VARIANT {
        BSTR::from(p.to_string_lossy().as_ref()).into()
    }

    pub fn to_pdf(program: Program, src: &Path, to: &Path) -> Res<()> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED).ok().map_err(err)?;
        }
        let r = match program {
            Program::Word => word(src, to),
            Program::PowerPoint => powerpoint(src, to),
            Program::Excel => excel(src, to),
            Program::Visio => visio(src, to),
        };
        unsafe { CoUninitialize() };
        r.map_err(|e| match e.code() {
            // CO_E_CLASSSTRING, REGDB_E_CLASSNOTREG, CO_E_SERVER_EXEC_FAILURE: not installed, or a broken installation.
            HRESULT(c) if matches!(c as u32, 0x8004_01F3 | 0x8004_0154 | 0x8008_0005) => "no-office".into(),
            _ => err(e),
        })
    }

    fn word(src: &Path, to: &Path) -> Result<()> {
        // Always a process of its own, apart from any Word window the user has open.
        let app = Obj::create("Word.Application")?;
        let r = (|| {
            app.set("DisplayAlerts", 0)?;
            app.set("AutomationSecurity", FORCE_DISABLE_MACROS)?;
            // FileName, ConfirmConversions, ReadOnly, AddToRecentFiles, PasswordDocument
            let doc = app.obj("Documents")?.open("Open", &[text(src), false.into(), true.into(), false.into(), NO_PASSWORD.into()])?;
            let r = doc.call("ExportAsFixedFormat", &[text(to), 17.into(), false.into()]);
            let _ = doc.call("Close", &[0.into()]);
            r.map(drop)
        })();
        let _ = app.call("Quit", &[0.into()]);
        r
    }

    fn excel(src: &Path, to: &Path) -> Result<()> {
        let app = Obj::create("Excel.Application")?;
        let r = (|| {
            app.set("DisplayAlerts", false)?;
            app.set("EnableEvents", false)?;
            app.set("AutomationSecurity", FORCE_DISABLE_MACROS)?;
            // Filename, UpdateLinks, ReadOnly, Format, Password
            let book = app.obj("Workbooks")?.open("Open", &[text(src), 0.into(), true.into(), missing(), NO_PASSWORD.into()])?;
            let r = book.call("ExportAsFixedFormat", &[0.into(), text(to)]);
            let _ = book.call("Close", &[false.into()]);
            r.map(drop)
        })();
        let _ = app.call("Quit", &[]);
        r
    }

    fn powerpoint(src: &Path, to: &Path) -> Result<()> {
        // There is only ever one PowerPoint: this may be the one the user is working in.
        let app = Obj::create("PowerPoint.Application")?;
        let list = app.obj("Presentations")?;
        let number = |o: &Obj, name: &str| o.get(name).and_then(|v| i32::try_from(&v));
        let in_use = number(&list, "Count").unwrap_or(1) > 0 || number(&app, "Visible").unwrap_or(1) != 0;
        let old = (number(&app, "AutomationSecurity"), number(&app, "DisplayAlerts"));
        let r = (|| {
            app.set("AutomationSecurity", FORCE_DISABLE_MACROS)?;
            app.set("DisplayAlerts", 1)?;
            // FileName, ReadOnly, Untitled, WithWindow
            let doc = list.open("Open", &[text(src), (-1).into(), 0.into(), 0.into()])?;
            let r = doc.call("SaveAs", &[text(to), 32.into()]);
            let _ = doc.call("Close", &[]);
            r.map(drop)
        })();
        if let Ok(v) = old.0 {
            let _ = app.set("AutomationSecurity", v);
        }
        if let Ok(v) = old.1 {
            let _ = app.set("DisplayAlerts", v);
        }
        if !in_use && number(&list, "Count").is_ok_and(|n| n == 0) {
            let _ = app.call("Quit", &[]);
        }
        r
    }

    fn visio(src: &Path, to: &Path) -> Result<()> {
        let app = Obj::create("Visio.InvisibleApp")?;
        let r = (|| {
            // Answer any question with "No".
            app.set("AlertResponse", 7)?;
            // Read-only, not in the recent list, hidden, macros disabled.
            let doc = app.obj("Documents")?.open("OpenEx", &[text(src), (2 | 8 | 64 | 128).into()])?;
            // PDF, for print, all pages
            let r = doc.call("ExportAsFixedFormat", &[1.into(), text(to), 1.into(), 0.into()]);
            let _ = doc.set("Saved", true);
            let _ = doc.call("Close", &[]);
            r.map(drop)
        })();
        let _ = app.call("Quit", &[]);
        r
    }
}

mod tiff {
    use super::{err, Res};
    use image::{codecs::jpeg::JpegEncoder, ExtendedColorType};
    use std::{
        fs::File,
        io::{BufWriter, Write},
        path::Path,
    };
    use windows::{
        core::HSTRING,
        Win32::{
            Foundation::GENERIC_READ,
            Graphics::Imaging::*,
            System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED},
        },
    };

    struct Frame {
        w: u32,
        h: u32,
        dpi: f64,
        gray: bool,
        px: Vec<u8>,
    }

    /// One PDF page per picture in the file. Windows does the decoding, as it knows the fax
    /// compressions used by scanners.
    pub fn to_pdf(src: &Path, to: &Path) -> Res<()> {
        unsafe {
            let init = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
            let r = write(src, to);
            if init {
                CoUninitialize();
            }
            r
        }
    }

    unsafe fn write(src: &Path, to: &Path) -> Res<()> {
        let wic: IWICImagingFactory = CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER).map_err(err)?;
        let dec = wic
            .CreateDecoderFromFilename(&HSTRING::from(src.as_os_str()), None, GENERIC_READ, WICDecodeMetadataCacheOnDemand)
            .map_err(err)?;
        let n = dec.GetFrameCount().map_err(err)?;
        let mut pdf = Pdf::new(to, n).map_err(err)?;
        for i in 0..n {
            let f = frame(&dec.GetFrame(i).map_err(err)?).map_err(err)?;
            pdf.page(i, &f)?;
        }
        pdf.finish().map_err(err)
    }

    unsafe fn frame(f: &IWICBitmapFrameDecode) -> windows::core::Result<Frame> {
        let (mut w, mut h, mut dx, mut dy) = (0, 0, 0.0, 0.0);
        f.GetSize(&mut w, &mut h)?;
        let _ = f.GetResolution(&mut dx, &mut dy);
        let format = f.GetPixelFormat()?;
        let gray = [GUID_WICPixelFormatBlackWhite, GUID_WICPixelFormat2bppGray, GUID_WICPixelFormat4bppGray, GUID_WICPixelFormat8bppGray, GUID_WICPixelFormat16bppGray]
            .contains(&format);
        let wanted = if gray { GUID_WICPixelFormat8bppGray } else { GUID_WICPixelFormat24bppRGB };
        let img = WICConvertBitmapSource(&wanted, f)?;
        let stride = w * if gray { 1 } else { 3 };
        let mut px = vec![0u8; stride as usize * h as usize];
        img.CopyPixels(std::ptr::null(), stride, &mut px)?;
        // Fax pages have different resolutions across and down; the page keeps the pixel shape Windows shows.
        let dpi = if dx.is_finite() && dx >= 10.0 { dx } else { 96.0 };
        Ok(Frame { w, h, dpi, gray, px })
    }

    /// Objects: 1 catalog, 2 page list, then for page i: 3+3i page, 4+3i picture, 5+3i content.
    struct Pdf {
        out: BufWriter<File>,
        at: usize,
        offsets: Vec<usize>,
    }

    impl Pdf {
        fn new(to: &Path, pages: u32) -> std::io::Result<Self> {
            let mut s = Self { out: BufWriter::new(File::create(to)?), at: 0, offsets: Vec::new() };
            s.put(b"%PDF-1.4\n")?;
            s.object(b"<< /Type /Catalog /Pages 2 0 R >>")?;
            let kids: Vec<String> = (0..pages).map(|i| format!("{} 0 R", 3 + 3 * i)).collect();
            s.object(format!("<< /Type /Pages /Count {pages} /Kids [{}] >>", kids.join(" ")).as_bytes())?;
            Ok(s)
        }
        fn put(&mut self, b: &[u8]) -> std::io::Result<()> {
            self.at += b.len();
            self.out.write_all(b)
        }
        fn object(&mut self, body: &[u8]) -> std::io::Result<()> {
            self.offsets.push(self.at);
            self.put(format!("{} 0 obj\n", self.offsets.len()).as_bytes())?;
            self.put(body)?;
            self.put(b"\nendobj\n")
        }
        fn page(&mut self, i: u32, f: &Frame) -> Res<()> {
            let mut jpeg = Vec::new();
            let color = if f.gray { ExtendedColorType::L8 } else { ExtendedColorType::Rgb8 };
            JpegEncoder::new_with_quality(&mut jpeg, 88).encode(&f.px, f.w, f.h, color).map_err(err)?;
            let (w, h) = (f.w as f64 * 72.0 / f.dpi, f.h as f64 * 72.0 / f.dpi);
            let id = 3 + 3 * i;
            let page = format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {w:.2} {h:.2}] /Resources << /XObject << /I {} 0 R >> >> /Contents {} 0 R >>",
                id + 1,
                id + 2
            );
            let space = if f.gray { "DeviceGray" } else { "DeviceRGB" };
            let mut pic = format!(
                "<< /Type /XObject /Subtype /Image /Width {} /Height {} /ColorSpace /{space} /BitsPerComponent 8 /Filter /DCTDecode /Length {} >>\nstream\n",
                f.w, f.h, jpeg.len()
            )
            .into_bytes();
            pic.extend(jpeg);
            pic.extend(b"\nendstream");
            let draw = format!("q {w:.2} 0 0 {h:.2} 0 0 cm /I Do Q");
            let content = format!("<< /Length {} >>\nstream\n{draw}\nendstream", draw.len());
            self.object(page.as_bytes()).and_then(|_| self.object(&pic)).and_then(|_| self.object(content.as_bytes())).map_err(err)
        }
        fn finish(mut self) -> std::io::Result<()> {
            let (start, n) = (self.at, self.offsets.len() + 1);
            let rows: String = self.offsets.iter().map(|o| format!("{o:010} 00000 n \n")).collect();
            self.put(format!("xref\n0 {n}\n0000000000 65535 f \n{rows}trailer << /Size {n} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF").as_bytes())?;
            self.out.flush()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{codecs::tiff::TiffEncoder, ImageEncoder};

    fn store() -> (Store, PathBuf) {
        let dir = std::env::temp_dir().join(format!("refcanvas-test-{}", new_id()));
        fs::create_dir_all(dir.join("staging")).unwrap();
        (Store::new(dir.join("staging")), dir)
    }

    /// Append a second picture to a TIFF by chaining its directory, with every offset moved.
    fn two_pages() -> Vec<u8> {
        let one = |w: u32, h: u32, v: u8| {
            let mut b = std::io::Cursor::new(Vec::new());
            TiffEncoder::new(&mut b).write_image(&vec![v; (w * h * 3) as usize], w, h, ExtendedColor::Rgb8).unwrap();
            b.into_inner()
        };
        use image::ExtendedColorType as ExtendedColor;
        let mut a = one(40, 60, 200);
        if a.len() % 2 == 1 {
            a.push(0);
        }
        let mut b = one(80, 30, 90);
        let base = a.len() as u32;
        let u32_at = |v: &[u8], p: usize| u32::from_le_bytes(v[p..p + 4].try_into().unwrap());
        let count_at = |v: &[u8], p: usize| u16::from_le_bytes(v[p..p + 2].try_into().unwrap()) as usize;
        let dir = u32_at(&b, 4) as usize;
        for i in 0..count_at(&b, dir) {
            let e = dir + 2 + i * 12;
            let size = [0, 1, 1, 2, 4, 8][count_at(&b, e + 2)] * u32_at(&b, e + 4);
            // Strip offsets are positions too, wherever they are kept.
            if count_at(&b, e) == 273 {
                let at = if size > 4 { u32_at(&b, e + 8) as usize } else { e + 8 };
                for k in 0..u32_at(&b, e + 4) as usize {
                    let v = u32_at(&b, at + k * 4) + base;
                    b[at + k * 4..at + k * 4 + 4].copy_from_slice(&v.to_le_bytes());
                }
            }
            if size > 4 {
                let v = u32_at(&b, e + 8) + base;
                b[e + 8..e + 12].copy_from_slice(&v.to_le_bytes());
            }
        }
        let first = u32_at(&a, 4) as usize;
        let next = first + 2 + count_at(&a, first) * 12;
        a[next..next + 4].copy_from_slice(&(base + dir as u32).to_le_bytes());
        a.extend(b);
        a
    }

    #[test]
    fn tiff_pages_become_a_pdf_once() {
        let (s, dir) = store();
        let p = dir.join("scan.tif");
        fs::write(&p, two_pages()).unwrap();
        let a = s.add_path(&p, false).unwrap();
        let pdf = pages_of(&s, &a.id).unwrap();
        assert_eq!((pdf.name.as_str(), pdf.kind.as_str(), pdf.embedded), ("scan.pdf", "pdf", true));
        let asset = s.get(&pdf.id).unwrap();
        let bytes = s.inner.read().unwrap().open(&asset).unwrap().read_range(0, u64::MAX).unwrap();
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.starts_with("%PDF-1.4") && text.contains("/Count 2"));
        assert!(text.contains("/Width 40 /Height 60") && text.contains("/Width 80 /Height 30"));
        // The same file gives the same pages; a changed one gives new ones.
        assert_eq!(pages_of(&s, &a.id).unwrap().id, pdf.id);
        let mut more = two_pages();
        more.extend([0; 10]);
        fs::write(&p, more).unwrap();
        assert_ne!(pages_of(&s, &a.id).unwrap().id, pdf.id);
        assert_eq!(fs::read_dir(dir.join("staging")).unwrap().filter(|e| e.as_ref().unwrap().path().is_dir()).count(), 0);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn refuses_what_it_cannot_show() {
        let (s, dir) = store();
        let file = |name: &str, b: &[u8]| {
            fs::write(dir.join(name), b).unwrap();
            s.add_path(&dir.join(name), true).unwrap().id
        };
        let locked = file("locked.docx", &[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1, 0]);
        assert_eq!(pages_of(&s, &locked).unwrap_err(), "protected");
        assert!(pages_of(&s, &file("a.zip", b"PK")).is_err());
        assert!(pages_of(&s, &file("bad.tif", b"nothing")).is_err());
        let ai = file("logo.ai", b"%PDF-1.5 ...");
        assert_eq!(pages_of(&s, &ai).unwrap().id, ai);
        assert!(pages_of(&s, &file("old.ai", b"%!PS-Adobe-3.0")).is_err());
        let _ = fs::remove_dir_all(dir);
    }
}

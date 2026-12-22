# RefCanvas

[العربية](#بالعربية) · [English](#english) · [التنزيل / Download](https://github.com/Orphic-Studio/RefCanvas/releases/latest)

<div dir="rtl">

## بالعربية

كانفاس لا نهائي لتجميع المراجع على ويندوز. أفلت عليه الصور وملفات PDF والفيديو والروابط وأي ملف آخر، فتظهر مباشرة مع معاينة، ثم احفظ الكل في ملف واحد.

### المزايا

- **سحب وإفلات ولصق:** من المستكشف أو المتصفح، أو بـ <kbd>Ctrl</kbd>+<kbd>V</kbd>.
- **معاينة داخل الكانفاس:** صور، PDF، فيديو، صوت، نصوص وأكواد، وبطاقات للروابط، وملاحظات.
- **إظهار كل الصفحات:** يعرض صفحات الملف كلها جنباً إلى جنب. يعمل مع PDF وIllustrator (المحفوظ بتوافق PDF) وTIFF، ومع Word وPowerPoint وExcel وVisio إذا كان البرنامج مثبّتاً على الجهاز.
- **ربط أو تضمين:** تبقى الملفات في مكانها افتراضياً، أو تُنسخ داخل الكانفاس بالضغط على <kbd>Alt</kbd> أثناء الإفلات.
- **مشاركة كصفحة ويب:** ملف HTML واحد يفتح للعرض في المتصفح دون تثبيت التطبيق، ويفتح في التطبيق للتحرير. يحتوي على نسخة كاملة من كل ملف في الكانفاس.
- **واجهة بالعربية والإنجليزية.**

### التثبيت

نزّل ملف `setup.exe` من [صفحة الإصدارات](https://github.com/Orphic-Studio/RefCanvas/releases/latest) وشغّله. المثبّت غير موقّع رقمياً، فقد يعرض ويندوز تحذيراً قبل تشغيله.

### الاختصارات

| الاختصار | الوظيفة |
|---|---|
| الزر الأوسط أو الأيمن، أو <kbd>Space</kbd> مع السحب | تحريك الكانفاس |
| عجلة الفأرة | تقريب وتبعيد |
| نقر مزدوج / <kbd>Esc</kbd> | فتح العنصر / الخروج منه |
| <kbd>P</kbd> | إظهار كل صفحات الملف أو طيّها |
| <kbd>F</kbd> / <kbd>Shift</kbd>+<kbd>F</kbd> | إظهار الكل / المحدد |
| <kbd>N</kbd> | ملاحظة جديدة |
| <kbd>G</kbd> | ترتيب المحدد |
| <kbd>L</kbd> | قفل العنصر |
| <kbd>Ctrl</kbd>+<kbd>S</kbd> | حفظ |
| <kbd>Ctrl</kbd>+<kbd>E</kbd> | مشاركة كصفحة ويب |

### الترخيص

المشروع مرخّص بموجب [MIT](LICENSE): يمكنك استخدامه وتعديله وتوزيعه، بشرط إبقاء إشعار الحقوق.

</div>

## English

An infinite canvas for collecting references on Windows. Drop images, PDFs, videos, links or any other file on it, see them right away with a preview, and save everything as one file.

### Features

- **Drag, drop and paste** from Explorer or the browser, or with <kbd>Ctrl</kbd>+<kbd>V</kbd>.
- **Previews on the canvas** for images, PDF, video, audio, text and code, with cards for links, and notes.
- **Show all pages** of a file side by side. Works with PDF, Illustrator (saved as PDF compatible) and TIFF, and with Word, PowerPoint, Excel and Visio files when that program is installed.
- **Link or embed.** Files stay where they are by default; hold <kbd>Alt</kbd> while dropping to copy them into the canvas.
- **Share as a web page.** A single HTML file that opens for viewing in a browser without the app, and in the app for editing. It contains a full copy of every file on the canvas.
- **Arabic and English interface.**

### Install

Download `setup.exe` from the [releases page](https://github.com/Orphic-Studio/RefCanvas/releases/latest) and run it. The installer is not code-signed, so Windows may show a warning first.

### Shortcuts

| Shortcut | Action |
|---|---|
| Middle or right button, or <kbd>Space</kbd> and drag | Pan |
| Mouse wheel | Zoom |
| Double-click / <kbd>Esc</kbd> | Open an item / leave it |
| <kbd>P</kbd> | Show or collapse all pages of a file |
| <kbd>F</kbd> / <kbd>Shift</kbd>+<kbd>F</kbd> | Show all / the selection |
| <kbd>N</kbd> | New note |
| <kbd>G</kbd> | Arrange the selection |
| <kbd>L</kbd> | Lock |
| <kbd>Ctrl</kbd>+<kbd>S</kbd> | Save |
| <kbd>Ctrl</kbd>+<kbd>E</kbd> | Share as a web page |

### Build from source

Needs Windows, [Node.js](https://nodejs.org) 22, [Rust](https://rustup.rs) (MSVC toolchain) and the Visual Studio Build Tools with "Desktop development with C++".

```powershell
npm install
npm run tauri dev      # run in development
npm run tauri build    # build the installer
```

Tests:

```powershell
npm test
npm run build:viewer   # needed once before the Rust tests
cargo test --lib --manifest-path src-tauri/Cargo.toml
```

### File formats

| File | Contents |
|---|---|
| `.refcanvas` | A ZIP archive with `canvas.json`, thumbnails and the embedded files. Linked files are stored as paths. |
| `.html` | A read-only viewer with every file inside it. No paths from your computer are written to it. |

Built with [Tauri](https://tauri.app), TypeScript and [PDF.js](https://mozilla.github.io/pdf.js/).

### License

[MIT](LICENSE)

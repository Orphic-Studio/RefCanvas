//! File type detection by extension.

pub fn ext_of(name: &str) -> String {
    std::path::Path::new(name)
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default()
}

/// Returns (kind, mime) for a lowercase extension.
pub fn classify(ext: &str) -> (&'static str, &'static str) {
    match ext {
        "png" | "apng" => ("image", "image/png"),
        "jpg" | "jpeg" | "jfif" => ("image", "image/jpeg"),
        "gif" => ("image", "image/gif"),
        "webp" => ("image", "image/webp"),
        "bmp" => ("image", "image/bmp"),
        "ico" => ("image", "image/x-icon"),
        "svg" => ("image", "image/svg+xml"),
        "avif" => ("image", "image/avif"),
        // Chromium cannot display TIFF/TGA; these are shown through their thumbnail only.
        "tif" | "tiff" => ("image", "image/tiff"),
        "tga" => ("image", "image/x-tga"),
        "pdf" => ("pdf", "application/pdf"),
        "mp4" | "m4v" => ("video", "video/mp4"),
        "mov" => ("video", "video/quicktime"),
        "webm" => ("video", "video/webm"),
        "mkv" => ("video", "video/x-matroska"),
        "ogv" => ("video", "video/ogg"),
        "avi" => ("video", "video/x-msvideo"),
        "mp3" => ("audio", "audio/mpeg"),
        "wav" => ("audio", "audio/wav"),
        "ogg" | "oga" | "opus" => ("audio", "audio/ogg"),
        "flac" => ("audio", "audio/flac"),
        "m4a" | "aac" => ("audio", "audio/mp4"),
        "txt" | "md" | "markdown" | "log" | "csv" | "tsv" | "json" | "jsonc" | "xml" | "yaml" | "yml" | "toml"
        | "ini" | "cfg" | "conf" | "html" | "htm" | "css" | "scss" | "less" | "js" | "mjs" | "cjs" | "ts" | "tsx"
        | "jsx" | "vue" | "svelte" | "py" | "rs" | "go" | "java" | "kt" | "c" | "h" | "cpp" | "hpp" | "cc" | "cs"
        | "php" | "rb" | "swift" | "lua" | "sql" | "sh" | "bat" | "cmd" | "ps1" | "tex" | "srt" | "vtt" | "glsl"
        | "hlsl" | "gitignore" | "env" => ("text", "text/plain"),
        _ => ("file", "application/octet-stream"),
    }
}

pub fn ext_for_mime(mime: &str) -> Option<&'static str> {
    Some(match mime.split(';').next().unwrap_or("").trim() {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/bmp" => "bmp",
        "image/svg+xml" => "svg",
        "image/avif" => "avif",
        "image/x-icon" | "image/vnd.microsoft.icon" => "ico",
        "application/pdf" => "pdf",
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        "audio/mpeg" => "mp3",
        "text/plain" => "txt",
        _ => return None,
    })
}

/// Types that run code when opened; the UI asks before launching them.
pub fn is_risky(ext: &str) -> bool {
    matches!(
        ext,
        "exe" | "com" | "bat" | "cmd" | "ps1" | "psm1" | "vbs" | "vbe" | "js" | "jse" | "mjs" | "wsf" | "wsh" | "msi"
            | "msix" | "appx" | "msp" | "scr" | "lnk" | "url" | "hta" | "reg" | "pif" | "cpl" | "jar" | "py" | "pyw"
            | "sh" | "chm" | "scf" | "inf" | "application" | "appref-ms" | "gadget" | "iso" | "img" | "vhd" | "vhdx"
            | "docm" | "xlsm" | "pptm" | "dll" | "sys" | "msc" | "library-ms" | "search-ms" | "settingcontent-ms"
    )
}

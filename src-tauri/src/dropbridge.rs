//! Recovers real paths for files dropped or pasted into the page.
//!
//! The page cannot see a File's path, but it can post File objects to the host with
//! `chrome.webview.postMessageWithAdditionalObjects`, and WebView2 exposes the path there.
//! The answer goes back as a `drop-paths` event carrying the page's token.
//!
//! The message has to be a string. Tauri's own handler runs first and fails on anything
//! else, and WebView2 then skips the handlers after it. For our string Tauri only logs a
//! harmless "JSON error" to the page's console.

use serde::Serialize;
use tauri::{Emitter, WebviewWindow};
use webview2_com::{
    take_pwstr,
    Microsoft::Web::WebView2::Win32::{ICoreWebView2File, ICoreWebView2WebMessageReceivedEventArgs2},
    WebMessageReceivedEventHandler,
};
use windows::core::{Interface, PWSTR};

const PREFIX: &str = "refdrop:";

#[derive(Serialize, Clone)]
struct Reply {
    token: String,
    /// One entry per posted file, in order; None if the file is not on disk.
    paths: Vec<Option<String>>,
}

pub fn install(window: &WebviewWindow) -> tauri::Result<()> {
    let target = window.clone();
    window.with_webview(move |wv| unsafe {
        let Ok(core) = wv.controller().CoreWebView2() else { return };
        let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut raw = PWSTR::null();
            args.TryGetWebMessageAsString(&mut raw)?;
            let message = take_pwstr(raw);
            let Some(token) = message.strip_prefix(PREFIX) else { return Ok(()) };
            let mut paths = Vec::new();
            if let Ok(objects) = args.cast::<ICoreWebView2WebMessageReceivedEventArgs2>().and_then(|a| a.AdditionalObjects()) {
                let mut n = 0;
                objects.Count(&mut n)?;
                for i in 0..n {
                    let path = objects.GetValueAtIndex(i).and_then(|o| o.cast::<ICoreWebView2File>()).and_then(|f| {
                        let mut p = PWSTR::null();
                        f.Path(&mut p)?;
                        Ok(take_pwstr(p))
                    });
                    paths.push(path.ok().filter(|p| !p.is_empty()));
                }
            }
            let _ = target.emit_to(target.label(), "drop-paths", Reply { token: token.into(), paths });
            Ok(())
        }));
        let mut token = Default::default();
        let _ = core.add_WebMessageReceived(&handler, &mut token);
    })
}

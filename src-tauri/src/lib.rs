mod classify;
mod document;
mod dropbridge;
mod links;
mod pages;
mod protocol;
mod store;
mod thumbs;
mod webpage;

use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime},
};
use store::{AssetInfo, Store};
use tauri::{ipc, AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
use thumbs::Gate;

type Res<T> = Result<T, String>;

struct App {
    store: Arc<Store>,
    gate: Arc<Gate>,
    http: reqwest::Client,
    /// Canvas passed on the command line, until the page asks for it.
    startup: Mutex<Option<String>>,
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// Run file work off the UI thread.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Res<T> + Send + 'static) -> Res<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(err)?
}

/// Register files; entries that cannot be read come back as null.
#[tauri::command]
async fn add_paths(app: State<'_, App>, paths: Vec<PathBuf>, embed: bool) -> Res<Vec<Option<AssetInfo>>> {
    let s = app.store.clone();
    // Files dragged out of archives and mail programs live in the temp folder only briefly,
    // so a link to them would soon break.
    let temp = std::env::temp_dir();
    blocking(move || Ok(paths.iter().map(|p| s.add_path(p, embed || p.starts_with(&temp)).ok()).collect())).await
}

/// Raw request body = file content; the name travels percent-encoded in a header.
#[tauri::command]
async fn add_bytes(app: State<'_, App>, request: ipc::Request<'_>) -> Res<AssetInfo> {
    let ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("raw body expected".into()) };
    let header = |k: &str| {
        let v = request.headers().get(k).and_then(|v| v.to_str().ok()).unwrap_or("");
        percent_encoding::percent_decode_str(v).decode_utf8_lossy().into_owned()
    };
    let (mut name, mime) = (header("x-name"), header("x-mime"));
    if classify::ext_of(&name).is_empty() {
        if let Some(ext) = classify::ext_for_mime(&mime) {
            name = format!("{}.{ext}", if name.is_empty() { "image" } else { &name });
        }
    }
    let (s, bytes) = (app.store.clone(), bytes.clone());
    blocking(move || s.add_bytes(&name, &bytes).map_err(err)).await
}

#[tauri::command]
async fn put_thumb(app: State<'_, App>, request: ipc::Request<'_>) -> Res<()> {
    let ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("raw body expected".into()) };
    let id = request.headers().get("x-id").and_then(|v| v.to_str().ok()).ok_or("id")?;
    if bytes.len() < 4 * 1024 * 1024 {
        app.store.put_thumb(id, bytes.clone());
    }
    Ok(())
}

#[tauri::command]
async fn embed_asset(app: State<'_, App>, id: String) -> Res<AssetInfo> {
    let s = app.store.clone();
    blocking(move || s.embed(&id).map_err(err)).await
}

#[tauri::command]
async fn unembed_asset(app: State<'_, App>, id: String, export_to: Option<PathBuf>) -> Res<AssetInfo> {
    let s = app.store.clone();
    blocking(move || s.unembed(&id, export_to).map_err(err)).await
}

#[tauri::command]
async fn relink_asset(app: State<'_, App>, id: String, path: PathBuf) -> Res<AssetInfo> {
    let s = app.store.clone();
    blocking(move || s.relink(&id, &path).map_err(err)).await
}

#[tauri::command]
async fn export_asset(app: State<'_, App>, id: String, path: PathBuf) -> Res<()> {
    let s = app.store.clone();
    blocking(move || s.export(&s.get(&id).ok_or("missing")?, &path).map_err(err)).await
}

/// Open with the default program. Answers "risky" for programs and scripts unless confirmed.
#[tauri::command]
async fn open_asset(app: State<'_, App>, id: String, confirmed: bool) -> Res<()> {
    let s = app.store.clone();
    blocking(move || {
        let p = s.openable_path(&id).map_err(err)?;
        // Judge the real file name, which is what Windows will act on.
        if !confirmed && !p.is_dir() && classify::is_risky(&classify::ext_of(&p.to_string_lossy())) {
            return Err("risky".into());
        }
        opener::open(&p).map_err(err)
    })
    .await
}

#[tauri::command]
async fn reveal_asset(app: State<'_, App>, id: String) -> Res<()> {
    let s = app.store.clone();
    blocking(move || {
        let p = s.get(&id).and_then(|a| a.link_path).ok_or("missing")?;
        if !s.inner.read().unwrap().trusts(&p) || !p.exists() {
            return Err("missing".into());
        }
        opener::reveal(&p).map_err(err)
    })
    .await
}

fn web_url(url: &str) -> Res<url::Url> {
    let u = url::Url::parse(url).map_err(err)?;
    if matches!(u.scheme(), "http" | "https") { Ok(u) } else { Err("scheme".into()) }
}

#[tauri::command]
async fn open_external(url: String) -> Res<()> {
    let u = web_url(&url)?;
    blocking(move || opener::open_browser(u.as_str()).map_err(err)).await
}

/// Browse a link in its own window. No capability covers "live-*", so the page has no
/// access to the app's commands.
#[tauri::command]
async fn open_live(app: AppHandle, url: String, title: String) -> Res<()> {
    let u = web_url(&url)?;
    WebviewWindowBuilder::new(&app, format!("live-{}", store::new_id()), WebviewUrl::External(u))
        .title(if title.is_empty() { &url } else { &title })
        .inner_size(1200.0, 820.0)
        .on_navigation(|u| matches!(u.scheme(), "http" | "https" | "about" | "blob" | "data"))
        .build()
        .map_err(err)?;
    Ok(())
}

#[tauri::command]
async fn fetch_link(app: State<'_, App>, url: String) -> Res<links::LinkMeta> {
    links::fetch(&app.http, &app.store, &url).await
}

#[tauri::command]
async fn open_document(app: State<'_, App>, path: PathBuf) -> Res<document::Opened> {
    let s = app.store.clone();
    blocking(move || document::open(&s, &path)).await
}

#[tauri::command]
async fn save_document(app: State<'_, App>, path: PathBuf, view: Value, items: Vec<Value>, copy: bool) -> Res<document::Saved> {
    let (s, g) = (app.store.clone(), app.gate.clone());
    blocking(move || document::save(&s, &g, &path, view, items, copy)).await
}

#[tauri::command]
async fn is_canvas(path: PathBuf) -> Res<bool> {
    blocking(move || Ok(document::is_canvas(&path))).await
}

#[tauri::command]
async fn new_document(app: State<'_, App>) -> Res<()> {
    app.store.clear();
    Ok(())
}

/// Allow links to these network servers, then report every asset's state again.
#[tauri::command]
async fn trust_hosts(app: State<'_, App>, hosts: Vec<String>) -> Res<Vec<AssetInfo>> {
    let s = app.store.clone();
    blocking(move || {
        s.inner.write().unwrap().trusted_hosts.extend(hosts);
        let g = s.inner.read().unwrap();
        Ok(g.assets.values().map(|a| g.info(a)).collect())
    })
    .await
}

#[tauri::command]
async fn asset_info(app: State<'_, App>, id: String) -> Res<Option<AssetInfo>> {
    let s = app.store.clone();
    blocking(move || Ok(s.info(&id))).await
}

/// Slow for Office files: it waits for the Office program to export the document.
#[tauri::command]
async fn pages_of(app: State<'_, App>, id: String) -> Res<AssetInfo> {
    let s = app.store.clone();
    blocking(move || pages::pages_of(&s, &id)).await
}

#[tauri::command]
fn startup_file(app: State<'_, App>) -> Option<String> {
    app.startup.lock().unwrap().take()
}

fn canvas_arg(args: &[String], cwd: &Path) -> Option<String> {
    let p = args.iter().skip(1).find(|a| matches!(classify::ext_of(a).as_str(), "refcanvas" | "html" | "htm"))?;
    Some(cwd.join(p).to_string_lossy().into_owned())
}

/// Remove staging folders left behind by sessions that crashed long ago.
fn sweep(root: &Path) {
    let Ok(dirs) = std::fs::read_dir(root) else { return };
    for d in dirs.flatten() {
        let age = d.metadata().and_then(|m| m.modified()).ok().and_then(|t| SystemTime::now().duration_since(t).ok());
        if age.is_some_and(|a| a > Duration::from_secs(7 * 24 * 3600)) {
            let _ = std::fs::remove_dir_all(d.path());
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let root = std::env::temp_dir().join("RefCanvas");
    let staging = root.join(store::new_id());
    let store = Arc::new(Store::new(staging.clone()));
    let gate = Arc::new(Gate::new(std::thread::available_parallelism().map_or(4, |n| n.get().saturating_sub(1).clamp(2, 8))));
    std::thread::spawn(move || sweep(&root));

    let args: Vec<String> = std::env::args().collect();
    let startup = canvas_arg(&args, &std::env::current_dir().unwrap_or_default());
    let (ps, pg) = (store.clone(), gate.clone());

    tauri::Builder::default()
        // Must be registered first.
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
                if let Some(p) = canvas_arg(&args, Path::new(&cwd)) {
                    let _ = w.emit_to("main", "open-file", p);
                }
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .manage(App { store, gate, http: links::client(), startup: Mutex::new(startup) })
        .register_asynchronous_uri_scheme_protocol("refasset", move |ctx, req, responder| {
            if ctx.webview_label() != "main" {
                return responder.respond(tauri::http::Response::builder().status(403).body(Vec::new()).unwrap());
            }
            let (s, g) = (ps.clone(), pg.clone());
            tauri::async_runtime::spawn_blocking(move || responder.respond(protocol::handle(&s, &g, &req)));
        })
        .invoke_handler(tauri::generate_handler![
            add_paths, add_bytes, put_thumb, embed_asset, unembed_asset, relink_asset, export_asset, open_asset,
            reveal_asset, open_external, open_live, fetch_link, open_document, save_document, new_document,
            trust_hosts, asset_info, startup_file, is_canvas, pages_of
        ])
        .setup(|app| {
            // Not earlier: a second launch hands over to the running window and exits before this.
            std::fs::create_dir_all(&app.state::<App>().store.staging)?;
            dropbridge::install(&app.get_webview_window("main").expect("main window"))?;
            Ok(())
        })
        .on_window_event(|w, e| {
            // Closing the canvas closes the browser windows opened from it.
            if w.label() == "main" && matches!(e, tauri::WindowEvent::Destroyed) {
                w.app_handle().exit(0);
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to start")
        .run(move |_, e| {
            if let tauri::RunEvent::Exit = e {
                let _ = std::fs::remove_dir_all(&staging);
            }
        });
}

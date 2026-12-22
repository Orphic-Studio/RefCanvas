fn main() {
    // Produced by "npm run build:viewer".
    println!("cargo:rerun-if-changed=viewer");
    // Declaring the commands puts them behind the capability system: only windows listed
    // in capabilities/ may call them, which keeps "live" web pages out.
    let commands = &[
        "add_paths", "add_bytes", "put_thumb", "embed_asset", "unembed_asset", "relink_asset", "export_asset",
        "open_asset", "reveal_asset", "open_external", "open_live", "fetch_link", "open_document", "save_document",
        "new_document", "trust_hosts", "asset_info", "startup_file", "is_canvas", "pages_of",
    ];
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(commands)),
    )
    .expect("tauri build script failed");
}

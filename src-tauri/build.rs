fn main() {
    // retry_start is the app's one command, for the loading page's Retry.
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&["retry_start"])),
    )
    .expect("failed to run tauri-build");
}

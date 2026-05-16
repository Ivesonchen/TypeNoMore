fn main() {
    // tauri_build::build() only registers `tauri.conf.json` as a build-script
    // input, so overwriting files under icons/ (e.g. via `tauri icon`) is
    // invisible to Cargo and the embedded Windows .ico resource keeps its
    // stale bytes until something else forces a rebuild. Track the icons
    // folder explicitly so re-running the icon generator always picks up.
    println!("cargo:rerun-if-changed=icons");
    tauri_build::build()
}

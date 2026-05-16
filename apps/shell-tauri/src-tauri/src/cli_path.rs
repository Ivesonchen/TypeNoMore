//! Locates the bundled GitHub Copilot CLI binary.
//!
//! Mirrors `electron/cli-path.ts` from Cat Claw. GitHub publishes the CLI as
//! six platform-specific npm packages (`@github/copilot-<plat>-<arch>`); we
//! list all six under `optionalDependencies` in `apps/shell-tauri/package.json`
//! so npm only installs the one that matches the host. For packaged builds,
//! `scripts/copy-copilot-cli.mjs` copies the platform binary into
//! `apps/shell-tauri/src-tauri/resources/` so Tauri's bundler picks it up.
//!
//! Search order on each invocation:
//!  1. The packaged-app `resources/copilot[.exe]` (production layout).
//!  2. Workspace `node_modules/@github/copilot-<plat>-<arch>/` (dev layout).
//!  3. Apple `.app` wrapper variant (macOS afterPack convention).

use std::path::PathBuf;

use thiserror::Error;
use tracing::{debug, info};

#[derive(Debug, Error)]
pub enum CliPathError {
    #[error("Copilot CLI not found: {0}")]
    NotFound(String),
}

/// Returns the absolute path to the `copilot` binary for the current host.
pub fn get_bundled_cli_path() -> Result<PathBuf, CliPathError> {
    let bin_name = if cfg!(target_os = "windows") {
        "copilot.exe"
    } else {
        "copilot"
    };

    let mut candidates: Vec<PathBuf> = Vec::new();

    // 1. Packaged build — Tauri puts items listed in `bundle.resources`
    //    under different paths per OS. Look in all the standard locations
    //    relative to the running exe.
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            // Windows: <install>/resources/copilot.exe
            // Linux:   <install>/resources/copilot
            candidates.push(exe_dir.join("resources").join(bin_name));
            // macOS app bundle: <App>.app/Contents/Resources/copilot
            //                 = <Contents/MacOS>/../Resources/copilot
            candidates.push(exe_dir.join("..").join("Resources").join(bin_name));
        }
    }

    // 2 + 3. Dev mode — search every node_modules above the cargo manifest.
    let package_name = current_platform_package()?;
    let mac_app_rel = PathBuf::from(package_name)
        .join("copilot.app")
        .join("Contents")
        .join("MacOS")
        .join(bin_name);
    let flat_rel = PathBuf::from(package_name).join(bin_name);

    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    for ancestor in manifest_dir.ancestors() {
        let nm = ancestor.join("node_modules");
        if cfg!(target_os = "macos") {
            candidates.push(nm.join(&mac_app_rel));
        }
        candidates.push(nm.join(&flat_rel));
    }

    for path in &candidates {
        debug!("checking copilot CLI candidate: {}", path.display());
        if path.is_file() {
            info!("found Copilot CLI at: {}", path.display());
            return Ok(path.clone());
        }
    }

    Err(CliPathError::NotFound(format!(
        "Searched:\n  - {}",
        candidates
            .iter()
            .map(|p| p.display().to_string())
            .collect::<Vec<_>>()
            .join("\n  - ")
    )))
}

fn current_platform_package() -> Result<&'static str, CliPathError> {
    let pkg = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "@github/copilot-darwin-arm64",
        ("macos", "x86_64") => "@github/copilot-darwin-x64",
        ("windows", "x86_64") => "@github/copilot-win32-x64",
        ("windows", "aarch64") => "@github/copilot-win32-arm64",
        ("linux", "x86_64") => "@github/copilot-linux-x64",
        ("linux", "aarch64") => "@github/copilot-linux-arm64",
        (os, arch) => {
            return Err(CliPathError::NotFound(format!(
                "no Copilot CLI package for {os}-{arch}"
            )));
        }
    };
    Ok(pkg)
}

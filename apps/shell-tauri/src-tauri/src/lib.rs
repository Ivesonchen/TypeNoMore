//! Voice Dictation native shell.
//!
//! See `voice-dictation-plan.md` §6.9 / §6.10 for the contract this exposes.

mod auth;
mod cli_path;
mod commands;
mod copilot;
mod secrets;
mod text_injection;
mod whisper;

use tauri::{Emitter, Manager};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

/// Tauri event names for global-hotkey presses. Renderer listens to these
/// via `bridge.hotkey.onStartDictation` / `onStopDictation`.
const HOTKEY_EVENT_START: &str = "hotkey://start-dictation";
const HOTKEY_EVENT_STOP: &str = "hotkey://stop-dictation";

pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info,reqwest=warn")),
        )
        .with_target(false)
        .init();

    // Hardcoded for the MVP. A future config UI can swap these for
    // user-defined accelerators; the plugin supports unregister+re-register.
    let start_shortcut = Shortcut::new(Some(Modifiers::CONTROL), Code::KeyD);
    let stop_shortcut = Shortcut::new(Some(Modifiers::ALT), Code::KeyS);

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, shortcut, event| {
                    // We only react on key-down; the renderer treats both
                    // hotkeys as edge-triggered (press to start, press to
                    // stop), not hold-to-record. If we ever add a "hold to
                    // dictate" mode, switch this branch to mirror state.
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    let event_name = if shortcut == &start_shortcut {
                        HOTKEY_EVENT_START
                    } else if shortcut == &stop_shortcut {
                        HOTKEY_EVENT_STOP
                    } else {
                        return;
                    };
                    tracing::info!("global hotkey fired: {event_name}");
                    if let Err(e) = app.emit(event_name, ()) {
                        tracing::warn!("failed to emit hotkey event {event_name}: {e}");
                    }
                })
                .build(),
        )
        .setup(move |app| {
            // One AuthService instance, shared across all command invocations.
            let handle = app.handle().clone();
            let auth = auth::AuthService::new(handle.clone());
            app.manage(auth);
            app.manage(copilot::CopilotService::new());
            app.manage(whisper::WhisperService::new(handle.clone()));

            // Register the two MVP global shortcuts. Failures here are
            // non-fatal — the user can still trigger dictation via the
            // mic button in the pill.
            let gs = handle.global_shortcut();
            if let Err(e) = gs.register(start_shortcut) {
                tracing::warn!(
                    "failed to register Ctrl+D global shortcut: {e}. \
                     Another app may already own the accelerator."
                );
            }
            if let Err(e) = gs.register(stop_shortcut) {
                tracing::warn!(
                    "failed to register Alt+S global shortcut: {e}. \
                     Another app may already own the accelerator."
                );
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::auth_sign_in_with_github,
            commands::auth_sign_out,
            commands::auth_get_account,
            commands::auth_get_access_token,
            commands::auth_check_sso,
            commands::copilot_complete,
            commands::copilot_status,
            commands::secrets_set,
            commands::secrets_get,
            commands::secrets_delete,
            commands::whisper_transcribe,
            commands::whisper_status,
            commands::whisper_list_models,
            commands::whisper_set_active_model,
            commands::whisper_download_model,
            commands::whisper_list_compute_modes,
            commands::whisper_set_active_compute,
            commands::whisper_download_compute_runtime,
            commands::inject_text,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Voice Dictation shell");
}

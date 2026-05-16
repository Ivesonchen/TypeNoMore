//! Voice Dictation native shell.
//!
//! See `voice-dictation-plan.md` §6.9 / §6.10 for the contract this exposes.

mod auth;
mod cli_path;
mod commands;
mod copilot;
mod secrets;
mod whisper;

use tauri::Manager;

pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info,reqwest=warn")),
        )
        .with_target(false)
        .init();

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            // One AuthService instance, shared across all command invocations.
            let handle = app.handle().clone();
            let auth = auth::AuthService::new(handle.clone());
            app.manage(auth);
            app.manage(copilot::CopilotService::new());
            app.manage(whisper::WhisperService::new(handle));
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
        ])
        .run(tauri::generate_context!())
        .expect("error while running Voice Dictation shell");
}
